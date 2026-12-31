import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v3.1-f on PostgreSQL: the follow-up of an unanswered cash-on-delivery question: one reminder, the tags, the automatic cancel and the
// late answer. The WhatsApp senders and the call to the merchant's shop are the only fakes; orders, jobs, intents, stock and RLS are real.
const h = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), interactive: vi.fn(), safeFetch: vi.fn(), beforeDispatch: null as null | (() => Promise<unknown>) }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: h.template, engineSendInteractive: h.interactive }));
vi.mock('@/lib/webhooks/safe-fetch', async (orig) => ({ ...(await orig<object>()), safeFetch: h.safeFetch }));
// sendCodPlan resolves the audit user after the plan and before the intent: the place where an answer can slip in.
vi.mock('@/lib/api/v1/contacts', async (orig) => {
  const real = await orig<typeof import('@/lib/api/v1/contacts')>();
  return { ...real, resolveAuditUserId: async (...args: Parameters<typeof real.resolveAuditUserId>) => {
    const hook = h.beforeDispatch;
    h.beforeDispatch = null;
    await hook?.();
    return real.resolveAuditUserId(...args);
  } };
});

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { handleStoreCodCancelJob, signCodAnswer } from '@/lib/integrations/woocommerce/cod-writeback';
import { createWooStore } from '@/lib/integrations/woocommerce/stores';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview, type NeedsReviewAction } from '@/lib/needs-review/review';
import { codPrepaidReference } from '@/lib/payments/cod-prepaid-rules';
import { handleCodConfirmJob, handleCodConfirmReply } from './cart-followup-jobs';
import { placeOrder } from './checkout';
import { handleCodFollowupJob } from './cod-followup';
import { setCodTagTx } from './cod-followup-rules';
import { getCodFollowup, saveCodFollowup } from './cod-followup-settings';
import { recordDispatch, systemCancelUnconfirmedCodTx } from './order-lifecycle';
import { issueSessionTx, loadSession, quoteSessionTx, setAddressTx, setPaymentMethodTx, updateCartTx } from './storefront';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const A = randomUUID(), B = randomUUID(), admin = randomUUID(), agent = randomUUID();
const asAdmin = { accountId: A, userId: admin, role: 'admin' as const };
const asAgent = { accountId: A, userId: agent, role: 'agent' as const };
const asB = { accountId: B, userId: admin, role: 'owner' as const };
const product = randomUUID(), variant = randomUUID(), number = randomUUID();
const seed = String(Date.now()).slice(-7);
const meta = { attempts: 1, maxAttempts: 5 }, LAST = { attempts: 5, maxAttempts: 5 }, early = { attempts: 1, maxAttempts: 8 };
const ADDRESS = { name: 'Test buyer', phone: '+919876543210', line1: '1 MG Road', city: 'Bengaluru', state: 'Karnataka', state_code: '29', postal_code: '560001', country: 'IN' };
const HOUR = 3_600_000;
/** After the reminder (12 hours by default) with room to spare. */
const later = () => new Date(Date.now() + 13 * HOUR);
const stores: Record<string, { id: string; secret: string; url: string }> = {};
let db: pg.Client;
let n = 0;

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId = A) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const scoped = <T,>(fn: () => Promise<T>, accountId = A) => withJobScope({ accountId, role: 'owner' }, fn);
const ask = (orderId: string) => scoped(() => handleCodConfirmJob(A, { orderId }, meta));
const remind = (orderId: string, m = meta, now?: Date) => scoped(() => handleCodFollowupJob(A, { orderId, step: 'reminder' }, m, now));
const final = (orderId: string, now = later(), accountId = A) => scoped(() => handleCodFollowupJob(accountId, { orderId, step: 'final' }, meta, now), accountId);
const cancelInStore = (orderId: string, m = early) => scoped(() => handleStoreCodCancelJob(A, { orderId }, m));
const settings = (over: { enabled?: boolean; auto?: boolean; account?: string } = {}) => q(`INSERT INTO cod_followup_settings(account_id,enabled,auto_cancel)
  VALUES($1,$2,$3) ON CONFLICT (account_id) DO UPDATE SET enabled=EXCLUDED.enabled, auto_cancel=EXCLUDED.auto_cancel`, [over.account ?? A, over.enabled ?? true, over.auto ?? false]);
const orderRow = async (id: string) => (await q('SELECT status, cod_confirmation, tags FROM orders WHERE id=$1', [id]))[0];
const ledger = async (id: string, kind = 'cod_reminder') => (await q('SELECT status, reason FROM order_messages WHERE order_id=$1 AND kind=$2', [id, kind]))[0];
const events = (id: string) => q('SELECT kind, detail, actor FROM order_events WHERE order_id=$1 ORDER BY kind', [id]);
const kinds = async (id: string) => (await events(id)).map((e) => e.kind);
const jobs = (id: string, step?: string) => q(`SELECT type, payload, run_at, dedupe_key, max_attempts FROM jobs WHERE type IN ('commerce.cod_followup','commerce.store_cod_cancel')
  AND payload->>'orderId'=$1 AND ($2::text IS NULL OR payload->>'step'=$2)`, [id, step ?? null]);
const intent = async (id: string, key: string) => (await q('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${A}:order:${id}:${key}`]))[0]?.status;

/** An admin decides an unclear send in Needs review. */
const review = async (id: string, key: string, action: NeedsReviewAction) => resolveNeedsReview(asAdmin,
  (await q('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${A}:order:${id}:${key}`]))[0].id, action);

type Person = { id: string; conversation: string };
async function person(wrote = '10 minutes'): Promise<Person> {
  const id = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id", [A, admin, `+9197${seed}${n++}`]))[0].id;
  const conversation = (await q('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id::text AS id', [A, admin, id, number]))[0].id;
  await writes(conversation, 'hi', wrote);
  return { id, conversation };
}
const writes = (conversation: string, text: string, ago = '0 seconds') => q(
  "INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text',$3,now()-$4::interval)", [A, conversation, text, ago]);

/** A confirmed cash-on-delivery order that waits for its buyer's answer, straight into the table. */
async function codOrder(over: Record<string, unknown> = {}, who?: Person) {
  const buyer = who ?? await person();
  const row: Record<string, unknown> = { id: randomUUID(), account_id: A, source: 'storefront', contact_id: buyer.id, conversation_id: buyer.conversation, currency: 'INR',
    subtotal_minor: 100_000, shipping_minor: 0, tax_minor: 0, tax_inclusive: true, total_minor: 100_000, status: 'confirmed', priced_at: new Date(), payment_method: 'cod',
    cod_confirmation: 'pending', delivery_method: 'ship', shipping_address: JSON.stringify(ADDRESS), ...over };
  const keys = Object.keys(row);
  await q(`INSERT INTO orders(${keys.join(',')}) VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
  return { id: row.id as string, buyer };
}
const storeOrder = (source: 'shopify' | 'woocommerce', storeId: string, who?: Person) => codOrder({
  source, external_id: source === 'shopify' ? String(9_000_000 + n) : `${storeId}:${7000 + n}`, external_number: `S-${n++}`, external_store_id: storeId, external_status: 'processing',
  priced_at: null, shipping_address: null }, who);
/** Asked and reminded; nothing answered. */
async function reminded(over: Record<string, unknown> = {}, who?: Person) {
  const order = await codOrder(over, who);
  await ask(order.id);
  expect(await remind(order.id)).toBe('sent');
  return order;
}
const tap = (order: { id: string; buyer: Person }, choice: 'yes' | 'no') => scoped(() => handleCodConfirmReply({
  accountId: A, contactId: order.buyer.id, conversationId: order.buyer.conversation, replyId: `codc:${order.id}:${choice}` }));
const setSent = (id: string, kind: string) => q("INSERT INTO order_messages(account_id,order_id,kind,status) VALUES($1,$2,$3,'sent')", [A, id, kind]);

/** Placed through the shop checkout, so it holds stock. */
async function checkoutOrder(): Promise<{ id: string; buyer: Person }> {
  const buyer = await person(), sessionId = randomUUID();
  await worker((tx) => issueSessionTx(tx, A, { sessionId, contactId: buyer.id, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null }));
  await worker((tx) => updateCartTx(tx, A, sessionId, { expectedVersion: 1, lines: [{ variantId: variant, qty: 1 }] }));
  await worker((tx) => setAddressTx(tx, A, sessionId, { expectedVersion: 2, address: ADDRESS }));
  await worker((tx) => setPaymentMethodTx(tx, A, sessionId, { expectedVersion: 3, paymentMethod: 'cod' }));
  const quote = await worker(async (tx) => (await quoteSessionTx(tx, A, (await loadSession(tx, A, sessionId))!)).result);
  if (!quote.ok) throw new Error(`quote refused: ${quote.code}`);
  const placed = await placeOrder(A, sessionId, { expectedVersion: 4, expectedTotalMinor: quote.quote.totalMinor, clientRequestId: randomUUID() });
  return { id: placed.orderId, buyer };
}
async function courier(orderId: string, state = 'created') {
  await q("INSERT INTO courier_connections(account_id,provider,api_email,pickup_location) SELECT $1,'shiprocket','api@example.invalid','Primary' WHERE NOT EXISTS (SELECT 1 FROM courier_connections WHERE account_id=$1)", [A]);
  await q(`INSERT INTO order_shipments(account_id,order_id,connection_id,reference,create_state,length_cm,breadth_cm,height_cm,weight_grams)
    SELECT $1,$2,id,$3,$4,10,10,10,500 FROM courier_connections WHERE account_id=$1 LIMIT 1`, [A, orderId, `bx${randomUUID().replaceAll('-', '').slice(0, 12)}`, state]);
}
const ok = (body: unknown, status = 200) => ({ ok: true, status, contentType: 'application/json', body: JSON.stringify(body) });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('the follow-up of an unanswered COD question (v3.1-f) on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'v3.1-f', 'test-only-hash' FROM unnest($1::uuid[]) x", [[admin, agent]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'v3.1-f A',$3),($2,'v3.1-f B',$3)", [A, B, admin]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'admin'),($1,$4,'agent'),($2,$3,'owner')", [A, B, admin, agent]);
    await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default) VALUES($1,$2,$3,$4,'test-token','connected',true)", [number, A, admin, `pn-${A}`]);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes,cod_enabled,cod_fee_minor,cod_confirm_enabled)
      VALUES($1,'INR',true,1800,true,15,true,0,true)`, [A]);
    await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',5000)", [A]);
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Tulsi drops','published',now())", [product, A]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TUL-60',49900)", [variant, A, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)', [A, variant]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,buttons)
      VALUES($1,$2,'cod_ask','en','Utility','APPROVED','Hi {{1}}, please confirm order {{2}}',$3::jsonb)`,
    [A, admin, JSON.stringify([{ type: 'QUICK_REPLY', text: 'Confirm' }, { type: 'QUICK_REPLY', text: 'Cancel order' }])]);
    for (const [account, ctx] of [[A, asAdmin], [B, asB]] as const) {
      const url = `https://codf-${account === A ? 'a' : 'b'}-${seed}.example.com`;
      const made = await withTenant(ctx, (tx) => createWooStore(tx, account, { storeUrl: url }));
      stores[account] = { id: made.store.id, secret: made.webhookSecret, url };
      await q('UPDATE woocommerce_stores SET cod_confirm_enabled=true WHERE id=$1', [made.store.id]);
    }
  });
  beforeEach(async () => {
    for (const name of ['COD_FOLLOWUP_ENABLED', 'EXTERNAL_ORDERS_ENABLED', 'WOOCOMMERCE_COD_CONFIRM_ENABLED']) vi.stubEnv(name, 'true');
    vi.stubEnv('COD_TO_PREPAID_ENABLED', '');
    h.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    h.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    h.interactive.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.buttons' });
    h.safeFetch.mockReset().mockResolvedValue(ok({ ok: true, result: 'saved', status_changed: true, status_kept: false }));
    h.beforeDispatch = null;
    await q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'cod_confirm','cod_ask','en') ON CONFLICT DO NOTHING", [A]);
    await settings();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('does nothing while the switch or the workspace setting is off', async () => {
    const off = async (code: string) => {
      const order = await codOrder();
      expect(await ask(order.id)).toEqual({ status: 'sent', reason: null });
      expect(await jobs(order.id)).toEqual([]);
      expect([await remind(order.id), await final(order.id)]).toEqual([code, code]);
      expect([await ledger(order.id), await events(order.id), await jobs(order.id)]).toEqual([undefined, [], []]);
      expect(await tap(order, 'yes')).toEqual({ handled: true, outcome: 'confirmed' });
      expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'confirmed', tags: [] });
      expect(h.interactive).toHaveBeenCalledTimes(1);
      expect(h.text).toHaveBeenCalledTimes(1);
      h.interactive.mockClear();
      h.text.mockClear();
    };
    await settings({ auto: true });
    vi.stubEnv('COD_FOLLOWUP_ENABLED', 'TRUE');
    await off('switch_off');
    vi.stubEnv('COD_FOLLOWUP_ENABLED', 'true');
    await settings({ enabled: false, auto: true });
    await settings({ enabled: true, auto: true, account: B });
    await off('disabled');
  });

  it('starts with the question recorded as sent, once, and with no other result', async () => {
    const order = await codOrder();
    const before = Date.now();
    await ask(order.id);
    await ask(order.id);
    const queued = await jobs(order.id);
    expect(queued).toMatchObject([{ type: 'commerce.cod_followup', payload: { orderId: order.id, step: 'reminder' } }]);
    expect(Math.abs(queued[0].run_at.getTime() - before - 2 * HOUR)).toBeLessThan(60_000);

    const skipped = await codOrder();
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [skipped.buyer.id]);
    const blocked = await codOrder();
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [blocked.buyer.conversation]);
    const unclear = await codOrder();
    expect([(await ask(skipped.id))?.status, (await ask(blocked.id))?.status]).toEqual(['skipped', 'blocked']);
    h.interactive.mockRejectedValueOnce(new Error('socket closed'));
    await expect(ask(unclear.id)).rejects.toThrow();
    for (const { id } of [skipped, blocked, unclear]) expect(await jobs(id)).toEqual([]);
  });

  it('reminds once with the same two buttons, then queues the last step', async () => {
    const order = await codOrder();
    await ask(order.id);
    h.interactive.mockClear();
    const before = Date.now();
    expect(await remind(order.id)).toBe('sent');
    const [message] = h.interactive.mock.calls[0];
    expect(message).toMatchObject({ contactId: order.buyer.id, conversationId: order.buyer.conversation, orderNotice: true });
    expect(message.payload.buttons.map((b: { id: string }) => b.id)).toEqual([`codc:${order.id}:yes`, `codc:${order.id}:no`]);
    expect(message.payload.body).toMatch(/^Reminder: /);
    expect(message.payload.body).not.toContain('will be cancelled');
    expect(await ledger(order.id)).toEqual({ status: 'sent', reason: null });
    const [last, ...more] = await jobs(order.id, 'final');
    expect(more).toEqual([]);
    expect(Math.abs(last.run_at.getTime() - before - 12 * HOUR)).toBeLessThan(60_000);
    expect(await remind(order.id)).toBe('already_sent');
    expect(h.interactive).toHaveBeenCalledTimes(1);
    expect(await jobs(order.id, 'final')).toHaveLength(1);

    await settings({ auto: true });
    await reminded();
    expect(h.interactive.mock.calls.at(-1)![0].payload.body).toContain('will be cancelled');
  });

  it('records a reminder that went out before a crash, without sending it again', async () => {
    const order = await codOrder();
    await ask(order.id);
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')", [A, `${A}:order:${order.id}:cod_reminder`]);
    h.interactive.mockClear();
    expect(await remind(order.id)).toBe('sent');
    expect(h.interactive).not.toHaveBeenCalled();
    expect(await jobs(order.id, 'final')).toHaveLength(1);
  });

  it('sends no reminder to a customer who answered, before the job or between its plan and its send', async () => {
    const early = await codOrder();
    await ask(early.id);
    await tap(early, 'yes');
    h.interactive.mockClear();
    expect(await remind(early.id)).toBe('not_waiting');
    expect([await ledger(early.id), await jobs(early.id, 'final')]).toEqual([undefined, []]);

    const between = await codOrder();
    await ask(between.id);
    h.interactive.mockClear();
    h.beforeDispatch = () => q("UPDATE orders SET cod_confirmation='confirmed' WHERE id=$1", [between.id]);
    expect(await remind(between.id)).toBe('answered');
    expect(h.interactive).not.toHaveBeenCalled();
    expect(await intent(between.id, 'cod_reminder')).toBe('failed');
    expect(await ledger(between.id)).toEqual({ status: 'skipped', reason: 'answered' });
    expect(await final(between.id)).toBe('not_waiting');
    expect(await kinds(between.id)).toEqual([]);
  });

  it('uses the approved template outside the window, and without one still ends with a tag', async () => {
    await settings({ auto: true });
    const outside = await codOrder({}, await person('30 hours'));
    await ask(outside.id);
    expect(await remind(outside.id)).toBe('sent');
    expect(h.interactive).not.toHaveBeenCalled();
    expect(h.template).toHaveBeenCalledTimes(2);
    expect(h.template.mock.calls[1][0]).toMatchObject({ templateName: 'cod_ask', serviceMessage: true });
    expect(h.template.mock.calls[1][0].messageParams.buttonParams).toBeUndefined();

    const woo = await storeOrder('woocommerce', stores[A].id, await person('30 hours'));
    await ask(woo.id);
    expect(await remind(woo.id)).toBe('sent');
    expect(h.template.mock.calls.at(-1)![0].messageParams.buttonParams).toEqual({ 0: `codc:${woo.id}:yes`, 1: `codc:${woo.id}:no` });

    const none = await codOrder({}, await person('30 hours'));
    await ask(none.id);
    await q('DELETE FROM order_notice_templates WHERE account_id=$1', [A]);
    expect(await remind(none.id)).toBe('no_template');
    expect(await ledger(none.id)).toEqual({ status: 'blocked', reason: 'no_template' });
    expect(await jobs(none.id, 'final')).toHaveLength(1);
    expect(await final(none.id)).toBe('reminder_not_sent');
    expect(await orderRow(none.id)).toMatchObject({ status: 'confirmed', tags: ['cod_unconfirmed'] });
  });

  it('never repeats an unclear reminder, shows it to staff, and does not cancel on it', async () => {
    await settings({ auto: true });
    const order = await codOrder();
    await ask(order.id);
    h.interactive.mockClear().mockRejectedValueOnce(new Error('socket closed'));
    await expect(remind(order.id)).rejects.toThrow();
    await expect(remind(order.id)).rejects.toThrow();
    expect(await remind(order.id, LAST)).toBe('uncertain');
    expect(h.interactive).toHaveBeenCalledTimes(1);
    expect(await ledger(order.id)).toEqual({ status: 'outcome_unknown', reason: 'uncertain' });
    expect((await listNeedsReview(asAdmin, { kind: 'order' })).items).toContainEqual(expect.objectContaining({ kind: 'order', contact: expect.objectContaining({ id: order.buyer.id }) }));
    expect(await final(order.id)).toBe('reminder_not_sent');
    expect(await events(order.id)).toEqual([{ kind: 'cod_unconfirmed', detail: 'reminder_not_sent', actor: 'system' }]);
    expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
  });

  it('announces no cancel in a reminder sent again after the last step ended', async () => {
    await settings({ auto: true });
    const [late, inTime] = [await codOrder(), await codOrder()];
    for (const { id } of [late, inTime]) {
      await ask(id);
      h.interactive.mockRejectedValueOnce(new Error('socket closed'));
      expect(await remind(id, LAST)).toBe('uncertain');
    }
    expect(await final(late.id)).toBe('reminder_not_sent');
    for (const { id } of [late, inTime]) await review(id, 'cod_reminder', 'send_again');
    expect(await remind(late.id)).toBe('sent');
    expect(h.interactive.mock.calls.at(-1)![0].payload.body).toMatch(/^Reminder: /);
    expect(h.interactive.mock.calls.at(-1)![0].payload.body).not.toContain('will be cancelled');
    expect(await final(late.id)).toBe('already_ended');
    expect((await orderRow(late.id)).status).toBe('confirmed');
    // Sent again before the last step: the cancel still comes, so it is announced.
    expect(await remind(inTime.id)).toBe('sent');
    expect(h.interactive.mock.calls.at(-1)![0].payload.body).toContain('will be cancelled');
    expect(await final(inTime.id)).toBe('cancelled');
  });

  it('follows up a question an admin marked as sent, and only then', async () => {
    await settings({ auto: true });
    const order = await codOrder();
    h.interactive.mockRejectedValueOnce(new Error('socket closed'));
    await expect(ask(order.id)).rejects.toThrow();
    expect(await remind(order.id)).toBe('question_not_sent');
    const before = Date.now();
    await review(order.id, 'cod_confirm', 'was_sent');
    const queued = await jobs(order.id);
    expect(queued).toMatchObject([{ type: 'commerce.cod_followup', payload: { orderId: order.id, step: 'reminder' } }]);
    expect(Math.abs(queued[0].run_at.getTime() - before - 2 * HOUR)).toBeLessThan(60_000);
    expect(await ask(order.id)).toBeNull();
    expect(await remind(order.id)).toBe('sent');
    expect(await final(order.id)).toBe('cancelled');

    vi.stubEnv('COD_FOLLOWUP_ENABLED', '');
    const off = await codOrder();
    h.interactive.mockRejectedValueOnce(new Error('socket closed'));
    await expect(ask(off.id)).rejects.toThrow();
    await review(off.id, 'cod_confirm', 'was_sent');
    expect(await jobs(off.id)).toEqual([]);
  });

  it('only tags the order while the automatic cancel is off, and a later Yes still counts', async () => {
    const order = await reminded();
    expect(await final(order.id)).toBe('auto_cancel_off');
    expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
    expect(await final(order.id)).toBe('already_ended');
    expect(await events(order.id)).toEqual([{ kind: 'cod_unconfirmed', detail: null, actor: 'system' }]);
    expect(await tap(order, 'yes')).toEqual({ handled: true, outcome: 'confirmed' });
    expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'confirmed', tags: ['cod_confirmed'] });

    const declined = await reminded();
    expect(await tap(declined, 'no')).toEqual({ handled: true, outcome: 'declined' });
    expect(await orderRow(declined.id)).toEqual({ status: 'confirmed', cod_confirmation: 'declined', tags: ['cod_cancelled'] });
  });

  it('waits the whole gap after a reminder that went out late', async () => {
    const order = await reminded();
    expect(await final(order.id, new Date())).toBe('held');
    expect(await jobs(order.id, 'final')).toHaveLength(2);
    expect(await final(order.id, new Date())).toBe('held');
    expect(await jobs(order.id, 'final')).toHaveLength(2);
    expect(await kinds(order.id)).toEqual([]);
  });

  it('cancels the order of a silent customer once, and releases its stock and coupon', async () => {
    await settings({ auto: true });
    const order = await checkoutOrder();
    const coupon = (await q("INSERT INTO coupons(account_id,code,kind,value) VALUES($1,$2,'fixed',100) RETURNING id", [A, `C${seed}`]))[0].id;
    await q("INSERT INTO coupon_redemptions(account_id,coupon_id,order_id,contact_id,status) VALUES($1,$2,$3,$4,'reserved')", [A, coupon, order.id, order.buyer.id]);
    const held = async () => (await q('SELECT status FROM stock_reservations WHERE order_id=$1', [order.id])).map((r) => r.status);
    expect(await held()).toEqual(['held']);
    await ask(order.id);
    await remind(order.id);
    expect(await final(order.id)).toBe('cancelled');
    expect(await orderRow(order.id)).toEqual({ status: 'cancelled', cod_confirmation: 'pending', tags: ['cod_cancelled'] });
    expect(await held()).toEqual(['released']);
    expect((await q('SELECT status FROM coupon_redemptions WHERE order_id=$1', [order.id]))[0].status).toBe('released');
    const history = await events(order.id);
    expect(history).toEqual(expect.arrayContaining([{ kind: 'cod_unconfirmed', detail: null, actor: 'system' }, { kind: 'cod_auto_cancelled', detail: null, actor: 'system' },
      expect.objectContaining({ kind: 'status_changed', actor: 'system' })]));
    expect(await final(order.id)).toBe('already_ended');
    expect(await events(order.id)).toEqual(history);
  });

  it('records a Yes after the automatic cancel for staff and changes nothing else', async () => {
    await settings({ auto: true });
    const order = await reminded();
    expect(await final(order.id)).toBe('cancelled');
    for (let i = 0; i < 2; i++) expect(await tap(order, 'yes')).toEqual({ handled: true, outcome: 'late' });
    expect((await events(order.id)).filter((e) => e.kind === 'cod_late_answer')).toEqual([{ kind: 'cod_late_answer', detail: 'yes', actor: 'customer' }]);
    expect(await orderRow(order.id)).toEqual({ status: 'cancelled', cod_confirmation: 'pending', tags: ['cod_cancelled'] });
    expect(h.text).toHaveBeenCalledTimes(1);
    expect(h.text.mock.calls[0][0]).toMatchObject({ contactId: order.buyer.id, serviceMessage: true, text: expect.stringContaining('already passed') });
    expect(await intent(order.id, 'cod_late_reply')).toBe('accepted');
    // A Yes after a No is recorded too, without a second reply.
    const changedMind = await reminded();
    await final(changedMind.id);
    h.text.mockClear();
    for (const choice of ['no', 'yes', 'no'] as const) expect((await tap(changedMind, choice)).outcome).toBe('late');
    expect((await events(changedMind.id)).filter((e) => e.kind === 'cod_late_answer').map((e) => e.detail).sort()).toEqual(['no', 'yes']);
    expect(h.text).toHaveBeenCalledTimes(1);
    // Somebody else's tap is still nobody's answer.
    const stranger = await person();
    expect(await tap({ id: order.id, buyer: stranger }, 'yes')).toEqual({ handled: false, outcome: 'ignored' });
  });

  it('does not cancel after the customer wrote, in any of their chats', async () => {
    await settings({ auto: true });
    const same = await reminded();
    await writes(same.buyer.conversation, 'when does it arrive?');
    const other = await reminded();
    const widget = (await q("INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,'v3.1-f',$2) RETURNING id", [A, `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`]))[0].id;
    const second = (await q("INSERT INTO conversations(account_id,user_id,contact_id,channel,web_widget_id) VALUES($1,$2,$3,'webchat',$4) RETURNING id", [A, admin, other.buyer.id, widget]))[0].id;
    await writes(second, 'hello');
    for (const { id } of [same, other]) {
      expect(await final(id)).toBe('customer_replied');
      expect(await orderRow(id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
      expect(await events(id)).toEqual([{ kind: 'cod_unconfirmed', detail: 'customer_replied', actor: 'system' }]);
    }
  });

  it('leaves an order that staff took over alone', async () => {
    await settings({ auto: true });
    const wrote = await reminded();
    await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text) VALUES($1,$2,'agent','text','we call you')", [A, wrote.buyer.conversation]);
    const changed = await reminded();
    await q("INSERT INTO order_events(account_id,order_id,kind,actor,actor_user_id) VALUES($1,$2,'feedback','staff',$3)", [A, changed.id, agent]);
    for (const { id } of [wrote, changed]) {
      expect(await final(id)).toBe('staff_handled');
      expect(await orderRow(id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
    }

    // Confirmed by phone: the tag stops the reminder and the last step.
    const byPhone = (id: string) => q("UPDATE orders SET tags='{vip,cod_confirmed}' WHERE id=$1", [id]);
    const before = await codOrder(), between = await codOrder(), after = await reminded();
    await ask(before.id);
    await ask(between.id);
    await byPhone(before.id);
    await byPhone(after.id);
    h.interactive.mockClear();
    h.beforeDispatch = () => byPhone(between.id);
    expect([await remind(before.id), await remind(between.id), await final(after.id)]).toEqual(['staff_confirmed', 'answered', 'staff_confirmed']);
    expect(h.interactive).not.toHaveBeenCalled();
    expect(await orderRow(after.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['vip', 'cod_confirmed'] });
  });

  it('announces no cancel in the reminder once the customer wrote', async () => {
    await settings({ auto: true });
    const order = await codOrder();
    await ask(order.id);
    await writes(order.buyer.conversation, 'yes, send it');
    expect(await remind(order.id)).toBe('sent');
    expect(h.interactive.mock.calls.at(-1)![0].payload.body).not.toContain('will be cancelled');
  });

  it('tries again, once, when the check before the reminder could not read', async () => {
    const order = await codOrder();
    await ask(order.id);
    h.interactive.mockClear();
    h.beforeDispatch = () => q('REVOKE SELECT ON orders FROM bodhinox_worker');
    try {
      await expect(remind(order.id)).rejects.toThrow('cod_check_failed');
    } finally {
      await q('GRANT SELECT ON orders TO bodhinox_worker');
    }
    expect(h.interactive).not.toHaveBeenCalled();
    expect([await intent(order.id, 'cod_reminder'), await ledger(order.id)]).toEqual(['failed', undefined]);
    expect(await remind(order.id)).toBe('sent');
    expect(await remind(order.id)).toBe('already_sent');
    expect(h.interactive).toHaveBeenCalledTimes(1);
    expect(await ledger(order.id)).toEqual({ status: 'sent', reason: null });
  });

  it('never cancels an order that shipped, was paid, or may be paid online', async () => {
    await settings({ auto: true });
    const cases: [string, (id: string) => Promise<unknown>][] = [
      ['order_not_open', (id) => recordDispatch(asAdmin, id, { from: 'confirmed' })],
      ['paid', (id) => q('UPDATE orders SET paid_at=now(), amount_paid_minor=100000 WHERE id=$1', [id])],
      ['paid', (id) => q('UPDATE orders SET amount_paid_minor=500 WHERE id=$1', [id])],
      // An ordinary payment link, paid at the provider and not booked here yet.
      ['paid', (id) => q(`INSERT INTO payment_links(account_id,order_id,provider,reference_id,amount_minor,currency,status,paid_at)
        VALUES($1,$2,'razorpay',$3,100000,'INR','paid',now())`, [A, id, `ref_${randomUUID()}`])],
      ['shipment_live', (id) => courier(id)],
      ['prepaid_offer_open', async (id) => {
        const ref = codPrepaidReference(id);
        await q(`INSERT INTO cod_prepaid_offers(id,account_id,order_id,reference_id,currency,order_due_minor,percent_bps,discount_minor,amount_minor,expires_at,status)
          VALUES($1,$2,$3,$4,'INR',100000,500,5000,95000,now()+interval '2 days','sent')`, [randomUUID(), A, id, ref]);
        await q(`INSERT INTO payment_links(account_id,order_id,provider,reference_id,amount_minor,currency,status,expires_at)
          VALUES($1,$2,'razorpay',$3,95000,'INR','created',now()+interval '2 days')`, [A, id, ref]);
      }],
    ];
    for (const [code, change] of cases) {
      const order = await reminded();
      await change(order.id);
      const before = await orderRow(order.id);
      expect(await final(order.id), code).toBe(code);
      expect(await orderRow(order.id)).toEqual({ ...before, tags: ['cod_unconfirmed'] });
      expect((await events(order.id)).filter((e) => e.kind.startsWith('cod_'))).toEqual([{ kind: 'cod_unconfirmed', detail: code, actor: 'system' }]);
    }
  });

  it('never loses an answer that arrives during the cancel', async () => {
    await settings({ auto: true });
    for (let i = 0; i < 8; i++) {
      const order = await reminded();
      const jobFirst = i % 2 === 0;
      const pair = jobFirst ? [final(order.id), tap(order, 'yes')] : [tap(order, 'yes'), final(order.id)];
      await Promise.all(pair);
      const row = await orderRow(order.id), history = await kinds(order.id);
      if (row.status === 'cancelled') {
        expect(row.cod_confirmation).toBe('pending');
        expect(history).toContain('cod_late_answer');
      } else {
        expect(row).toEqual({ status: 'confirmed', cod_confirmation: 'confirmed', tags: ['cod_confirmed'] });
        expect(history).toEqual(['cod_customer_confirmed']);
      }
    }
  });

  it('only tags a Shopify order, whatever the workspace chose', async () => {
    await settings({ auto: true });
    const order = await storeOrder('shopify', 'demo.myshopify.com');
    await setSent(order.id, 'cod_confirm');
    expect(await remind(order.id)).toBe('store_order');
    expect(await final(order.id)).toBe('tag_only_source');
    expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
    expect(await jobs(order.id)).toEqual([]);
  });

  describe('WooCommerce', () => {
    beforeEach(() => settings({ auto: true }));
    const requested = async () => {
      const order = await storeOrder('woocommerce', stores[A].id);
      await ask(order.id);
      expect(await remind(order.id)).toBe('sent');
      expect(await final(order.id)).toBe('cancel_requested');
      return order;
    };
    const cancelEvents = async (id: string) => (await events(id)).filter((e) => e.kind.startsWith('store_cancel')).map((e) => [e.kind, e.detail]);

    it('asks the store with a signed message, once, and leaves our copy to its webhook', async () => {
      const order = await requested();
      await q("UPDATE outbound_intents SET created_at=created_at - interval '1 hour' WHERE idempotency_key=$1", [`${A}:order:${order.id}:cod_confirm`]);
      expect(await kinds(order.id)).toEqual(['cod_auto_cancel_requested', 'cod_unconfirmed']);
      expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_unconfirmed'] });
      expect((await jobs(order.id)).filter((j) => j.type === 'commerce.store_cod_cancel')).toMatchObject([{ payload: { orderId: order.id }, max_attempts: 8 }]);
      h.safeFetch.mockResolvedValueOnce(ok('', 503));
      await expect(cancelInStore(order.id)).rejects.toThrow('store_unreachable');
      expect(await cancelInStore(order.id)).toBe('saved');
      // The plugin keeps the status of an order changed after this time: the question, not the decision to cancel.
      const [{ asked }] = await q("SELECT created_at AS asked FROM outbound_intents WHERE idempotency_key=$1", [`${A}:order:${order.id}:cod_confirm`]);
      const [url, init] = h.safeFetch.mock.calls[1];
      expect(url).toBe(`${stores[A].url}/?rest_route=/bodhinox/v1/cod-answer`);
      expect(JSON.parse(init.body)).toMatchObject({ answer: 'unanswered', set_status: 'cancelled', answered_at: Math.floor(asked.getTime() / 1000) });
      expect(init.headers['X-Bodhinox-Signature']).toBe(signCodAnswer(init.body, stores[A].secret));
      expect(await cancelEvents(order.id)).toEqual([['store_cancel_saved', null]]);
      expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: ['cod_cancelled'] });
      expect(await cancelInStore(order.id)).toBeNull();
      expect(h.safeFetch).toHaveBeenCalledTimes(2);
    });

    it('says when the store kept its status, and when its plugin is too old', async () => {
      const kept = await requested();
      h.safeFetch.mockResolvedValueOnce(ok({ ok: true, result: 'saved', status_kept: true }));
      expect(await cancelInStore(kept.id)).toBe('status_kept');
      expect(await cancelEvents(kept.id)).toEqual([['store_cancel_saved', 'status_kept']]);
      expect((await orderRow(kept.id)).tags).toEqual(['cod_unconfirmed']);

      const old = await requested();
      h.safeFetch.mockResolvedValueOnce(ok({ code: 'bodhinox_invalid' }, 400));
      expect(await cancelInStore(old.id)).toBe('plugin_outdated');
      expect(await cancelEvents(old.id)).toEqual([['store_cancel_failed', 'plugin_outdated']]);
    });

    it('counts an answer as always when the store did not cancel', async () => {
      const answerJobs = async (id: string) => (await q("SELECT 1 FROM jobs WHERE type='commerce.store_cod_answer' AND payload->>'orderId'=$1", [id])).length;
      const old = await requested(), kept = await requested();
      h.safeFetch.mockResolvedValueOnce(ok({ code: 'bodhinox_invalid' }, 400)).mockResolvedValueOnce(ok({ ok: true, result: 'saved', status_kept: true }));
      expect([await cancelInStore(old.id), await cancelInStore(kept.id)]).toEqual(['plugin_outdated', 'status_kept']);
      expect(await tap(old, 'yes')).toEqual({ handled: true, outcome: 'confirmed' });
      expect(await orderRow(old.id)).toEqual({ status: 'confirmed', cod_confirmation: 'confirmed', tags: ['cod_confirmed'] });
      expect(await tap(kept, 'no')).toEqual({ handled: true, outcome: 'declined' });
      expect(await orderRow(kept.id)).toEqual({ status: 'confirmed', cod_confirmation: 'declined', tags: ['cod_cancelled'] });
      expect([await answerJobs(old.id), await answerJobs(kept.id)]).toEqual([1, 1]);

      // Unclear to us, but the store did cancel and its webhook moved our copy: the Yes is late, not lost.
      const unclear = await requested();
      h.safeFetch.mockResolvedValueOnce(ok('', 503));
      expect(await cancelInStore(unclear.id, { attempts: 8, maxAttempts: 8 })).toBe('store_unreachable');
      await q("UPDATE orders SET status='cancelled' WHERE id=$1", [unclear.id]);
      expect(await tap(unclear, 'yes')).toEqual({ handled: true, outcome: 'late' });
      expect(await kinds(unclear.id)).toContain('cod_late_answer');

      const done = await requested();
      expect(await cancelInStore(done.id)).toBe('saved');
      expect(await tap(done, 'yes')).toEqual({ handled: true, outcome: 'late' });
    });

    it('withdraws a queued cancel when an admin turned it off, staff confirmed the order, or it moved on', async () => {
      const cases: ((id: string) => Promise<unknown>)[] = [
        () => settings({ auto: false }), () => settings({ enabled: false, auto: true }),
        (id) => q("UPDATE orders SET tags='{cod_confirmed}' WHERE id=$1", [id]), (id) => q('UPDATE orders SET paid_at=now() WHERE id=$1', [id]),
        (id) => q("UPDATE orders SET status='dispatched' WHERE id=$1", [id]),
      ];
      for (const change of cases) {
        await settings({ auto: true });
        const order = await requested();
        await change(order.id);
        expect(await cancelInStore(order.id)).toBe('cancel_withdrawn');
        expect(await cancelEvents(order.id)).toEqual([['store_cancel_failed', 'cancel_withdrawn']]);
      }
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('leaves an order alone that the shop released from on hold in WooCommerce since the question', async () => {
      await q('UPDATE woocommerce_stores SET cod_confirm_on_hold=true WHERE id=$1', [stores[A].id]);
      const onHold = async () => {
        const order = await storeOrder('woocommerce', stores[A].id);
        await q("UPDATE orders SET status='awaiting_payment', external_status='on-hold' WHERE id=$1", [order.id]);
        return order;
      };
      // What the store's webhook writes (upsertExternalOrder), without a signed-in member.
      const release = (id: string) => q("UPDATE orders SET status='confirmed', external_status='processing' WHERE id=$1", [id]);
      try {
        const early = await onHold(), between = await onHold(), reminded = await onHold(), decided = await onHold();
        for (const { id } of [early, between, reminded, decided]) expect(await ask(id)).toEqual({ status: 'sent', reason: null });
        for (const { id } of [reminded, decided]) expect(await remind(id)).toBe('sent');
        expect(await final(decided.id)).toBe('cancel_requested');
        for (const { id } of [early, reminded, decided]) await release(id);
        h.interactive.mockClear();
        h.beforeDispatch = () => release(between.id);
        expect([await remind(between.id), await remind(early.id), await final(reminded.id)]).toEqual(['answered', 'staff_confirmed', 'staff_confirmed']);
        expect(h.interactive).not.toHaveBeenCalled();
        for (const { id } of [early, between, reminded]) {
          expect(await orderRow(id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: [] });
          expect((await jobs(id)).some((j) => j.type === 'commerce.store_cod_cancel')).toBe(false);
        }
        expect(await cancelInStore(decided.id)).toBe('cancel_withdrawn');
        expect(h.safeFetch).not.toHaveBeenCalled();

        // Released before the question: the shop asks about it, so it is followed up as always.
        const before = await onHold();
        await release(before.id);
        await ask(before.id);
        expect([await remind(before.id), await final(before.id)]).toEqual(['sent', 'cancel_requested']);
      } finally {
        await q('UPDATE woocommerce_stores SET cod_confirm_on_hold=false WHERE id=$1', [stores[A].id]);
      }
    });

    it('sends nothing when the customer said yes first, or while a switch is off', async () => {
      const order = await requested();
      vi.stubEnv('WOOCOMMERCE_COD_CONFIRM_ENABLED', '');
      expect(await cancelInStore(order.id)).toBeNull();
      vi.stubEnv('WOOCOMMERCE_COD_CONFIRM_ENABLED', 'true');
      vi.stubEnv('COD_FOLLOWUP_ENABLED', '');
      expect(await cancelInStore(order.id)).toBeNull();
      vi.stubEnv('COD_FOLLOWUP_ENABLED', 'true');
      expect(await tap(order, 'yes')).toEqual({ handled: true, outcome: 'late' });
      expect(await cancelInStore(order.id)).toBe('customer_confirmed');
      expect(await cancelEvents(order.id)).toEqual([['store_cancel_failed', 'customer_confirmed']]);
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('only tags the order while WooCommerce questions are switched off', async () => {
      const order = await storeOrder('woocommerce', stores[A].id);
      await ask(order.id);
      await remind(order.id);
      vi.stubEnv('WOOCOMMERCE_COD_CONFIRM_ENABLED', '');
      expect(await final(order.id)).toBe('tag_only_source');
      expect((await jobs(order.id)).some((j) => j.type === 'commerce.store_cod_cancel')).toBe(false);
    });

    it("never writes to another workspace's store", async () => {
      const order = await requested();
      await q('UPDATE orders SET external_store_id=$2::text, external_id=$2::text || $3 WHERE id=$1', [order.id, stores[B].id, `:${8000 + n++}`]);
      expect(await cancelInStore(order.id)).toBe('store_disconnected');
      expect(h.safeFetch).not.toHaveBeenCalled();
    });
  });

  it("keeps the staff's tags and gives way when they fill the order", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const full = await reminded({ tags: ten });
    expect(await final(full.id)).toBe('auto_cancel_off');
    expect((await orderRow(full.id)).tags).toEqual(ten);
    expect(await kinds(full.id)).toEqual(['cod_unconfirmed']);

    const { id } = await codOrder({ tags: ['vip', 'cod_unconfirmed', 'gift'] });
    await worker((tx) => setCodTagTx(tx, A, id, 'cod_confirmed'));
    expect((await orderRow(id)).tags).toEqual(['vip', 'gift', 'cod_confirmed']);
  });

  it('keeps workspaces and roles apart', async () => {
    await settings({ auto: true });
    await settings({ auto: true, account: B });
    const order = await reminded();
    expect(await final(order.id, later(), B)).toBe('order_missing');
    expect(await orderRow(order.id)).toEqual({ status: 'confirmed', cod_confirmation: 'pending', tags: [] });

    const input = { enabled: true, reminder_gap_minutes: 60, final_gap_minutes: 90, auto_cancel: false };
    await expect(saveCodFollowup(asAgent, input)).rejects.toThrow();
    expect(await saveCodFollowup(asAdmin, input)).toMatchObject({ ...input, shop_asks: true, has_template: true, woo_available: true });
    expect(await getCodFollowup(asAgent)).toMatchObject(input);
    expect(await getCodFollowup(asB)).toMatchObject({ enabled: true, reminder_gap_minutes: 120, auto_cancel: true, shop_asks: false, has_template: false });
    expect((await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.cod_followup_settings_updated'", [A]))[0].metadata).toEqual(input);
    const changed = await withTenant(asB, (tx) => tx.$executeRaw`UPDATE cod_followup_settings SET enabled=false WHERE account_id=${A}::uuid`);
    expect(changed).toBe(0);
    await expect(worker((tx) => tx.$executeRaw`UPDATE cod_followup_settings SET enabled=false WHERE account_id=${A}::uuid`)).rejects.toThrow();
    await q('DELETE FROM cod_followup_settings WHERE account_id=$1', [A]);
    await expect(worker((tx) => tx.$executeRaw`INSERT INTO cod_followup_settings(account_id) VALUES(${A}::uuid)`)).rejects.toThrow();
  });

  it('systemCancelUnconfirmedCodTx cancels only an open, unpaid order of our own shop', async () => {
    const cancel = (id: string) => worker((tx) => systemCancelUnconfirmedCodTx(tx, A, id));
    const { id: paid } = await codOrder({ paid_at: new Date() });
    const { id: dispatched } = await codOrder({ status: 'dispatched' });
    const { id: shipping } = await codOrder();
    await courier(shipping, 'creating');
    for (const id of [paid, dispatched, shipping]) {
      const before = await orderRow(id);
      expect(await cancel(id)).toBe('conflict');
      expect(await orderRow(id)).toEqual(before);
    }
    await expect(cancel((await storeOrder('woocommerce', stores[A].id)).id)).rejects.toMatchObject({ code: 'external_readonly' });
    const { id: open } = await codOrder();
    expect(await cancel(open)).toBe('applied');
    expect((await orderRow(open)).status).toBe('cancelled');
  });
});
