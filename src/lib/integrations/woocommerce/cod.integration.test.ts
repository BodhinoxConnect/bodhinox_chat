// v1.4-d on PostgreSQL: a WooCommerce cash on delivery order asks its buyer once, the answer counts only from that buyer
// (also in a Spam chat) and is written to the store once, through the real webhook, send path, inbound job and app role.
// Meta is a fake fetch and the shop a fake safeFetch.
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

const h = vi.hoisted(() => ({ storeGone: false, safeFetch: vi.fn(), bots: vi.fn(async () => ({ consumed: false })) }));
vi.mock('./stores', async (actual) => {
  const real = await actual<typeof import('./stores')>();
  return { ...real, wooStoreExists: async (...args: Parameters<typeof real.wooStoreExists>) => !h.storeGone && real.wooStoreExists(...args) };
});
vi.mock('@/lib/webhooks/safe-fetch', async (actual) => ({ ...(await actual<object>()), safeFetch: h.safeFetch }));
vi.mock('@/lib/flows/engine', () => ({ dispatchInboundToFlows: h.bots }));
vi.mock('@/lib/automations/engine', () => ({ resumeAwaitingReply: async () => false, runAutomationsForTrigger: h.bots }));

import { handleCodConfirmJob, handleCodConfirmReply } from '@/lib/commerce/cart-followup-jobs';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';
import { listNeedsReview } from '@/lib/needs-review/review';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import { processWebhook } from '@/lib/whatsapp/process-webhook';
import { handleStoreCodAnswerJob, signCodAnswer } from './cod-writeback';
import { processWooWebhook } from './process';
import { createWooStore, listWooStores, updateWooStoreCod } from './stores';

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID(), agentA = randomUUID(), viewerA = randomUUID();
const asA: TenantContext = { accountId: A, userId: ownerA, role: 'owner' }, asB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
// Meta ids are digits: the webhook refuses anything else.
const phoneNumberId = (account: string) => `${account === A ? 71 : 72}${seed}`;
const meta = { attempts: 1, maxAttempts: 5 }, late = { attempts: 8, maxAttempts: 8 }, early = { attempts: 1, maxAttempts: 8 };
const stores: Record<string, { id: string; secret: string; url: string }> = {};
const numbers: Record<string, string> = {};
const metaApi = vi.fn();
let owner: pg.Client, hook = 0, lastId = Number(`${seed}000`);
const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows;
const nextId = () => ++lastId;
const phoneOf = (id: number) => `+9198${String(id).slice(-8)}`;
const utc = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString().slice(0, 19);

async function deliver(topic: string, id: number, over: Record<string, unknown> = {}, deliveryId = `${seed}${++hook}`) {
  const store = stores[A];
  const raw = JSON.stringify({
    id, number: `S-${id}`, status: 'processing', payment_method: 'cod', currency: 'INR', total: '300.00', date_created_gmt: utc(60_000),
    date_modified_gmt: utc(), billing: { first_name: 'Ravi', phone: phoneOf(id), country: 'IN' },
    line_items: [{ name: 'Tulsi', quantity: 1, subtotal: '300.00', total: '300.00' }], ...over,
  });
  return processWooWebhook({ storeId: store.id, rawBody: raw, headers: new Headers({
    'x-wc-webhook-topic': topic, 'x-wc-webhook-delivery-id': deliveryId,
    'x-wc-webhook-signature': createHmac('sha256', store.secret).update(raw).digest('base64'),
  }) });
}
const orderOf = async (id: number) => (await q('SELECT * FROM orders WHERE account_id=$1 AND external_id=$2', [A, `${stores[A].id}:${id}`]))[0];
const orderOfId = async (id: string) => (await q('SELECT * FROM orders WHERE id=$1', [id]))[0];
const jobs = (type: string, orderId: string) => q('SELECT * FROM jobs WHERE type=$1 AND payload->>\'orderId\'=$2', [type, orderId]);
const ledger = async (orderId: string) => (await q("SELECT status, reason FROM order_messages WHERE order_id=$1 AND kind='cod_confirm'", [orderId]))[0];
const events = async (orderId: string) => q(`SELECT kind, detail FROM order_events WHERE order_id=$1 AND (kind LIKE 'cod_customer_%' OR kind LIKE 'store_answer_%')
  ORDER BY created_at`, [orderId]);
/** A cash on delivery order of a new buyer, as the webhook saves it. */
const placed = async (over: Record<string, unknown> = {}) => { const n = nextId(); await deliver('order.created', n, over); return { n, order: await orderOf(n) }; };
// Like the worker, which runs every job in its workspace's scope.
const ask = (orderId: string) => withJobScope({ accountId: A, role: 'owner' }, () => handleCodConfirmJob(A, { orderId }, meta));
const reply = (input: Parameters<typeof handleCodConfirmReply>[0]) => withJobScope({ accountId: input.accountId, role: 'owner' }, () => handleCodConfirmReply(input));
const sent = () => metaApi.mock.calls.filter(([url]) => String(url).endsWith('/messages')).map(([, init]) => JSON.parse(init.body));
const chatOf = async (contactId: string) => (await q('SELECT * FROM conversations WHERE contact_id=$1', [contactId]))[0];
async function openChat(contactId: string) {
  const [c] = await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, contactId, numbers[A]]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'customer','text','hi')", [A, c.id]);
  return c.id as string;
}
/** A template button tap through the real inbound transaction and worker job. */
async function tap(contactId: string, conversationId: string, replyId: string) {
  const { messageId } = await ingestInboundMessage({ accountId: A, userId: ownerA, contactId, conversationId, metaMessageId: `wamid.${randomUUID()}`,
    contentType: 'interactive', contentText: 'Yes', mediaUrl: null, mediaType: null, interactiveReplyId: replyId, templateQuickReply: true,
    replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
  const payload = (await q('SELECT payload FROM jobs WHERE dedupe_key=$1', [`inbound:${messageId}`]))[0].payload;
  await processInboundActions(payload);
}
/** An order whose buyer answered. */
async function answered(choice: 'yes' | 'no', over: Record<string, unknown> = {}) {
  const { n, order } = await placed(over);
  const conversationId = await openChat(order.contact_id);
  await reply({ accountId: A, contactId: order.contact_id, conversationId, replyId: `codc:${order.id}:${choice}` });
  return { n, order };
}
const buttons = (rows: object[]) => q("UPDATE message_templates SET buttons=$2::jsonb WHERE account_id=$1 AND name='woo_cod'", [A, JSON.stringify(rows)]);
const TWO = [{ type: 'QUICK_REPLY', text: 'Confirm' }, { type: 'QUICK_REPLY', text: 'Cancel order' }];
const ok = (body: unknown, status = 200) => ({ ok: true, status, contentType: 'application/json', body: typeof body === 'string' ? body : JSON.stringify(body) });

describe.skipIf(!db)('cash on delivery confirmation for WooCommerce on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Woo COD', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB, agentA, viewerA]]);
    for (const [account, user, ctx] of [[A, ownerA, asA], [B, ownerB, asB]] as const) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Woo COD',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, user]);
      numbers[account] = (await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,is_default)
        VALUES($1,$2,$3,$4,'connected',true) RETURNING id`, [account, user, phoneNumberId(account), encrypt('test-only-token')]))[0].id;
      const url = `https://cod-${account === A ? 'a' : 'b'}-${seed}.example.com/shop`;
      const made = await withTenant(ctx, (tx) => createWooStore(tx, account, { storeUrl: url }));
      stores[account] = { id: made.store.id, secret: made.webhookSecret, url };
    }
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($1,$3,'viewer')", [A, agentA, viewerA]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'woo_cod','en','Utility','APPROVED','Hi {{1}}, please confirm order {{2}}')`, [A, ownerA]);
    await q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'cod_confirm','woo_cod','en')", [A]);
  });
  beforeEach(async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    vi.stubEnv('WOOCOMMERCE_COD_CONFIRM_ENABLED', 'true');
    vi.stubGlobal('fetch', metaApi);
    metaApi.mockReset().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200 }));
    h.safeFetch.mockReset().mockResolvedValue(ok({ ok: true, result: 'saved' }));
    h.bots.mockClear();
    h.storeGone = false;
    await buttons(TWO);
    await withTenant(asA, (tx) => updateWooStoreCod(tx, A, stores[A].id, { enabled: true, declinedStatus: 'cancelled', onHold: false }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      for (const s of Object.values(stores)) await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`woocommerce:${s.id}:%`]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB, agentA, viewerA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('starting', () => {
    it('asks once per order, whatever is delivered again', async () => {
      const n = nextId(), first = `${seed}${++hook}`;
      await deliver('order.created', n, {}, first);
      const order = await orderOf(n);
      expect(order.cod_confirmation).toBe('pending');
      expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(1);
      await deliver('order.created', n, {}, first);
      await deliver('order.updated', n);
      await deliver('order.updated', n, { date_modified_gmt: utc(-1000) });
      expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(1);
    });

    it('starts with the later delivery when the first one brought no contact', async () => {
      const n = nextId();
      await deliver('order.updated', n);
      expect(await orderOf(n)).toMatchObject({ contact_id: null, cod_confirmation: null });
      await deliver('order.created', n);
      expect((await orderOf(n)).cod_confirmation).toBe('pending');
    });

    it('leaves every other order alone', async () => {
      for (const over of [{ payment_method: 'razorpay' }, { status: 'on-hold' }, { status: 'completed' }, { status: 'cancelled' },
        { billing: { first_name: 'Ravi', phone: '', country: 'IN' } }, { date_created_gmt: utc(25 * 3_600_000) }]) {
        const { order } = await placed(over);
        expect(order.cod_confirmation, JSON.stringify(over)).toBeNull();
        expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(0);
      }
      await withTenant(asA, (tx) => updateWooStoreCod(tx, A, stores[A].id, { enabled: false, declinedStatus: null, onHold: true }));
      expect((await placed()).order.cod_confirmation).toBeNull();
    });

    describe('orders the shop puts on hold (left-c)', () => {
      const onHold = (on: boolean) => withTenant(asA, (tx) => updateWooStoreCod(tx, A, stores[A].id, { enabled: true, declinedStatus: 'cancelled', onHold: on }));
      it('asks once when the shop chose it, not again when the order moves to processing', async () => {
        await onHold(true);
        const n = nextId(), first = `${seed}${++hook}`;
        await deliver('order.created', n, { status: 'on-hold' }, first);
        const order = await orderOf(n);
        expect(order).toMatchObject({ status: 'awaiting_payment', external_status: 'on-hold', cod_confirmation: 'pending' });
        await deliver('order.created', n, { status: 'on-hold' }, first);
        await deliver('order.updated', n, { status: 'on-hold', date_modified_gmt: utc(-1000) });
        await deliver('order.updated', n, { status: 'processing', date_modified_gmt: utc(-2000) });
        expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(1);
        expect((await orderOf(n)).cod_confirmation).toBe('pending');
      });

      it('sends the question while the order is on hold, and sends nothing after the shop turned it off', async () => {
        await onHold(true);
        const { order } = await placed({ status: 'on-hold' });
        const later = (await placed({ status: 'on-hold' })).order;
        await ask(order.id);
        await ask(order.id);
        expect(sent()).toHaveLength(1);
        await onHold(false);
        await ask(later.id);
        expect(sent()).toHaveLength(1);
        expect(await ledger(later.id)).toMatchObject({ status: 'skipped', reason: 'disabled' });
      });

      it('stores the answer of the buyer alone and queues it for the store', async () => {
        await onHold(true);
        const { order: other } = await placed();
        const { order: asked } = await placed({ status: 'on-hold' });
        const strangerChat = await openChat(other.contact_id);
        expect(await reply({ accountId: A, contactId: other.contact_id, conversationId: strangerChat, replyId: `codc:${asked.id}:yes` })).not.toMatchObject({ outcome: 'confirmed' });
        expect(await reply({ accountId: B, contactId: asked.contact_id, conversationId: strangerChat, replyId: `codc:${asked.id}:yes` })).not.toMatchObject({ outcome: 'confirmed' });
        expect((await orderOfId(asked.id)).cod_confirmation).toBe('pending');
        for (const [choice, stored] of [['yes', 'confirmed'], ['no', 'declined']] as const) {
          const { order } = await answered(choice, { status: 'on-hold' });
          expect(await orderOfId(order.id)).toMatchObject({ cod_confirmation: stored, external_status: 'on-hold' });
          expect(await jobs('commerce.store_cod_answer', order.id)).toHaveLength(1);
        }
      });

      it('asks nothing while WOOCOMMERCE_COD_CONFIRM_ENABLED is off', async () => {
        await onHold(true);
        vi.stubEnv('WOOCOMMERCE_COD_CONFIRM_ENABLED', '');
        const { order } = await placed({ status: 'on-hold' });
        expect(order.cod_confirmation).toBeNull();
        expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(0);
      });
    });

    it('rolls back with the delivery when the store was disconnected meanwhile', async () => {
      h.storeGone = true;
      const n = nextId(), before = (await q("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='commerce.cod_confirm'", [A]))[0].n;
      expect((await deliver('order.created', n)).status).toBe(404);
      expect(await orderOf(n)).toBeUndefined();
      expect((await q("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='commerce.cod_confirm'", [A]))[0].n).toBe(before);
    });

    it('saves an order whose payment method changed after the answer, and a stale delivery keeps the answer', async () => {
      const { n, order } = await answered('yes');
      expect((await deliver('order.updated', n, { payment_method: 'razorpay', date_modified_gmt: utc(3_600_000) })).status).toBe(200);
      expect((await orderOf(n)).cod_confirmation).toBe('confirmed');
      expect((await deliver('order.updated', n, { payment_method: 'razorpay', date_modified_gmt: utc(-5000) })).status).toBe(200);
      expect(await orderOf(n)).toMatchObject({ id: order.id, payment_method: 'online', cod_confirmation: null });
    });

    it('never asks again when the shop changes the payment method away and back', async () => {
      const away = async (n: number) => {
        await deliver('order.updated', n, { payment_method: 'razorpay', date_modified_gmt: utc(-5000) });
        await deliver('order.updated', n, { date_modified_gmt: utc(-10_000) });
        return orderOf(n);
      };
      const { n: answeredN } = await answered('yes');
      const { n: askedN, order: asked } = await placed();
      await ask(asked.id);
      // The question job ended while the order was paid online: nothing was sent and nothing is in the ledger.
      const { n: endedN, order: ended } = await placed();
      await q("UPDATE jobs SET status='done' WHERE dedupe_key=$1", [`cod_confirm:${ended.id}`]);
      for (const n of [answeredN, askedN, endedN]) {
        const order = await away(n);
        expect(order).toMatchObject({ payment_method: 'cod', cod_confirmation: null });
        expect(await jobs('commerce.cod_confirm', order.id)).toHaveLength(1);
      }
      // Still queued: the question goes out, so the order waits for the answer.
      expect((await away((await placed()).n)).cod_confirmation).toBe('pending');
    });
  });

  describe('asking', () => {
    it('opens a chat for a new buyer and puts the answers on the template’s two quick replies', async () => {
      await buttons([{ type: 'QUICK_REPLY', text: 'Confirm' }, { type: 'QUICK_REPLY', text: 'Cancel order' }, { type: 'URL', text: 'Shop', url: 'https://shop.example.com' }]);
      const { n, order } = await placed();
      expect(await chatOf(order.contact_id)).toBeUndefined();
      expect(await ask(order.id)).toEqual({ status: 'sent', reason: null });
      expect((await chatOf(order.contact_id)).whatsapp_config_id).toBe(numbers[A]);
      const [message] = sent();
      const { components } = message.template;
      expect(components.filter((c: { sub_type?: string }) => c.sub_type === 'quick_reply')
        .map((c: { index: unknown; parameters: { payload: string }[] }) => [String(c.index), c.parameters[0].payload]))
        .toEqual([['0', `codc:${order.id}:yes`], ['1', `codc:${order.id}:no`]]);
      // The buyer sees the shop's number, never our key.
      expect(JSON.stringify(components)).toContain(`#S-${n}`);
      expect(JSON.stringify(components)).not.toContain(stores[A].id);
      expect(await ask(order.id)).toBeNull();
      expect(sent()).toHaveLength(1);
    });

    it('sends the two-button message while the buyer’s chat is open', async () => {
      const { order } = await placed();
      await openChat(order.contact_id);
      await buttons([]);
      expect(await ask(order.id)).toEqual({ status: 'sent', reason: null });
      expect(sent()[0].interactive.action.buttons.map((b: { reply: { id: string } }) => b.reply.id)).toEqual([`codc:${order.id}:yes`, `codc:${order.id}:no`]);
    });

    it('refuses before any intent, and says why', async () => {
      const refused = async (status: string, reason: string, change: (order: { id: string; contact_id: string }) => Promise<unknown>) => {
        const { order } = await placed();
        await change(order);
        expect(await ask(order.id)).toEqual({ status, reason });
        expect(await ledger(order.id)).toEqual({ status, reason });
        expect(await q('SELECT 1 FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [A, `%${order.id}%`])).toHaveLength(0);
      };
      await refused('blocked', 'template_buttons_missing', () => buttons([{ type: 'QUICK_REPLY', text: 'Confirm' }]));
      await refused('blocked', 'template_buttons_missing', () => buttons([{ type: 'QUICK_REPLY', text: 'Confirm' }, { type: 'QUICK_REPLY', text: 'Stop' }]));
      await buttons(TWO);
      await refused('skipped', 'contact_blocked', (o) => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [o.contact_id]));
      await refused('skipped', 'opted_out', (o) => q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [o.contact_id]));
      await refused('blocked', 'bot_paused', async (o) => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [await openChat(o.contact_id)]));
      await refused('blocked', 'workspace_suspended', () => q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [A]));
      await q('DELETE FROM account_lifecycle WHERE account_id=$1', [A]);
      await refused('skipped', 'disabled', () => withTenant(asA, (tx) => updateWooStoreCod(tx, A, stores[A].id, { enabled: false, declinedStatus: null, onHold: false })));
      await withTenant(asA, (tx) => updateWooStoreCod(tx, A, stores[A].id, { enabled: true, declinedStatus: null, onHold: false }));
      await refused('skipped', 'store_disconnected', (o) => q('UPDATE orders SET external_store_id=$2 WHERE id=$1', [o.id, randomUUID()]));
      await refused('failed', 'number_unavailable', () => q("UPDATE whatsapp_config SET status='disconnected', access_token='' WHERE id=$1", [numbers[A]]));
      await q("UPDATE whatsapp_config SET status='connected', access_token=$2 WHERE id=$1", [numbers[A], encrypt('test-only-token')]);
      expect(sent()).toHaveLength(0);
    });

    it('records an unclear send for staff and never sends it again', async () => {
      const { order } = await placed();
      metaApi.mockRejectedValue(new Error('socket closed'));
      await expect(ask(order.id)).rejects.toThrow();
      expect(await ledger(order.id)).toEqual({ status: 'outcome_unknown', reason: 'uncertain' });
      const calls = metaApi.mock.calls.length;
      await expect(ask(order.id)).rejects.toThrow();
      expect(metaApi.mock.calls.length).toBe(calls);
      expect(await q("SELECT status FROM outbound_intents WHERE idempotency_key=$1 AND status<>'accepted'", [`${A}:order:${order.id}:cod_confirm`])).toHaveLength(1);
      expect((await listNeedsReview(asA, { kind: 'order' })).items).toContainEqual(expect.objectContaining({ kind: 'order', reason: 'outcome_unknown', contact: expect.objectContaining({ id: order.contact_id }) }));
    });
  });

  describe('the answer', () => {
    it('a tap on the template counts once: stored, thanked, and queued for the store', async () => {
      const { order } = await placed();
      await ask(order.id);
      const chat = await chatOf(order.contact_id);
      await tap(order.contact_id, chat.id, `codc:${order.id}:no`);
      await tap(order.contact_id, chat.id, `codc:${order.id}:no`);
      await tap(order.contact_id, chat.id, `codc:${order.id}:yes`);
      expect((await q('SELECT cod_confirmation, status FROM orders WHERE id=$1', [order.id]))[0]).toEqual({ cod_confirmation: 'declined', status: 'confirmed' });
      expect(await events(order.id)).toEqual([{ kind: 'cod_customer_declined', detail: null }]);
      expect(sent().filter((m) => m.type === 'text')).toHaveLength(1);
      expect(sent().find((m) => m.type === 'text').text.body).toContain('#S-');
      expect(await jobs('commerce.store_cod_answer', order.id)).toEqual([expect.objectContaining({ max_attempts: 8, tenant_id: A, payload: { orderId: order.id } })]);
    });

    it('reads the answer from the raw WhatsApp webhook of a template button', async () => {
      const { n, order } = await placed();
      await ask(order.id);
      const from = phoneOf(n).slice(1), id = `wamid.${randomUUID()}`;
      await processWebhook({ entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { display_phone_number: '1555', phone_number_id: phoneNumberId(A) },
        contacts: [{ profile: { name: 'Ravi' }, wa_id: from }],
        messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: 'button', button: { text: 'Confirm', payload: `codc:${order.id}:yes` } }],
      } }] }] } as unknown as Parameters<typeof processWebhook>[0]);
      const [job] = await q("SELECT j.payload FROM jobs j JOIN messages m ON j.dedupe_key='inbound:'||m.id WHERE m.message_id=$1", [id]);
      await processInboundActions(job.payload);
      expect((await orderOfId(order.id)).cod_confirmation).toBe('confirmed');
      expect(await jobs('commerce.store_cod_answer', order.id)).toHaveLength(1);
    });

    it('ignores another contact and another workspace', async () => {
      const { order } = await placed(), { order: stranger } = await placed();
      const conversationId = await openChat(stranger.contact_id);
      const replyId = `codc:${order.id}:yes`;
      expect(await reply({ accountId: A, contactId: stranger.contact_id, conversationId, replyId })).toEqual({ handled: false, outcome: 'ignored' });
      expect(await reply({ accountId: B, contactId: order.contact_id, conversationId, replyId })).toEqual({ handled: false, outcome: 'ignored' });
      expect((await orderOfId(order.id)).cod_confirmation).toBe('pending');
      expect(await jobs('commerce.store_cod_answer', order.id)).toHaveLength(0);
    });

    it('is stored for the store and answered in a Spam chat too, with no bot started', async () => {
      vi.stubEnv('WHATSAPP_SPAM_PROTECTION_ENABLED', 'true');
      const { order } = await placed();
      const conversationId = await openChat(order.contact_id);
      await q("UPDATE conversations SET spam_at=now(), spam_reason='manual' WHERE id=$1", [conversationId]);
      await tap(order.contact_id, conversationId, `codc:${order.id}:yes`);
      expect((await orderOfId(order.id)).cod_confirmation).toBe('confirmed');
      expect(await events(order.id)).toEqual([{ kind: 'cod_customer_confirmed', detail: null }]);
      expect(await jobs('commerce.store_cod_answer', order.id)).toHaveLength(1);
      expect(sent().filter((m) => m.type === 'text')).toHaveLength(1);
      expect(h.bots).not.toHaveBeenCalled();
    });
  });

  describe('writing it to the store', () => {
    it('posts a signed answer to the stored address only, once', async () => {
      const elsewhere = 'https://elsewhere.example.net';
      const { n, order } = await answered('no', { payment_url: elsewhere, store_url: elsewhere, _links: { self: [{ href: elsewhere }] } });
      expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, early)).toBe('saved');
      const [url, init] = h.safeFetch.mock.calls[0];
      expect(url).toBe(`${stores[A].url}/?rest_route=/bodhinox/v1/cod-answer`);
      expect(JSON.parse(init.body)).toEqual({ v: 1, type: 'cod_answer', sent_at: expect.any(Number), answered_at: expect.any(Number), order_id: String(n), answer: 'declined', set_status: 'cancelled' });
      expect(init.headers['X-Bodhinox-Signature']).toBe(signCodAnswer(init.body, stores[A].secret));
      expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, early)).toBeNull();
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
      expect((await events(order.id)).map((e) => e.kind)).toEqual(['cod_customer_declined', 'store_answer_saved']);
    });

    it('a late write says when the buyer answered, and the history says when the store kept its status', async () => {
      const { order } = await answered('no');
      await q("UPDATE order_events SET created_at=now()-interval '5 hours' WHERE order_id=$1 AND kind='cod_customer_declined'", [order.id]);
      h.safeFetch.mockResolvedValueOnce(ok({ ok: true, result: 'saved', status_changed: false, status_kept: true }));
      expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, late)).toBe('status_kept');
      const body = JSON.parse(h.safeFetch.mock.calls[0][1].body);
      expect(body.sent_at - body.answered_at).toBeGreaterThanOrEqual(5 * 3600 - 2);
      expect(body.sent_at - body.answered_at).toBeLessThan(5 * 3600 + 120);
      expect(await events(order.id)).toEqual([{ kind: 'cod_customer_declined', detail: null }, { kind: 'store_answer_saved', detail: 'status_kept' }]);
      expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, late)).toBeNull();
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
    });

    it('never sets a status for a confirmed order', async () => {
      const { order } = await answered('yes');
      await handleStoreCodAnswerJob(A, { orderId: order.id }, early);
      expect(JSON.parse(h.safeFetch.mock.calls[0][1].body)).toMatchObject({ answer: 'confirmed', set_status: null });
    });

    it('tries again, and the last failure is written in the history', async () => {
      const { order } = await answered('yes');
      h.safeFetch.mockResolvedValueOnce(ok('', 500));
      await expect(handleStoreCodAnswerJob(A, { orderId: order.id }, early)).rejects.toThrow('store_unreachable');
      expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, { attempts: 2, maxAttempts: 8 })).toBe('saved');
      const { order: other } = await answered('yes');
      h.safeFetch.mockResolvedValue(ok({ code: 'rest_no_route' }, 404));
      expect(await handleStoreCodAnswerJob(A, { orderId: other.id }, late)).toBe('plugin_missing');
      expect(await handleStoreCodAnswerJob(A, { orderId: other.id }, late)).toBeNull();
      expect((await events(other.id)).slice(1)).toEqual([{ kind: 'store_answer_failed', detail: 'plugin_missing' }]);
    });

    it('stops at once when trying again cannot help', async () => {
      const cases: [object, string][] = [[ok({ code: 'bodhinox_order_not_found' }, 404), 'order_not_found'], [{ ok: false, error: 'blocked' }, 'store_blocked']];
      for (const [reply, code] of cases) {
        const { order } = await answered('yes');
        h.safeFetch.mockResolvedValueOnce(reply);
        expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, early)).toBe(code);
      }
    });

    it('makes no call for a disconnected store or for another workspace’s store', async () => {
      for (const storeId of [randomUUID(), stores[B].id]) {
        const { n, order } = await answered('yes');
        await q('UPDATE orders SET external_store_id=$2, external_id=$3 WHERE id=$1', [order.id, storeId, `${storeId}:${n}`]);
        expect(await handleStoreCodAnswerJob(A, { orderId: order.id }, early)).toBe('store_disconnected');
      }
      const { order } = await answered('yes');
      expect(await handleStoreCodAnswerJob(B, { orderId: order.id }, early)).toBeNull();
      expect(h.safeFetch).not.toHaveBeenCalled();
    });
  });

  it.each(['WOOCOMMERCE_COD_CONFIRM_ENABLED', 'EXTERNAL_ORDERS_ENABLED'])('does nothing new while %s is off', async (name) => {
    const { order: queued } = await placed(), { order: told } = await placed(), { order: done } = await answered('yes');
    vi.stubEnv(name, '');
    const n = nextId();
    await deliver('order.created', n);
    expect((await orderOf(n))?.cod_confirmation ?? null).toBeNull();
    expect(await ask(queued.id)).toBeNull();
    expect(await ledger(queued.id)).toBeUndefined();
    expect(await handleStoreCodAnswerJob(A, { orderId: done.id }, early)).toBeNull();
    expect(h.safeFetch).not.toHaveBeenCalled();
    // A question sent earlier is still answered, without a write to the store.
    const conversationId = await openChat(told.contact_id);
    expect(await reply({ accountId: A, contactId: told.contact_id, conversationId, replyId: `codc:${told.id}:yes` })).toEqual({ handled: true, outcome: 'confirmed' });
    expect(await jobs('commerce.store_cod_answer', told.id)).toHaveLength(0);
  });

  it('lets only an admin of the workspace change the settings, and never shows the secret', async () => {
    const change = (ctx: TenantContext, account = A) => withTenant(ctx, (tx) => updateWooStoreCod(tx, account, stores[A].id, { enabled: false, declinedStatus: null, onHold: true }));
    expect(await change({ accountId: A, userId: agentA, role: 'agent' })).toBeNull();
    expect(await change({ accountId: A, userId: viewerA, role: 'viewer' })).toBeNull();
    expect(await change(asB, B)).toBeNull();
    expect(await change(asB, A)).toBeNull();
    expect((await withTenant(asB, (tx) => listWooStores(tx, A)))).toEqual([]);
    expect((await withTenant(asA, (tx) => listWooStores(tx, A)))[0]).toMatchObject({ cod_confirm_enabled: true, cod_declined_status: 'cancelled', cod_confirm_on_hold: false });
    await expect(withTenant(asA, (tx) => tx.$queryRaw`SELECT webhook_secret_enc FROM woocommerce_stores`)).rejects.toThrow();
    await expect(q("UPDATE woocommerce_stores SET cod_declined_status='completed' WHERE id=$1", [stores[A].id])).rejects.toThrow(/cod_declined_status_check/);
  });
});
