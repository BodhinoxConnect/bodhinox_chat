import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.4-a on PostgreSQL: the abandoned cart series. Each step goes once, in order, and only while the cart still qualifies; an
// unclear send is never repeated; a step's code is made once and works once; switch off = the one reminder exactly as before.
// Meta is never called: the engine senders are fakes.
const sends = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), interactive: vi.fn(), auditUser: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({
  engineSendText: sends.text, engineSendTemplate: sends.template, engineSendInteractive: sends.interactive,
}));
vi.mock('@/lib/api/v1/contacts', async (original) => ({
  ...(await original<typeof import('@/lib/api/v1/contacts')>()), resolveAuditUserId: sends.auditUser,
}));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { abandonedCartIntentKey, handleAbandonedCartJob } from './cart-followup-jobs';
import type { CartSeriesStep } from './cart-series-config';
import { placeOrder } from './checkout';
import { createCoupon, listCoupons, parseCouponCreate, parseCouponUpdate, updateCoupon } from './coupons';
import { getCartSeries, getMarketingSettings, saveCartSeries, saveMarketingSettings } from './marketing-settings';
import { saveNoticeTemplate } from './notice-templates';
import { applyCouponTx, issueSessionTx, loadSession, quoteSessionTx, setAddressTx, setPaymentMethodTx, updateCartTx } from './storefront';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const HOUR = 3_600_000;
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID(), agent = randomUUID();
const as = (role: 'admin' | 'agent' | 'viewer', userId: string, accountId = account): TenantContext & { userId: string } => ({ accountId, userId, role });
const asAdmin = as('admin', admin), asAgent = as('agent', agent);
const product = randomUUID(), variant = randomUUID(), number = randomUUID();
const ADDRESS = { name: 'Test buyer', phone: '+919876543210', line1: '1 MG Road', city: 'Bengaluru', state: 'Karnataka', state_code: '29',
  postal_code: '560001', country: 'IN' };
const step = (name: string, patch: Partial<CartSeriesStep> = {}): CartSeriesStep => ({ delay_minutes: 1440, template_name: name, language: 'en', coupon: null, ...patch });
const CODE = { percent_bps: 1000, hours: 48 };
const THREE = [step('cart_one', { delay_minutes: null }), step('cart_two'), step('cart_three', { delay_minutes: 2880 })];
let db: pg.Client;
let phone = 0;

const run = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>) => run(account, fn);

/** A new buyer with a filled cart; they last wrote two days ago unless `open`. */
async function buyer({ open = false } = {}) {
  const contactId = randomUUID(), sessionId = randomUUID();
  await db.query('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)',
    [contactId, account, owner, 'Asha', `+14156${String(++phone).padStart(6, '0')}`]);
  const { rows } = await db.query('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [account, owner, contactId, number]);
  await db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at)
    VALUES($1,$2,'customer','text','hi', now() - $3::interval)`, [account, rows[0].id, open ? '1 minute' : '2 days']);
  await worker((tx) => issueSessionTx(tx, account, {
    sessionId, contactId, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null }));
  await worker((tx) => updateCartTx(tx, account, sessionId, { expectedVersion: 1, lines: [{ variantId: variant, qty: 1 }] }));
  return { contactId, sessionId };
}
/** Order the session's cart, with a code when given. */
async function order(sessionId: string, code?: string) {
  let version = 2;
  if (code) await worker((tx) => applyCouponTx(tx, account, sessionId, { expectedVersion: version++, code }));
  await worker((tx) => setAddressTx(tx, account, sessionId, { expectedVersion: version++, address: ADDRESS }));
  await worker((tx) => setPaymentMethodTx(tx, account, sessionId, { expectedVersion: version++, paymentMethod: 'cod' }));
  const quote = await worker(async (tx) => (await quoteSessionTx(tx, account, (await loadSession(tx, account, sessionId))!)).result);
  if (!quote.ok) throw new Error(`quote refused: ${quote.code}`);
  return placeOrder(account, sessionId, { expectedVersion: version, expectedTotalMinor: quote.quote.totalMinor, clientRequestId: randomUUID() });
}

const save = (steps: CartSeriesStep[] | null) => saveCartSeries(asAdmin, steps);
const job = (sessionId: string, n = 1, at = new Date()) => handleAbandonedCartJob(account, n === 1 ? { sessionId } : { sessionId, step: n }, at);
const rows = async (sessionId: string) => (await db.query(
  'SELECT step, status, reason FROM storefront_session_reminders WHERE session_id=$1 ORDER BY step', [sessionId])).rows as { step: number; status: string; reason: string | null }[];
/** The queued later steps. */
const jobs = async (sessionId: string) => (await db.query(
  "SELECT dedupe_key, payload, run_at FROM jobs WHERE type='commerce.abandoned_cart' AND dedupe_key LIKE $1 ORDER BY dedupe_key", [`abandon:${sessionId}:%`])).rows;
const session = async (sessionId: string) => (await db.query(
  'SELECT reminded_at, reminder_skip, expires_at, created_at FROM storefront_sessions WHERE id=$1', [sessionId])).rows[0];
const coupons = async () => (await db.query('SELECT * FROM coupons WHERE account_id=$1 AND auto_source IS NOT NULL ORDER BY created_at', [account])).rows;
const codeOf = async (sessionId: string, n: number) => (await db.query(
  'SELECT coupon_code FROM storefront_session_reminders WHERE session_id=$1 AND step=$2', [sessionId, n])).rows[0]?.coupon_code as string | null;
const intentId = async (sessionId: string, n: number) => (await db.query(
  'SELECT id FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${abandonedCartIntentKey(sessionId, n)}`])).rows[0].id as string;
const later = (hours: number) => new Date(Date.now() + hours * HOUR);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('abandoned cart series on PostgreSQL (v1.4-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Cart series', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[owner, admin, agent]]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Cart series',$3),($2,'Cart series other',$3)", [account, other, owner]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$2,'owner')",
      [account, owner, admin, agent, other]);
    await db.query(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, account, owner, `pn-${account}`]);
    await db.query(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes,
        cod_enabled,cod_fee_minor,abandoned_cart_delay_minutes) VALUES($1,'INR',true,1800,true,15,true,0,60)`, [account]);
    await db.query("INSERT INTO shipping_rates(account_id,name,country,fee_minor) VALUES($1,'India','IN',5000)", [account]);
    await db.query("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Tulsi drops','published',now())", [product, account]);
    await db.query("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TUL-60',50000)", [variant, account, product]);
    await db.query('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)', [account, variant]);
    const link = 'Hi {{1}}, your cart: {{2}}', code = `${link} Code {{3}}, {{4}} hours`;
    for (const [ac, name, category, body] of [[account, 'cart_offer', 'Marketing', link], [account, 'cart_one', 'Marketing', link],
      [account, 'cart_two', 'Marketing', link], [account, 'cart_three', 'Marketing', link], [account, 'cart_code', 'Marketing', code],
      [account, 'cart_utility', 'Utility', code], [other, 'cart_theirs', 'Marketing', code]])
      await db.query(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
        VALUES($1,$2,$3,'en',$4,'APPROVED',$5)`, [ac, owner, name, category, body]);
  });

  beforeEach(async () => {
    vi.stubEnv('CART_REMINDER_SERIES_ENABLED', 'true');
    sends.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    sends.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    sends.auditUser.mockReset().mockResolvedValue(owner);
    await save(THREE);
  });
  afterEach(() => vi.unstubAllEnvs());

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, admin, agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('sends three steps in order, each once, and queues the next only after the one before was sent', async () => {
    const { sessionId, contactId } = await buyer();
    // A step that runs before the one ahead of it was sent does nothing.
    expect(await job(sessionId, 2)).toBeNull();
    expect(await job(sessionId)).toBe('sent');
    expect(await rows(sessionId)).toEqual([{ step: 1, status: 'sent', reason: null }]);
    expect((await session(sessionId)).reminded_at).not.toBeNull();
    let queued = await jobs(sessionId);
    expect(queued).toEqual([expect.objectContaining({ dedupe_key: `abandon:${sessionId}:2`, payload: { sessionId, step: 2 } })]);
    expect((queued[0].run_at.getTime() - Date.now()) / HOUR).toBeCloseTo(24, 1);
    expect(await job(sessionId)).toBeNull();

    expect(await job(sessionId, 2, later(24))).toBe('sent');
    queued = await jobs(sessionId);
    expect(queued.map((j) => j.dedupe_key)).toEqual([`abandon:${sessionId}:2`, `abandon:${sessionId}:3`]);
    expect(await job(sessionId, 2, later(24))).toBeNull();

    expect(await job(sessionId, 3, later(72))).toBe('sent');
    expect(await job(sessionId, 3, later(72))).toBeNull();
    expect(await jobs(sessionId)).toHaveLength(2);
    expect((await rows(sessionId)).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
    expect(sends.template.mock.calls.map(([args]) => [args.templateName, args.contactId])).toEqual(
      [['cart_one', contactId], ['cart_two', contactId], ['cart_three', contactId]]);
    const intents = (await db.query('SELECT idempotency_key, status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2',
      [account, `%${sessionId}%`])).rows;
    expect(intents).toHaveLength(3);
    for (const n of [1, 2, 3]) expect(intents).toContainEqual({ idempotency_key: `${account}:${abandonedCartIntentKey(sessionId, n)}`, status: 'accepted' });
  });

  it('settles a step whose send was accepted before a crash without sending it again, even if the customer ordered since', async () => {
    const { sessionId } = await buyer();
    expect(await job(sessionId)).toBe('sent');
    await db.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted','{}')`,
      [account, `${account}:${abandonedCartIntentKey(sessionId, 2)}`]);
    await order(sessionId);
    expect(await job(sessionId, 2, later(20))).toBe('sent');
    // The order then ends the series at the next step.
    expect(await job(sessionId, 3, later(40))).toBe('order_placed');
    expect(sends.template).toHaveBeenCalledTimes(1);
  });

  it('stops when the customer ordered (in this cart or in the chat), emptied the cart, or the link was closed', async () => {
    const placed = await buyer(), elsewhere = await buyer(), emptied = await buyer(), revoked = await buyer();
    for (const b of [placed, elsewhere, emptied, revoked]) expect(await job(b.sessionId)).toBe('sent');
    await order(placed.sessionId);
    // Ordered in the chat instead: the cart itself never got an order.
    await db.query(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status) VALUES($1,'whatsapp',$2,'INR',100,'new')`,
      [account, elsewhere.contactId]);
    await worker((tx) => updateCartTx(tx, account, emptied.sessionId, { expectedVersion: 2, lines: [] }));
    await db.query('UPDATE storefront_sessions SET revoked_at=now() WHERE id=$1', [revoked.sessionId]);
    sends.template.mockClear();
    for (const [b, reason] of [[placed, 'order_placed'], [elsewhere, 'order_placed'], [emptied, 'cart_empty'], [revoked, 'session_closed']] as const) {
      expect(await job(b.sessionId, 2, later(24))).toBe(reason);
      expect((await rows(b.sessionId))[1]).toEqual({ step: 2, status: 'skipped', reason });
      expect((await jobs(b.sessionId)).map((j) => j.dedupe_key)).toEqual([`abandon:${b.sessionId}:2`]);
      // A settled step stays settled.
      expect(await job(b.sessionId, 2, later(24))).toBeNull();
    }
    expect(sends.template).not.toHaveBeenCalled();
  });

  it('stops on an opt-out, a block and an agent\'s takeover between steps', async () => {
    for (const [sql, reason] of [['UPDATE contacts SET opted_out_at=now() WHERE id=$1', 'opted_out'],
      ['UPDATE contacts SET blocked_at=now() WHERE id=$1', 'contact_blocked'], ['UPDATE conversations SET bot_paused=true WHERE contact_id=$1', 'bot_paused']]) {
      const b = await buyer();
      expect(await job(b.sessionId)).toBe('sent');
      await db.query(sql, [b.contactId]);
      sends.template.mockClear();
      expect(await job(b.sessionId, 2, later(24))).toBe(reason);
      expect(sends.template).not.toHaveBeenCalled();
      expect((await rows(b.sessionId))[1]).toEqual({ step: 2, status: 'skipped', reason });
      expect(await jobs(b.sessionId)).toHaveLength(1);
    }
    // The first step records its refusal on the session too, as the one reminder does.
    const b = await buyer();
    await db.query('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [b.contactId]);
    expect(await job(b.sessionId)).toBe('opted_out');
    expect(await session(b.sessionId)).toMatchObject({ reminded_at: null, reminder_skip: 'opted_out' });
    expect(await jobs(b.sessionId)).toHaveLength(0);
  });

  it('never repeats an unclear step 2, and ends the series there', async () => {
    const { sessionId } = await buyer();
    await job(sessionId);
    sends.template.mockReset().mockRejectedValue(new Error('socket hang up'));
    expect(await job(sessionId, 2, later(24))).toBe('outcome_unknown');
    expect((await rows(sessionId))[1]).toEqual({ step: 2, status: 'outcome_unknown', reason: 'uncertain' });
    expect(await job(sessionId, 2, later(24))).toBeNull();
    expect(await job(sessionId, 3, later(72))).toBeNull();
    // Even with the intent gone, nothing sends it again.
    await db.query('DELETE FROM outbound_intents WHERE id=$1', [await intentId(sessionId, 2)]);
    expect(await job(sessionId, 2, later(24))).toBeNull();
    expect(sends.template).toHaveBeenCalledTimes(1);
    expect(await jobs(sessionId)).toHaveLength(1);
    expect((await getCartSeries(asAgent)).stats).toContainEqual({ step: 2, status: 'outcome_unknown', count: 1 });
  });

  it('a step our own checks stopped is not sent and ends the series; after "Send again" the earlier unclear send still counts', async () => {
    for (const [reason, error] of [['bot_paused', new BotRepliesPausedError()], ['workspace_suspended', new WorkspaceSuspendedError('admin')]] as const) {
      const { sessionId } = await buyer();
      sends.template.mockReset().mockRejectedValueOnce(error);
      expect(await job(sessionId)).toBe(reason);
      expect(await rows(sessionId)).toEqual([{ step: 1, status: 'skipped', reason }]);
      expect([await job(sessionId), await jobs(sessionId), sends.template.mock.calls.length]).toEqual([null, [], 1]);
    }
    const { sessionId } = await buyer();
    sends.template.mockReset().mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new BotRepliesPausedError());
    expect(await job(sessionId)).toBe('outcome_unknown');
    await resolveNeedsReview(asAdmin, await intentId(sessionId, 1), 'send_again');
    expect(await job(sessionId)).toBe('outcome_unknown');
    expect(await rows(sessionId)).toEqual([{ step: 1, status: 'outcome_unknown', reason: 'uncertain' }]);
    expect([await job(sessionId), sends.template.mock.calls.length]).toEqual([null, 2]);
  });

  it('after "Send again" a step stopped while planned, or refused by Meta, stays unclear: the first one may have arrived', async () => {
    for (const refused of [false, true]) {
      const { sessionId, contactId } = await buyer();
      sends.template.mockReset().mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131000 }));
      expect(await job(sessionId)).toBe('outcome_unknown');
      await resolveNeedsReview(asAdmin, await intentId(sessionId, 1), 'send_again');
      if (!refused) await db.query('UPDATE conversations SET bot_paused=true WHERE contact_id=$1', [contactId]);
      expect(await job(sessionId)).toBe('outcome_unknown');
      expect(await rows(sessionId)).toEqual([{ step: 1, status: 'outcome_unknown', reason: 'uncertain' }]);
      expect([await jobs(sessionId), sends.template.mock.calls.length]).toEqual([[], refused ? 2 : 1]);
    }
  });

  it('a worker that died while sending leaves the step unclear, never sent again', async () => {
    const { sessionId } = await buyer();
    await job(sessionId);
    await db.query('INSERT INTO storefront_session_reminders(account_id,session_id,step) VALUES($1,$2,2)', [account, sessionId]);
    await db.query(`INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'dispatching')`,
      [account, `${account}:${abandonedCartIntentKey(sessionId, 2)}`]);
    expect(await job(sessionId, 2, later(24))).toBe('outcome_unknown');
    expect(sends.template).toHaveBeenCalledTimes(1);
  });

  it('runs an unclear step once more only after an admin chose Send again, with every check repeated', async () => {
    const again = await buyer(), ordered = await buyer(), wasSent = await buyer();
    sends.template.mockReset().mockRejectedValue(new Error('socket hang up'));
    for (const b of [again, ordered, wasSent]) expect(await job(b.sessionId)).toBe('outcome_unknown');
    for (const b of [again, ordered]) await resolveNeedsReview(asAdmin, await intentId(b.sessionId, 1), 'send_again');
    await resolveNeedsReview(asAdmin, await intentId(wasSent.sessionId, 1), 'was_sent');
    await order(ordered.sessionId);
    sends.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    // Not sent again; the earlier one may have arrived, so the step stays unclear.
    expect(await job(ordered.sessionId)).toBe('outcome_unknown');
    // "It was sent" queued the job once: it records the step as sent, queues the next one, and sends nothing.
    const confirmed = (await db.query("SELECT payload FROM jobs WHERE type='commerce.abandoned_cart' AND dedupe_key LIKE 'needs-review:%' AND payload->>'sessionId'=$1",
      [wasSent.sessionId])).rows;
    expect(confirmed).toEqual([{ payload: { sessionId: wasSent.sessionId, step: 1 } }]);
    expect(await job(wasSent.sessionId)).toBe('sent');
    expect(await job(wasSent.sessionId)).toBeNull();
    expect(await rows(wasSent.sessionId)).toEqual([{ step: 1, status: 'sent', reason: null }]);
    expect(await session(wasSent.sessionId)).toMatchObject({ reminded_at: expect.any(Date), reminder_skip: null });
    expect((await jobs(wasSent.sessionId)).map((j) => j.dedupe_key)).toEqual([`abandon:${wasSent.sessionId}:2`]);
    expect(sends.template).not.toHaveBeenCalled();
    expect(await job(again.sessionId)).toBe('sent');
    expect(await job(again.sessionId)).toBeNull();
    expect(sends.template).toHaveBeenCalledTimes(1);
    expect((await jobs(again.sessionId)).map((j) => j.dedupe_key)).toEqual([`abandon:${again.sessionId}:2`]);
  });

  it('a series stopped while step 2 is unclear sends nothing more, whichever way the admin answers', async () => {
    // Nothing needs remembering here: every step checks the session, the store and the orders again when it runs.
    const stops: [string, (b: { sessionId: string }) => Promise<unknown>][] = [
      ['order_placed', (b) => order(b.sessionId)],
      ['cart_empty', (b) => db.query("UPDATE storefront_sessions SET cart='[]' WHERE id=$1", [b.sessionId])],
      ['session_closed', (b) => db.query('UPDATE storefront_sessions SET revoked_at=now() WHERE id=$1', [b.sessionId])],
    ];
    for (const [reason, stop] of stops) {
      const sent = await buyer(), again = await buyer();
      for (const b of [sent, again]) {
        await job(b.sessionId);
        sends.template.mockRejectedValueOnce(new Error('socket hang up'));
        expect(await job(b.sessionId, 2)).toBe('outcome_unknown');
        await stop(b);
      }
      await resolveNeedsReview(asAdmin, await intentId(sent.sessionId, 2), 'was_sent');
      await resolveNeedsReview(asAdmin, await intentId(again.sessionId, 2), 'send_again');
      sends.template.mockClear();
      expect(await job(sent.sessionId, 2)).toBe('sent');
      expect(await job(sent.sessionId, 3)).toBe(reason);
      expect(await job(again.sessionId, 2)).toBe('outcome_unknown');
      expect(sends.template).not.toHaveBeenCalled();
    }
  });

  it('"It was sent" on the one reminder (no series) queues nothing', async () => {
    await saveNoticeTemplate(asAdmin, { kind: 'abandoned_cart', template: { name: 'cart_offer', language: 'en' } });
    vi.stubEnv('CART_REMINDER_SERIES_ENABLED', '');
    const { sessionId } = await buyer();
    sends.template.mockReset().mockRejectedValue(new Error('socket hang up'));
    expect(await job(sessionId)).toBe('outcome_unknown');
    const id = await intentId(sessionId, 1);
    await resolveNeedsReview(asAdmin, id, 'was_sent');
    expect((await db.query('SELECT 1 FROM jobs WHERE dedupe_key=$1', [`needs-review:${id}`])).rows).toEqual([]);
  });

  it('ends the series when Meta refuses a step', async () => {
    const { sessionId } = await buyer();
    await job(sessionId);
    sends.template.mockReset().mockRejectedValue(new MetaApiError('Marketing limit', { httpStatus: 400, code: 131049 }));
    expect(await job(sessionId, 2, later(24))).toBe('provider_rejected');
    expect((await rows(sessionId))[1]).toEqual({ step: 2, status: 'failed', reason: 'provider_rejected' });
    expect(await job(sessionId, 2, later(24))).toBeNull();
    expect(sends.template).toHaveBeenCalledTimes(1);
    expect(await jobs(sessionId)).toHaveLength(1);
  });

  it('two runs of one step at the same moment send it once', async () => {
    const { sessionId } = await buyer();
    await Promise.all([job(sessionId), job(sessionId)]);
    expect(sends.template).toHaveBeenCalledTimes(1);
    expect(await rows(sessionId)).toEqual([{ step: 1, status: 'sent', reason: null }]);
    expect(await jobs(sessionId)).toHaveLength(1);
  });

  it('makes one code per step, reuses it on a retry and sends it in {{3}}; none when the template would not show it', async () => {
    await save([step('cart_code', { delay_minutes: null, coupon: CODE }), step('cart_two')]);
    const before = (await coupons()).length;
    const { sessionId } = await buyer();
    sends.auditUser.mockRejectedValueOnce(new Error('connection reset')); // before the send: the job simply runs again
    await expect(job(sessionId)).rejects.toThrow('connection reset');
    expect(await rows(sessionId)).toEqual([{ step: 1, status: 'pending', reason: null }]);
    const code = await codeOf(sessionId, 1);
    expect(await job(sessionId)).toBe('sent');
    const made = (await coupons()).slice(before);
    expect(made).toEqual([expect.objectContaining({ code, kind: 'percent', value: '1000', auto_source: 'cart_reminder', max_redemptions: 1,
      per_contact_limit: 1, active: true })]);
    expect((made[0].ends_at.getTime() - Date.now()) / HOUR).toBeCloseTo(48, 1);
    // Moments later the reused code has 47 full hours left.
    expect(sends.template.mock.calls[0][0].params).toEqual(['Asha', expect.stringContaining('/shop/'), code, '47']);

    const body = (text: string) => db.query("UPDATE message_templates SET body_text=$2 WHERE account_id=$1 AND name='cart_code'", [account, text]);
    await body('Hi {{1}}, {{2}}');
    const plain = await buyer();
    expect(await job(plain.sessionId)).toBe('sent');
    expect(await codeOf(plain.sessionId, 1)).toBeNull();
    await body('Hi {{1}}, your cart: {{2}} Code {{3}}, {{4}} hours');
    // A refused step makes no code either.
    const blocked = await buyer();
    await db.query('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contactId]);
    expect(await job(blocked.sessionId)).toBe('contact_blocked');
    expect(await coupons()).toHaveLength(before + 1);
  });

  it('sends nothing when a template was edited to show a code the step does not have', async () => {
    const body = (text: string) => db.query("UPDATE message_templates SET body_text=$2 WHERE account_id=$1 AND name='cart_one'", [account, text]);
    const closed = await buyer(), open = await buyer({ open: true });
    await body('Hi {{1}}, your cart: {{2}} Code {{3}}, {{4}} hours');
    try {
      expect(await job(closed.sessionId)).toBe('template_refused');
      expect(await rows(closed.sessionId)).toEqual([{ step: 1, status: 'skipped', reason: 'template_refused' }]);
      expect(sends.template).not.toHaveBeenCalled();
      expect(await jobs(closed.sessionId)).toEqual([]);
      // Inside the window the text goes, without a code.
      expect(await job(open.sessionId)).toBe('sent');
    } finally {
      await body('Hi {{1}}, your cart: {{2}}');
    }
  });

  it('writes the link and the code as text inside the 24-hour window', async () => {
    await save([step('cart_code', { delay_minutes: null, coupon: { percent_bps: 1250, hours: 24 } })]);
    const { sessionId } = await buyer({ open: true });
    expect(await job(sessionId)).toBe('sent');
    const { text } = sends.text.mock.calls[0][0];
    expect(text).toContain('/shop/');
    expect(text).toContain(`Use code ${await codeOf(sessionId, 1)} for 12.5% off. Valid for 24 hours.`);
    expect(sends.template).not.toHaveBeenCalled();
  });

  it('a reused code states its own percent and its full hours; one that ends within the hour is replaced', async () => {
    const start = new Date();
    for (const [hoursLater, expected] of [[1.4, '10% off. Valid for 46 hours.'], [47.6, '20% off. Valid for 48 hours.']] as const) {
      await save([step('cart_code', { delay_minutes: null, coupon: CODE })]);
      const { sessionId } = await buyer({ open: true });
      await db.query("UPDATE storefront_sessions SET expires_at=now() + interval '5 days' WHERE id=$1", [sessionId]);
      sends.auditUser.mockRejectedValueOnce(new Error('connection reset'));
      await expect(job(sessionId, 1, start)).rejects.toThrow('connection reset');
      const code = await codeOf(sessionId, 1);
      await save([step('cart_code', { delay_minutes: null, coupon: { percent_bps: 2000, hours: 48 } })]);
      const at = new Date(start.getTime() + hoursLater * HOUR);
      await db.query("UPDATE messages SET created_at=$2 WHERE conversation_id IN (SELECT id FROM conversations WHERE contact_id=(SELECT contact_id FROM storefront_sessions WHERE id=$1))",
        [sessionId, at]);
      sends.text.mockClear();
      expect(await job(sessionId, 1, at)).toBe('sent');
      const used = await codeOf(sessionId, 1);
      expect(used === code).toBe(hoursLater < 47);
      expect(sends.text.mock.calls[0][0].text).toContain(`Use code ${used} for ${expected}`);
    }
  });

  it('the code discounts one order, is refused for a second, and stops working when it ends', async () => {
    await save([step('cart_code', { delay_minutes: null, coupon: CODE })]);
    const { sessionId } = await buyer();
    await job(sessionId);
    const code = (await codeOf(sessionId, 1))!;
    const placed = await order(sessionId, code);
    expect((await db.query('SELECT coupon_code, discount_minor::int AS discount FROM orders WHERE id=$1', [placed.orderId])).rows)
      .toEqual([{ coupon_code: code, discount: 5000 }]);
    const someone = await buyer();
    await expect(order(someone.sessionId, code)).rejects.toMatchObject({ code: 'coupon_exhausted' });

    const late = await buyer();
    await job(late.sessionId);
    const lateCode = await codeOf(late.sessionId, 1);
    await worker((tx) => applyCouponTx(tx, account, late.sessionId, { expectedVersion: 2, code: lateCode }));
    const quoteAt = (now: Date) => worker(async (tx) => (await quoteSessionTx(tx, account, (await loadSession(tx, account, late.sessionId))!, { now })).result);
    expect(JSON.stringify(await quoteAt(later(47)))).not.toContain('coupon_expired');
    expect(JSON.stringify(await quoteAt(later(49)))).toContain('coupon_expired');
  });

  it('keeps the cart link open for the next step, at most 168 hours from the cart\'s start', async () => {
    const { sessionId } = await buyer();
    await job(sessionId);
    const [queued] = await jobs(sessionId);
    const before = await session(sessionId);
    expect(before.expires_at.getTime()).toBeGreaterThanOrEqual(queued.run_at.getTime() + 23.9 * HOUR);
    await db.query("UPDATE storefront_sessions SET created_at=now() - interval '110 hours' WHERE id=$1", [sessionId]);
    expect(await job(sessionId, 2)).toBe('sent');
    const capped = await session(sessionId);
    expect(capped.expires_at.getTime()).toBe(capped.created_at.getTime() + 168 * HOUR);
    // A step due after that finds the link closed, so nothing goes.
    expect(await job(sessionId, 3, later(60))).toBe('session_closed');
  });

  it('switch off, or no steps saved: one reminder exactly as before', async () => {
    await saveNoticeTemplate(asAdmin, { kind: 'abandoned_cart', template: { name: 'cart_offer', language: 'en' } });
    await save([step('cart_code', { delay_minutes: null, coupon: CODE }), step('cart_two')]);
    const queuedBefore = (await buyer()).sessionId;
    expect(await job(queuedBefore)).toBe('sent');
    const made = (await coupons()).length;
    const check = async () => {
      const { sessionId } = await buyer();
      const { expires_at } = await session(sessionId);
      sends.template.mockClear();
      expect(await job(sessionId)).toBe('sent');
      expect(sends.template.mock.calls.map(([args]) => args.templateName)).toEqual(['cart_offer']);
      expect(await session(sessionId)).toMatchObject({ reminded_at: expect.any(Date), reminder_skip: null, expires_at });
      expect(await rows(sessionId)).toEqual([]);
      expect(await jobs(sessionId)).toEqual([]);
      expect(await coupons()).toHaveLength(made);
      return sessionId;
    };
    vi.stubEnv('CART_REMINDER_SERIES_ENABLED', '');
    const legacy = await check();
    sends.template.mockClear();
    // A step queued before the switch went off ends without sending; one waiting for its retry is settled.
    expect(await job(queuedBefore, 2, later(24))).toBeNull();
    expect(await rows(queuedBefore)).toEqual([{ step: 1, status: 'sent', reason: null }]);
    await db.query('INSERT INTO storefront_session_reminders(account_id,session_id,step) VALUES($1,$2,2)', [account, queuedBefore]);
    expect(await job(queuedBefore, 2, later(24))).toBeNull();
    expect((await rows(queuedBefore))[1]).toEqual({ step: 2, status: 'skipped', reason: 'disabled' });
    expect(await getCartSeries(asAgent)).toEqual({ enabled: false, first_delay_minutes: null, steps: null, stats: null });

    // Turned on later, a cart that already had its one reminder gets nothing more.
    vi.stubEnv('CART_REMINDER_SERIES_ENABLED', 'true');
    expect(await job(legacy)).toBeNull();
    expect(await job(legacy, 2, later(24))).toBeNull();
    expect(sends.template).not.toHaveBeenCalled();

    await save(null);
    await check();
  });

  it('keeps the rows inside the workspace and out of the app\'s hands, and lets the worker add only single-use codes that end', async () => {
    const { sessionId } = await buyer();
    await job(sessionId);
    const count = (tx: TenantTransaction) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM storefront_session_reminders WHERE session_id=${sessionId}::uuid`;
    expect(await run(other, count)).toEqual([{ n: 0 }]);
    expect(await withTenant(as('admin', owner, other), count)).toEqual([{ n: 0 }]);
    expect(await withTenant(as('viewer', agent), count)).toEqual([{ n: 0 }]);
    expect(await withTenant(asAgent, count)).toEqual([{ n: 1 }]);
    const insert = (accountId: string) => (tx: TenantTransaction) =>
      tx.$executeRaw`INSERT INTO storefront_session_reminders(account_id,session_id,step) VALUES(${accountId}::uuid,${sessionId}::uuid,3)`;
    await expect(run(other, insert(account))).rejects.toThrow(/row-level security/);
    await expect(run(other, insert(other))).rejects.toThrow(/foreign key/i);
    await expect(withTenant(asAdmin, insert(account))).rejects.toThrow(/permission denied/);
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`UPDATE storefront_session_reminders SET status='pending' WHERE session_id=${sessionId}::uuid`))
      .rejects.toThrow(/permission denied/);
    // Another workspace's job on this session does nothing.
    sends.template.mockClear();
    expect(await handleAbandonedCartJob(other, { sessionId })).toBeNull();
    expect(await handleAbandonedCartJob(other, { sessionId, step: 2 })).toBeNull();
    expect(sends.template).not.toHaveBeenCalled();

    const good = { ac: account, source: 'cart_reminder' as string | null, max: 1 as number | null, per: 1 as number | null, ends: later(24) as Date | null, kind: 'percent' };
    const add = (patch: Partial<typeof good> = {}) => {
      const c = { ...good, ...patch };
      return worker((tx) => tx.$executeRaw`INSERT INTO coupons(account_id,code,kind,value,max_redemptions,per_contact_limit,ends_at,auto_source)
        VALUES(${c.ac}::uuid,${`T-${randomUUID().slice(0, 8).toUpperCase()}`},${c.kind},1000,${c.max}::int,${c.per}::int,${c.ends}::timestamptz,${c.source})`);
    };
    for (const bad of [{ source: null }, { max: null }, { max: 2 }, { per: null }, { ends: null }, { kind: 'fixed' }, { ac: other }])
      await expect(add(bad), JSON.stringify(bad)).rejects.toThrow(/row-level security/);
    expect(await add()).toBe(1);
    await expect(worker((tx) => tx.$executeRaw`UPDATE coupons SET active=false`)).rejects.toThrow(/permission denied/);
    await expect(worker((tx) => tx.$executeRaw`DELETE FROM coupons`)).rejects.toThrow(/permission denied/);
  });

  it('keeps made codes out of the coupon list and its edits', async () => {
    const mine = await createCoupon(asAdmin, parseCouponCreate({ code: 'WELCOME10', kind: 'percent', value: 1000, active: true }));
    const [auto] = await coupons();
    expect((await listCoupons(asAdmin)).map((c) => c.code)).toEqual(['WELCOME10']);
    await expect(updateCoupon(asAdmin, auto.id, parseCouponUpdate({ active: false }))).rejects.toMatchObject({ code: 'not_found' });
    expect((await coupons())[0].active).toBe(true);
    expect(await updateCoupon(asAdmin, mine.id, parseCouponUpdate({ active: false }))).toMatchObject({ code: 'WELCOME10', active: false });
  });

  it('saves only an admin\'s steps with this workspace\'s marketing templates, beside the other marketing settings', async () => {
    await expect(saveCartSeries(asAgent, THREE)).rejects.toThrow();
    const refusal = (reason: string, i = 0) => ({ code: 'invalid', detail: { field: `steps.${i}.template_name`, reason } });
    await expect(save([step('cart_theirs', { delay_minutes: null })])).rejects.toMatchObject(refusal('template'));
    await expect(save([step('cart_utility', { delay_minutes: null })])).rejects.toMatchObject(refusal('template'));
    await expect(save([THREE[0], step('cart_two', { coupon: CODE })])).rejects.toMatchObject(refusal('template_needs_code', 1));
    await expect(save([THREE[0], step('cart_code')])).rejects.toMatchObject(refusal('template_has_code', 1));
    expect((await getCartSeries(asAgent)).steps).toEqual(THREE);

    const settings = { order_emails_enabled: true, sender_name: 'Shop', sender_address: '1 MG Road', reply_to: 'shop@example.invalid',
      referral_enabled: true, referral_reward_minor: 500, referral_hold_days: 7 };
    await saveMarketingSettings(asAdmin, settings);
    expect((await getCartSeries(asAgent)).steps).toEqual(THREE);
    const steps = [step('cart_code', { delay_minutes: null, coupon: CODE }), THREE[1]];
    expect(await save(steps)).toMatchObject({ enabled: true, first_delay_minutes: 60, steps });
    expect(await getMarketingSettings(asAgent)).toMatchObject(settings);
    const audit = (await db.query(`SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.cart_series_updated'
      ORDER BY created_at DESC LIMIT 1`, [account])).rows;
    expect(audit).toEqual([{ metadata: { steps: 2, coupons: 1 } }]);
    // The table itself refuses a fourth step or anything but a list.
    for (const bad of ['[1,2,3,4]', '[]', '{}', '5'])
      await expect(db.query('UPDATE shop_marketing_settings SET abandoned_cart_steps=$2 WHERE account_id=$1', [account, bad])).rejects.toThrow(/cart_steps_check/);
  });
});
