import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// v1.4-j on PostgreSQL: the reorder reminder of Shopify and WooCommerce orders, from the store's delivery to the message. Queued once
// per order in the delivery's own transaction; sent once, only while every rule allows it. Meta is never called.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}
const h = vi.hoisted(() => ({ beforeCommit: false, text: vi.fn(), template: vi.fn(), beforeChat: vi.fn() }));
vi.mock('./contact-marketing-consent', async (actual) => {
  const real = await actual<typeof import('./contact-marketing-consent')>();
  // Between the plan and the send.
  return { ...real, resolveBuyerConversation: async (...args: Parameters<typeof real.resolveBuyerConversation>) => {
    await h.beforeChat();
    return real.resolveBuyerConversation(...args);
  } };
});
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: h.template, engineSendInteractive: vi.fn() }));
vi.mock('@/lib/commerce/webhook-receipts', async (actual) => {
  const real = await actual<typeof import('@/lib/commerce/webhook-receipts')>();
  return { ...real, markWebhookReceiptProcessed: async (...args: Parameters<typeof real.markWebhookReceiptProcessed>) => {
    if (h.beforeCommit) throw new Error('lost before commit');
    return real.markWebhookReceiptProcessed(...args);
  } };
});

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { saveShopifyStore, stopShopifyStore } from '@/lib/integrations/shopify/store';
import { processShopifyWebhook } from '@/lib/integrations/shopify/webhooks';
import { processWooWebhook } from '@/lib/integrations/woocommerce/process';
import { createWooStore } from '@/lib/integrations/woocommerce/stores';
import { handleOrderFollowupJob } from './order-followup';

const account = randomUUID(), owner = randomUUID(), number = randomUUID();
const ctx: TenantContext = { accountId: account, userId: owner, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const shop = `reorder-${seed}.myshopify.com`;
const meta = { attempts: 1, maxAttempts: 5 };
let client: pg.Client;
let store: { id: string; secret: string };
let lastId = Number(`${seed}000`), hook = 0;
const nextId = () => ++lastId;
const DAY = 86_400_000;
const ago = (days: number, minutes = 0) => new Date(Date.now() - days * DAY + minutes * 60_000);
const gmt = (date: Date) => date.toISOString().slice(0, 19);

const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await client.query(sql, args)).rows as T[];
/** A Shopify order placed `days` ago; `minute` orders its deliveries. */
const shopify = (id: number, minute: number, over: Record<string, unknown> = {}, days = 2) => processShopifyWebhook({
  topic: over.cancelled_at ? 'orders/cancelled' : over.fulfillment_status === 'fulfilled' ? 'orders/fulfilled' : 'orders/paid', shop, webhookId: `reorder-${seed}-${++hook}`, body: {
    id, name: `#${id}`, currency: 'INR', total_price: '500.00', subtotal_price: '500.00', financial_status: 'paid', phone: `+9197${String(id).slice(-8)}`,
    customer: { id: id * 10, first_name: 'Asha' }, line_items: [{ title: 'Neem soap', sku: 'NEEM', quantity: 2, price: '250.00' }],
    created_at: ago(days).toISOString(), updated_at: ago(1, minute).toISOString(), ...over,
  },
});
const woo = (id: number, minute: number, over: Record<string, unknown> = {}, days = 2) => {
  const rawBody = JSON.stringify({
    id, number: String(id), status: 'processing', currency: 'INR', total: '300.00', date_created_gmt: gmt(ago(days)), date_modified_gmt: gmt(ago(1, minute)),
    date_paid_gmt: gmt(ago(days)), billing: { first_name: 'Ravi', phone: `+9197${String(id).slice(-8)}`, country: 'IN' },
    line_items: [{ name: 'Tulsi', quantity: 3, subtotal: '300.00', total: '300.00' }], ...over,
  });
  return processWooWebhook({ storeId: store.id, rawBody, headers: new Headers({
    'x-wc-webhook-topic': 'order.updated', 'x-wc-webhook-delivery-id': `${seed}${++hook}`,
    'x-wc-webhook-signature': createHmac('sha256', store.secret).update(rawBody).digest('base64'),
  }) });
};
const SHIPPED = { fulfillment_status: 'fulfilled' };
const orderOf = async (externalId: string) => (await q<{ id: string; contact_id: string; status: string }>(
  'SELECT id, contact_id, status FROM orders WHERE account_id=$1 AND external_id=$2', [account, externalId]))[0];
const jobsOf = (orderId: string) => q<{ kind: string; dedupe_key: string; days: number }>(`SELECT payload->>'kind' AS kind, dedupe_key,
  (extract(epoch FROM run_at - now()) / 86400)::float AS days FROM jobs WHERE tenant_id=$1 AND type='commerce.order_followup' AND payload->>'orderId'=$2`, [account, orderId]);
const setDays = (days: number | null) => q(`INSERT INTO shop_marketing_settings(account_id,external_reorder_after_days) VALUES($1,$2)
  ON CONFLICT (account_id) DO UPDATE SET external_reorder_after_days=EXCLUDED.external_reorder_after_days`, [account, days]);
/** A shipped Shopify order of a buyer who agreed to marketing (unless `consent` is false). */
async function shipped({ consent = true } = {}) {
  const id = nextId();
  await shopify(id, 0, SHIPPED);
  const order = await orderOf(String(id));
  if (consent) await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [order.contact_id]);
  return { ...order, number: `#${id}` };
}
const run = (orderId: string) => handleOrderFollowupJob(account, { orderId, kind: 'repeat_purchase' }, meta);
const recorded = (orderId: string) => q('SELECT kind, status, reason FROM order_messages WHERE order_id=$1', [orderId]);

describe.skipIf(!db)('reorder reminder for store orders on PostgreSQL (v1.4-j)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: db!.owner });
    await client.connect();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Reorder','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Reorder',$2)", [account, owner]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [account, owner]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, account, owner, `pn-${account}`]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'reorder','en','Marketing','APPROVED','Hi {{1}}, time for more {{2}}? Last order {{3}}')`, [account, owner]);
    await q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'repeat_purchase','reorder','en')", [account]);
    await withTenant(ctx, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'test-only', scopes: ['read_orders'] }));
    const made = await withTenant(ctx, (tx) => createWooStore(tx, account, { storeUrl: `https://reorder-${seed}.example.com` }));
    store = { id: made.store.id, secret: made.webhookSecret };
  });
  beforeEach(async () => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    vi.stubEnv('WINBACK_REMINDERS_ENABLED', 'true');
    h.beforeCommit = false;
    h.text.mockReset();
    h.beforeChat.mockReset();
    h.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    await setDays(30);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (client) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2', [`shopify:reorder-${seed}-%`, `woocommerce:${store?.id}:%`]);
      await q('DELETE FROM accounts WHERE id=$1', [account]);
      await q('DELETE FROM auth_users WHERE id=$1', [owner]);
      await client.end();
    }
    await disconnectDatabases();
  });

  describe('queueing', () => {
    it('queues one reminder when the order first ships, whatever arrives afterwards', async () => {
      const id = nextId(), wooId = nextId();
      await shopify(id, 0);
      const order = await orderOf(String(id));
      expect(await jobsOf(order.id)).toEqual([]);
      await shopify(id, 5, SHIPPED);
      const first = await jobsOf(order.id);
      expect(first).toEqual([{ kind: 'repeat_purchase', dedupe_key: `ofu:${order.id}:repeat_purchase`, days: expect.closeTo(30, 1) }]);
      await setDays(10);
      await shopify(id, 2);
      await shopify(id, 5, SHIPPED);
      await shopify(id, 9, { ...SHIPPED, closed_at: ago(1, 9).toISOString() });
      expect((await jobsOf(order.id)).map((j) => Math.round(j.days))).toEqual([30]);

      await woo(wooId, 0);
      await woo(wooId, 5, { status: 'completed' });
      await woo(wooId, 5, { status: 'completed' });
      const wooOrder = await orderOf(`${store.id}:${wooId}`);
      expect((await jobsOf(wooOrder.id)).map((j) => [j.kind, Math.round(j.days)])).toEqual([['repeat_purchase', 10]]);
    });

    it('leaves no job when the delivery is rolled back', async () => {
      const id = nextId();
      const count = () => q("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND type='commerce.order_followup'", [account]);
      const before = await count();
      h.beforeCommit = true;
      await expect(shopify(id, 0, SHIPPED)).rejects.toThrow('lost before commit');
      expect([await orderOf(String(id)), await count()]).toEqual([undefined, before]);
    });

    it('queues nothing without the setting, the switch or a contact, or for an old, cancelled or partly shipped order', async () => {
      const none = async (over: Record<string, unknown> = SHIPPED, days = 2) => {
        const id = nextId();
        await shopify(id, 0, over, days);
        const order = await orderOf(String(id));
        expect(order).toBeDefined();
        expect(await jobsOf(order.id)).toEqual([]);
      };
      await none({ ...SHIPPED, phone: null, customer: null });
      await none(SHIPPED, 31);
      await none({ ...SHIPPED, created_at: null });
      await none({ fulfillment_status: 'partial' });
      await none({ ...SHIPPED, cancelled_at: ago(1).toISOString() });
      await setDays(null);
      await none();
      await setDays(30);
      vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
      await none();
    });
  });

  describe('sending', () => {
    it('opens a chat for a new buyer and sends the marketing template once, with the store\'s order number', async () => {
      const order = await shipped();
      expect(await q('SELECT id FROM conversations WHERE contact_id=$1', [order.contact_id])).toEqual([]);
      await run(order.id);
      await run(order.id);
      expect(h.template).toHaveBeenCalledTimes(1);
      expect(h.template.mock.calls[0][0]).toMatchObject({ contactId: order.contact_id, templateName: 'reorder', params: ['Asha', 'Neem soap', order.number] });
      expect(await q('SELECT id, whatsapp_config_id FROM conversations WHERE contact_id=$1', [order.contact_id]))
        .toEqual([{ id: h.template.mock.calls[0][0].conversationId, whatsapp_config_id: number }]);
      expect(h.text).not.toHaveBeenCalled();
      expect(await recorded(order.id)).toEqual([{ kind: 'repeat_purchase', status: 'sent', reason: null }]);
    });

    it('writes nothing into a chat that waits to be deleted, so it does go', async () => {
      const order = await shipped();
      const [{ id: chat }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [account, owner, order.contact_id, number]);
      expect(await requestChatDelete({ accountId: account, userId: owner, role: 'owner' }, chat, 'delete')).toBe(true);
      await run(order.id);
      expect(await recorded(order.id)).toEqual([{ kind: 'repeat_purchase', status: 'failed', reason: 'no_conversation' }]);
      expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key=$1', [`${account}:order:${order.id}:repeat_purchase`])).toEqual([]);
      expect(h.template).not.toHaveBeenCalled();
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id::text AS id, payload FROM jobs WHERE type='inbox.chat_delete' AND payload->>'conversationId'=$1", [chat]);
      expect(await runChatDelete(account, job.payload, job.id)).toBe('deleted');
    });

    it('is not sent when a win-back was claimed in the last day, also between the plan and the send', async () => {
      const before = await shipped(), between = await shipped();
      const winback = (contactId: string) => q("INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key) VALUES($1,$2,'winback',$3)", [account, contactId, randomUUID()]);
      await winback(before.contact_id);
      await run(before.id);
      expect(h.beforeChat).not.toHaveBeenCalled();
      h.beforeChat.mockImplementationOnce(() => winback(between.contact_id));
      await run(between.id);
      for (const { id } of [before, between]) expect(await recorded(id)).toEqual([{ kind: 'repeat_purchase', status: 'skipped', reason: 'cooldown' }]);
      expect(h.template).not.toHaveBeenCalled();
    });

    it('shows no store id for a WooCommerce order', async () => {
      const id = nextId();
      await woo(id, 0, { status: 'completed' });
      const order = await orderOf(`${store.id}:${id}`);
      await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [order.contact_id]);
      await run(order.id);
      const { params } = h.template.mock.calls[0][0] as { params: string[] };
      expect(params).toEqual(['Ravi', 'Tulsi', `#${id}`]);
      expect(params.join(' ')).not.toContain(store.id);
    });

    it('records why it did not send', async () => {
      const again = await shipped(), cancelled = await shipped(), refused = await shipped({ consent: false }), out = await shipped(), off = await shipped();
      await q("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status) VALUES($1,'whatsapp',$2,'INR',100,'new')", [account, again.contact_id]);
      await q("UPDATE orders SET status='cancelled' WHERE id=$1", [cancelled.id]);
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out.contact_id]);
      for (const o of [again, cancelled, refused, out]) await run(o.id);
      await setDays(null);
      await run(off.id);
      const reasons = [];
      for (const o of [again, cancelled, refused, out, off]) reasons.push((await recorded(o.id))[0]);
      expect(reasons).toEqual(['order_placed', 'stale_status', 'no_marketing_consent', 'opted_out', 'reorder_off']
        .map((reason) => ({ kind: 'repeat_purchase', status: 'skipped', reason })));
      expect(h.template).not.toHaveBeenCalled();
    });

    it('sends nothing once the store was disconnected or the app uninstalled', async () => {
      const connect = () => withTenant(ctx, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'test-only', scopes: ['read_orders'] }));
      const gone = await shipped(), back = await shipped();
      await withTenant(ctx, (tx) => stopShopifyStore(tx, account), getWorkerPrisma());
      await run(gone.id);
      await connect();
      await run(back.id);

      const id = nextId(), kept = store;
      const made = await withTenant(ctx, (tx) => createWooStore(tx, account, { storeUrl: `https://gone-${seed}.example.com` }));
      store = { id: made.store.id, secret: made.webhookSecret };
      await woo(id, 0, { status: 'completed' });
      store = kept;
      const wooOrder = await orderOf(`${made.store.id}:${id}`);
      await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [wooOrder.contact_id]);
      await q('DELETE FROM woocommerce_stores WHERE id=$1', [made.store.id]);
      await run(wooOrder.id);

      for (const orderId of [gone.id, wooOrder.id])
        expect(await recorded(orderId)).toEqual([{ kind: 'repeat_purchase', status: 'skipped', reason: 'store_disconnected' }]);
      expect(await recorded(back.id)).toEqual([{ kind: 'repeat_purchase', status: 'sent', reason: null }]);
      expect(h.template).toHaveBeenCalledTimes(1);
    });

    it('never repeats an unclear send, and sends nothing with the switch off', async () => {
      const order = await shipped(), later = await shipped();
      h.template.mockRejectedValueOnce(new Error('socket hang up'));
      // Thrown so the job stays visible until its last attempt; no attempt sends again.
      for (let i = 0; i < 2; i++) await expect(run(order.id)).rejects.toThrow('reconciliation');
      expect(h.template).toHaveBeenCalledTimes(1);
      expect(await recorded(order.id)).toEqual([{ kind: 'repeat_purchase', status: 'outcome_unknown', reason: 'uncertain' }]);
      vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
      await run(later.id);
      expect([h.template.mock.calls.length, await recorded(later.id)]).toEqual([1, []]);
    });
  });
});
