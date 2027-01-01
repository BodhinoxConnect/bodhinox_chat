import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Shop automation results (v1.4-k) on PostgreSQL: what is counted per ledger, the attribution rules R1 to R7, one credit per order,
// the period's edges, money, the match to chat messages, tenancy, and the two routes (role, switch, audit).
const h = vi.hoisted(() => ({ session: { accountId: '', userId: '', role: 'viewer' } as { accountId: string; userId: string; role: string } }));
vi.mock('@/lib/auth/session', () => ({
  requireSession: async () => ({ ...h.session, sessionId: 's', user: { id: h.session.userId, email: 'x@example.invalid', user_metadata: {} } }),
}));

vi.mock('./automation-results', async (original) => {
  const real = await original<typeof import('./automation-results')>();
  return { ...real, automationResults: vi.fn(real.automationResults) };
});

import { GET as reportRoute } from '@/app/api/analytics/shop-automations/route';
import { GET as exportRoute } from '@/app/api/analytics/shop-automations/export/route';
import { parseRange } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { AUTOMATION_ORDER, automationResults, type AutomationResults } from './automation-results';
import { BROWSE_NUDGE_KIND } from './browse-reminder';
import { PRODUCT_PICK_KIND } from './product-pick-message';
import { WINBACK_NUDGE_KIND } from './winback';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const DAY = 86_400_000, MINUTE = 60_000;
const owner = randomUUID();
const accounts: string[] = [];
let db: pg.Client;
let phone = 0;
/** Day 0 of the period at 12:00 UTC; the period is days 0 to 9. */
const T0 = Math.floor(Date.now() / DAY) * DAY - 40 * DAY + DAY / 2;
const at = (days: number, minutes = 0) => new Date(T0 + days * DAY + minutes * MINUTE);
const day = (days: number) => at(days).toISOString().slice(0, 10);
const RANGE = { preset: 'custom', from: day(0), to: day(9) };
const QUERY = new URLSearchParams(RANGE).toString();

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const insert = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id`, values))[0].id;
interface Buyer { account: string; id: string; chat: string }

async function shop(): Promise<string> {
  const id = randomUUID();
  accounts.push(id);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Results',$2)", [id, owner]);
  await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [id]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owner]);
  return id;
}
async function buyer(account: string): Promise<Buyer> {
  const id = await insert("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha Secret',$3)", [account, owner, `+9198${String(++phone).padStart(8, '0')}`]);
  const chat = await insert('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3)', [account, owner, id]);
  return { account, id, chat };
}
const session = (b: Buyer, created: Date, over: { remindedAt?: Date; skip?: string } = {}) => insert(
  `INSERT INTO storefront_sessions(account_id,token_hash,contact_id,purpose,expires_at,created_at,reminded_at,reminder_skip) VALUES($1,$2,$3,'shop',$4,$4,$5,$6)`,
  [b.account, randomUUID().replaceAll('-', '').repeat(2), b.id, created, over.remindedAt ?? null, over.skip ?? null]);
async function cart(b: Buyer, when: Date, { step = 1, status = 'sent', sessionId = '' } = {}) {
  const id = sessionId || await session(b, new Date(when.getTime() - 60 * MINUTE), status === 'sent' && step === 1 ? { remindedAt: when } : {});
  await q('INSERT INTO storefront_session_reminders(account_id,session_id,step,status,created_at,updated_at,settled_at) VALUES($1,$2,$3,$4,$5,$5,$5)', [b.account, id, step, status, when]);
  return id;
}
const nudge = (b: Buyer, kind: string, when: Date, status = 'sent') => q(
  'INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at,updated_at,settled_at) VALUES($1,$2,$3,$4,$5,$6,$6,$6)',
  [b.account, b.id, kind, randomUUID(), status, when]);
interface OrderOver { source?: string; status?: string; total?: number; refunded?: number; currency?: string; cod?: string }
const order = (b: Buyer, when: Date, { source = 'storefront', status = 'paid', total = 10_000, refunded = 0, currency = 'INR', cod }: OrderOver = {}) => insert(
  `INSERT INTO orders(account_id,source,external_id,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,
     amount_paid_minor,amount_refunded_minor,refund_state,payment_method,cod_confirmation,created_at)
   VALUES($1,$2,$3,$4,$5,$6::bigint,0,0,true,$6::bigint,$7,$8,$6::bigint,$9::bigint,$10,$11,$12,$8)`,
  [b.account, source, randomUUID(), b.id, currency, total, status, when, refunded, refunded ? (refunded >= total ? 'full' : 'partial') : 'none', cod ? 'cod' : 'online', cod ?? null]);
const notice = (b: Buyer, orderId: string, kind: string, when: Date, status = 'sent', resolved: Date | null = null) => q(
  'INSERT INTO order_messages(account_id,order_id,kind,status,created_at,updated_at,resolved_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
  [b.account, orderId, kind, status, when, resolved ?? when, resolved]);
const event = (b: Buyer, source: string, name: string, when: Date, status = 'sent', reason: string | null = null) => insert(
  'INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,status,reason,scheduled_for,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)',
  [b.account, source, name, randomUUID(), b.id, status, reason, when]);
const followup = (b: Buyer, eventId: string, step: number, when: Date, status = 'sent', reason: string | null = null) => q(
  'INSERT INTO commerce_event_followups(account_id,event_id,step,status,reason,scheduled_for,created_at,updated_at,settled_at) VALUES($1,$2,$3,$4,$5,$6,$6,$6,$7)',
  [b.account, eventId, step, status, reason, when, status === 'scheduled' ? null : when]);
interface MessageOver { name?: string; status?: string; sender?: string; ai?: boolean; type?: string; category?: string | null; billable?: boolean | null }
const message = (b: Buyer, when: Date, { name, status = 'delivered', sender = 'bot', ai = false, type = 'template', category = 'marketing', billable = true }: MessageOver = {}) => insert(
  `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,status,ai_generated,pricing_category,pricing_type,pricing_billable,created_at,template_name)
   VALUES($1,$2,$3,$4,'secret words',$5,$6,$7,$8,$9,$10,$11)`,
  [b.account, b.chat, sender, type, status, ai, category, billable === null ? null : billable ? 'regular' : 'free_customer_service', billable, when, name ?? null]);
const rate = (account: string, category: string, country: string, volume: number, cost: number) => q(
  `INSERT INTO whatsapp_message_costs(account_id,waba_id,day,category,pricing_type,country,volume,cost,currency)
   VALUES($1,'1',(now() AT TIME ZONE 'UTC')::date - 1,$2,'regular',$3,$4,$5,'INR')`, [account, category, country, volume, cost]);

const read = (account: string, inside = account, range = RANGE): Promise<AutomationResults> => withTenant({ accountId: inside, userId: owner, role: 'owner' },
  (tx) => automationResults(tx, account, parseRange(range, 'UTC')));
const row = (r: AutomationResults, key: string) => r.rows.find((x) => x.key === key);
const orders = (r: AutomationResults) => Object.fromEntries(r.rows.map((x) => [x.key, x.orders]));
const INR = (minor: number, n = 1) => [{ currency: 'INR', minor, orders: n }];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('shop automation results on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Results','test-only-hash')", [owner, `${owner}@example.invalid`]);
  });
  beforeEach(() => { vi.stubEnv('SHOP_AUTOMATION_RESULTS_ENABLED', 'true'); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await db.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [accounts]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('counts every ledger once, in the fixed order, without skipped and blocked messages', async () => {
    const a = await shop(), b = await buyer(a);
    const first = await cart(b, at(1));
    await cart(b, at(2), { step: 2, sessionId: first });
    await cart(b, at(3), { step: 3, sessionId: first, status: 'outcome_unknown' });
    await cart(b, at(1), { status: 'skipped' });
    await cart(b, at(1), { status: 'failed' });
    // The single reminder of a shop without the series.
    await session(b, at(1), { remindedAt: at(1, 60) });
    await session(b, at(1), { skip: 'provider_rejected' });
    await session(b, at(1), { skip: 'outcome_unknown' });
    await session(b, at(1), { skip: 'contact_opted_out' });
    expect([BROWSE_NUDGE_KIND, WINBACK_NUDGE_KIND, PRODUCT_PICK_KIND]).toEqual(['browse_reminder', 'winback', 'product_pick']);
    for (const kind of [BROWSE_NUDGE_KIND, WINBACK_NUDGE_KIND, PRODUCT_PICK_KIND]) for (const status of ['sent', 'failed', 'outcome_unknown', 'skipped', 'pending']) await nudge(b, kind, at(4), status);
    for (const kind of ['repeat_purchase', 'review_request', 'cod_confirm']) for (const status of ['sent', 'failed', 'outcome_unknown', 'skipped', 'blocked'])
      await notice(b, await order(b, at(0), { status: 'confirmed' }), kind, at(4), status);
    // Not an automation of this report.
    await notice(b, await order(b, at(0), { status: 'confirmed' }), 'dispatched', at(4));
    for (const source of ['shopify', 'woocommerce']) {
      for (const name of ['order_created', 'order_paid', 'order_fulfilled', 'order_cancelled']) await event(b, source, name, at(5));
      const checkout = await event(b, source, 'checkout_abandoned', at(5));
      await followup(b, checkout, 2, at(6));
      await followup(b, checkout, 3, at(7), 'failed', 'provider_rejected');
    }
    await event(b, 'shopify', 'order_paid', at(5), 'failed', 'template_refused');
    await event(b, 'shopify', 'order_paid', at(5), 'scheduled', 'outcome_unknown');
    await event(b, 'shopify', 'order_paid', at(5), 'scheduled');
    await event(b, 'shopify', 'order_paid', at(5), 'skipped', 'no_phone');
    // A waiting reminder is not counted; an unclear one is, also after a stop replaced its reason.
    const waiting = await event(b, 'woocommerce', 'checkout_abandoned', at(5), 'skipped', 'disabled');
    await followup(b, waiting, 2, at(6), 'scheduled');
    await followup(b, waiting, 3, at(6), 'scheduled', 'order_placed');

    const r = await read(a);
    const counts = Object.fromEntries(r.rows.map((x) => [x.key, [x.sent, x.failed, x.unclear]]));
    expect(counts).toMatchObject({
      'cart_reminder:1': [2, 2, 1], 'cart_reminder:2': [1, 0, 0], 'cart_reminder:3': [0, 0, 1], browse_reminder: [1, 1, 1], winback: [1, 1, 1], product_pick: [1, 1, 1],
      repeat_purchase: [1, 1, 1], review_request: [1, 1, 1], cod_confirm: [1, 1, 1],
      'store:shopify:checkout_abandoned:1': [1, 0, 0], 'store:shopify:checkout_abandoned:2': [1, 0, 0], 'store:shopify:checkout_abandoned:3': [0, 1, 0],
      'store:woocommerce:checkout_abandoned:3': [0, 1, 1], 'store:shopify:order_paid': [1, 1, 1], 'store:woocommerce:order_cancelled': [1, 0, 0],
    });
    expect(r.rows.map((x) => x.key)).toEqual(AUTOMATION_ORDER);
    expect(r.totals.sent).toBe(r.rows.reduce((n, x) => n + x.sent, 0));
  });

  it('counts an unclear order message an admin marked as sent, at the time it was sent', async () => {
    const a = await shop(), b = await buyer(a);
    await notice(b, await order(b, at(-5), { status: 'confirmed' }), 'review_request', at(1), 'outcome_unknown', at(20));
    await order(b, at(2));
    expect(row(await read(a), 'review_request')).toMatchObject({ sent: 1, unclear: 0, orders: 1 });
  });

  it.each(['cart step', 'browse reminder', 'store reminder 2'])('dates an unclear %s an admin confirmed later by its claim, not by the review', async (ledger) => {
    const a = await shop(), b = await buyer(a);
    if (ledger === 'cart step') {
      await q("INSERT INTO storefront_session_reminders(account_id,session_id,step,status,created_at,updated_at,settled_at) VALUES($1,$2,2,'sent',$3,$4,$4)",
        [a, await session(b, at(0)), at(1), at(5)]);
    } else if (ledger === 'browse reminder') {
      await nudge(b, 'browse_reminder', at(1));
      await q('UPDATE contact_nudges SET settled_at=$2 WHERE account_id=$1', [a, at(5)]);
    } else {
      await followup(b, await event(b, 'shopify', 'checkout_abandoned', at(-20), 'skipped', 'disabled'), 2, at(1));
      await q('UPDATE commerce_event_followups SET settled_at=$2 WHERE account_id=$1', [a, at(5)]);
    }
    const source = ledger === 'store reminder 2' ? 'shopify' : 'storefront';
    await order(b, at(2), { source });
    await order(b, at(10), { source }); // within 7 days of the review, not of the message
    const early = { preset: 'custom', from: day(0), to: day(3) }, late = { preset: 'custom', from: day(4), to: day(9) };
    expect((await read(a, a, early)).totals).toMatchObject({ sent: 1, unclear: 0, orders: 1 });
    expect((await read(a, a, late)).rows).toEqual([]);
  });

  describe('"It was sent" in Needs review', () => {
    const confirm = async (account: string, key: string, when: Date) => {
      const id = await insert("INSERT INTO outbound_intents(account_id,idempotency_key,status,created_at,updated_at) VALUES($1,$2,'unknown',$3,$3)", [account, `${account}:${key}`, when]);
      await resolveNeedsReview({ accountId: account, userId: owner, role: 'owner' }, id, 'was_sent');
      return q<Parameters<typeof handleJob>[0]>('SELECT * FROM jobs WHERE tenant_id=$1 AND dedupe_key=$2', [account, `needs-review:${id}`]);
    };
    const ledgers = [
      ['winback', async (b: Buyer) => {
        const about = await order(b, at(-60));
        await q("INSERT INTO contact_nudges(account_id,contact_id,kind,subject_key,status,created_at,updated_at,settled_at) VALUES($1,$2,'winback',$3,'outcome_unknown',$4,$4,$4)",
          [b.account, b.id, about, at(1)]);
        return `order:${about}:winback`;
      }],
      ['cart_reminder:1', async (b: Buyer) => `session:${await session(b, at(0), { skip: 'outcome_unknown' })}:abandoned_cart`],
    ] as const;

    it.each(ledgers)('settles an unclear %s at the time it went out, and it wins its order', async (key, unclear) => {
      const a = await shop(), b = await buyer(a);
      const intentKey = await unclear(b);
      await order(b, at(2));
      expect(row(await read(a), key)).toMatchObject({ sent: 0, unclear: 1, orders: 0 });
      const [job] = await confirm(a, intentKey, at(1));
      // Twice: the second run changes nothing. Neither the settings nor the win-back switch are on here.
      await handleJob(job);
      await handleJob(job);
      expect(row(await read(a), key)).toMatchObject({ sent: 1, unclear: 0, orders: 1 });
      expect((await read(a, a, { preset: 'custom', from: day(1), to: day(1) })).totals).toMatchObject({ sent: 1, orders: 1 });
      expect(await q('SELECT 1 FROM messages WHERE account_id=$1', [a])).toEqual([]);
    });

    it.each(ledgers)('queues nothing for a %s with the switch off, as before', async (_key, unclear) => {
      vi.stubEnv('SHOP_AUTOMATION_RESULTS_ENABLED', '');
      const a = await shop(), b = await buyer(a);
      expect(await confirm(a, await unclear(b), at(1))).toEqual([]);
    });
  });

  it('counts a message Meta later failed as failed, and it wins no order', async () => {
    const a = await shop(), b = await buyer(a);
    await cart(b, at(1));
    await message(b, at(1, -1), { status: 'failed', category: null, billable: null });
    await order(b, at(2));
    expect(row(await read(a), 'cart_reminder:1')).toMatchObject({ sent: 0, failed: 1, orders: 0, recoveryRate: null, unpriced: 0 });
  });

  it('R1: the last message in the 7 days before the order takes it', async () => {
    const a = await shop();
    const [two, late, early] = [await buyer(a), await buyer(a), await buyer(a)];
    await cart(two, at(0));
    await nudge(two, 'browse_reminder', at(2));
    await order(two, at(3));
    await nudge(late, 'winback', at(0));
    await order(late, at(7, 1));
    await order(early, at(1));
    await nudge(early, 'winback', at(1, 5));
    const r = await read(a);
    expect(orders(r)).toEqual({ 'cart_reminder:1': 0, browse_reminder: 1, winback: 0 });
    expect(row(r, 'browse_reminder')).toMatchObject({ revenue: INR(10_000), recoveryRate: 1 });
    expect(row(r, 'cart_reminder:1')).toMatchObject({ revenue: [], recoveryRate: 0 });
  });

  it('R3: cart reminders claim own orders, a store reminder that kind of store, win-back any', async () => {
    const a = await shop();
    const [shopify, woo, wooOther, any] = [await buyer(a), await buyer(a), await buyer(a), await buyer(a)];
    await cart(shopify, at(1));
    await order(shopify, at(2), { source: 'shopify' });
    await event(woo, 'woocommerce', 'checkout_abandoned', at(1));
    await order(woo, at(2), { source: 'woocommerce' });
    await event(wooOther, 'woocommerce', 'checkout_abandoned', at(1));
    await order(wooOther, at(2), { source: 'shopify' });
    await order(wooOther, at(2), { source: 'storefront' });
    await nudge(any, 'winback', at(1));
    await order(any, at(2), { source: 'shopify' });
    await order(any, at(2), { source: 'whatsapp' });
    const r = await read(a);
    expect(orders(r)).toEqual({ 'cart_reminder:1': 0, 'store:woocommerce:checkout_abandoned:1': 1, winback: 2 });
    expect(row(r, 'winback')?.recoveryRate).toBe(1); // one message, two orders
    expect(row(r, 'store:woocommerce:checkout_abandoned:1')?.recoveryRate).toBe(0.5);
  });

  it('R4: a confirmed cash on delivery order goes to its question, unless a reminder brought it in', async () => {
    const a = await shop();
    const people = [await buyer(a), await buyer(a), await buyer(a), await buyer(a)];
    for (const [i, cod] of ['confirmed', 'declined', 'pending', 'confirmed'].entries()) {
      if (i === 3) await cart(people[i], at(0));
      await notice(people[i], await order(people[i], at(1), { cod, status: 'dispatched' }), 'cod_confirm', at(1, 10));
    }
    const r = await read(a);
    expect(orders(r)).toEqual({ 'cart_reminder:1': 1, cod_confirm: 1 });
    expect(row(r, 'cod_confirm')?.recoveryRate).toBe(0.25);
    expect(r.totals).toMatchObject({ orders: 2, revenue: INR(20_000, 2) });
  });

  it('a reorder reminder never claims the order it is about', async () => {
    const a = await shop(), b = await buyer(a);
    await notice(b, await order(b, at(1)), 'repeat_purchase', at(0));
    expect(row(await read(a), 'repeat_purchase')?.orders).toBe(0);
  });

  it('R5: an order update takes nothing from the reminder', async () => {
    const a = await shop(), b = await buyer(a);
    await event(b, 'shopify', 'checkout_abandoned', at(1));
    await event(b, 'shopify', 'order_fulfilled', at(2));
    await order(b, at(3), { source: 'shopify' });
    const r = await read(a);
    expect(row(r, 'store:shopify:order_fulfilled')).toMatchObject({ sent: 1, orders: null, revenue: null, recoveryRate: null });
    expect(row(r, 'store:shopify:checkout_abandoned:1')?.orders).toBe(1);
  });

  it('R6: an order with several claiming messages is credited once', async () => {
    const a = await shop(), b = await buyer(a);
    const id = await cart(b, at(1));
    await cart(b, at(2), { step: 2, sessionId: id });
    await nudge(b, 'winback', at(2)); // the same moment: the higher ref wins
    await order(b, at(3));
    const r = await read(a);
    expect(orders(r)).toEqual({ 'cart_reminder:1': 0, 'cart_reminder:2': 1, winback: 0 });
    expect(r.totals).toMatchObject({ orders: 1, revenue: INR(10_000) });
  });

  it('follows orders past the period, and a message outside it takes its order away', async () => {
    const a = await shop();
    const [after, taken, before] = [await buyer(a), await buyer(a), await buyer(a)];
    await cart(after, at(9));
    await order(after, at(14));
    await cart(taken, at(9));
    await nudge(taken, 'browse_reminder', at(11));
    await order(taken, at(12));
    await nudge(before, 'winback', at(-1));
    await order(before, at(1));
    const r = await read(a);
    expect(orders(r)).toEqual({ 'cart_reminder:1': 1 });
    expect(r.totals).toMatchObject({ sent: 2, orders: 1 });
  });

  it('takes refunds off, leaves out unpaid and cancelled orders, and keeps currencies apart', async () => {
    const a = await shop(), b = await buyer(a);
    await nudge(b, 'winback', at(0));
    await order(b, at(1), { total: 5_000, refunded: 2_000 });
    await order(b, at(1), { total: 7_000, refunded: 7_000 });
    await order(b, at(1), { total: 999, currency: 'USD' });
    for (const over of [{ status: 'awaiting_payment' }, { status: 'cancelled' }, { status: 'cancelled', source: 'shopify' }]) await order(b, at(1), over);
    expect(row(await read(a), 'winback')).toMatchObject({
      orders: 3, revenue: [{ currency: 'INR', minor: 3_000, orders: 2 }, { currency: 'USD', minor: 999, orders: 1 }] });
  });

  it('prices each chat message once, and never an AI reply, an agent message or a customer message', async () => {
    const a = await shop();
    await rate(a, 'marketing', 'IN', 100, 80);
    const [twice, others, free] = [await buyer(a), await buyer(a), await buyer(a)];
    // Two sends in the same minutes and one chat message.
    await cart(twice, at(1));
    await nudge(twice, 'browse_reminder', at(1, 1));
    await message(twice, at(1, -1));
    await nudge(others, 'winback', at(1));
    await message(others, at(1, -1), { ai: true, type: 'text' });
    await message(others, at(1, -1), { sender: 'agent' });
    await message(others, at(1, -1), { sender: 'customer', type: 'text' });
    await notice(free, await order(free, at(0), { status: 'confirmed' }), 'cod_confirm', at(1));
    await message(free, at(1, -1), { type: 'interactive', category: 'utility', billable: false });
    const r = await read(a);
    expect(row(r, 'cart_reminder:1')).toMatchObject({ sent: 1, spend: [{ currency: 'INR', total: 0.8 }], unpriced: 0 });
    expect(row(r, 'browse_reminder')).toMatchObject({ sent: 1, spend: null, unpriced: 1 });
    expect(row(r, 'winback')).toMatchObject({ sent: 1, spend: null, unpriced: 1 });
    expect(row(r, 'cod_confirm')).toMatchObject({ sent: 1, spend: [], unpriced: 0 });
    expect(r.totals).toMatchObject({ spend: [{ currency: 'INR', total: 0.8 }], unpriced: 2 });
  });

  it('gives two sends close together a chat message each, in the order they were planned', async () => {
    const a = await shop(), b = await buyer(a);
    await rate(a, 'utility', 'IN', 100, 10);
    const second = (n: number) => new Date(at(1).getTime() + n * 1000);
    await event(b, 'shopify', 'order_created', second(0));
    await event(b, 'shopify', 'order_paid', second(0.3));
    await message(b, second(1), { category: 'utility' });
    await message(b, second(2), { status: 'failed', category: null, billable: null });
    const r = await read(a);
    expect(row(r, 'store:shopify:order_created')).toMatchObject({ sent: 1, failed: 0, unpriced: 0, spend: [{ currency: 'INR', total: 0.1 }] });
    expect(row(r, 'store:shopify:order_paid')).toMatchObject({ sent: 0, failed: 1, unpriced: 0 });
    expect(r.totals).toMatchObject({ sent: 1, failed: 1, unpriced: 0 });
  });

  it("gives a store event the message of its own template, whatever the order they went out in", async () => {
    const a = await shop(), b = await buyer(a);
    for (const name of ['order_created', 'order_paid', 'checkout_abandoned'])
      await q("INSERT INTO commerce_event_rules(account_id,source,event,template_name,followups) VALUES($1,'shopify',$2,$3,$4)",
        [a, name, `t_${name}`, name === 'checkout_abandoned' ? JSON.stringify([{ template_name: 't_second' }]) : null]);
    await event(b, 'shopify', 'order_created', at(1));
    await event(b, 'shopify', 'order_paid', at(1));
    await message(b, at(1, 1), { name: 't_order_paid', status: 'failed' });
    await message(b, at(1, 2), { name: 't_order_created' });
    const checkout = await event(b, 'shopify', 'checkout_abandoned', at(-20), 'skipped', 'disabled');
    await followup(b, checkout, 2, at(3));
    await message(b, at(3, -5), { name: 't_second', status: 'failed' });
    await message(b, at(3, -1), { name: 'another' });
    const r = await read(a);
    expect(Object.fromEntries(r.rows.map((x) => [x.key, [x.sent, x.failed]]))).toEqual({
      'store:shopify:checkout_abandoned:2': [0, 1], 'store:shopify:order_created': [1, 0], 'store:shopify:order_paid': [0, 1] });
  });

  it('matches a store event only to a template message', async () => {
    const a = await shop(), b = await buyer(a);
    await rate(a, 'marketing', 'IN', 100, 80);
    await event(b, 'shopify', 'checkout_abandoned', at(1));
    await message(b, at(1, 1), { type: 'text' });
    expect(row(await read(a), 'store:shopify:checkout_abandoned:1')).toMatchObject({ sent: 1, unpriced: 1 });
    await message(b, at(1, 2), { category: 'marketing_lite' });
    expect(row(await read(a), 'store:shopify:checkout_abandoned:1')).toMatchObject({ sent: 1, unpriced: 0, spend: [{ currency: 'INR', total: 0.8 }] });
  });

  it("shows a workspace only its own rows, also when asked for another's id", async () => {
    const [a, b] = [await shop(), await shop()];
    const [mine, theirs] = [await buyer(a), await buyer(b)];
    await cart(mine, at(1));
    await order(mine, at(2));
    await nudge(theirs, 'winback', at(1));
    await order(theirs, at(2), { total: 77_777 });
    expect(orders(await read(a))).toEqual({ 'cart_reminder:1': 1 });
    expect(await read(b)).toMatchObject({ rows: [{ key: 'winback', orders: 1 }], totals: { revenue: INR(77_777) } });
    expect((await read(a, b)).rows).toEqual([]);
  });

  describe('routes', () => {
    const get = (route: (r: Request) => Promise<Response>, query = QUERY) => route(new Request(`https://app.example.test/api/analytics/shop-automations?${query}`));
    const audits = (account: string) => q<{ user_id: string; metadata: unknown }>("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.automation_results_exported'", [account]);
    let a = '';
    beforeAll(async () => {
      a = await shop();
      const b = await buyer(a);
      await cart(b, at(1));
      await order(b, at(2));
    });
    const as = (role: string) => { h.session = { accountId: a, userId: owner, role }; };

    it('refuses viewers and agents, with the switch on or off', async () => {
      for (const on of ['true', '']) for (const role of ['viewer', 'agent']) {
        vi.stubEnv('SHOP_AUTOMATION_RESULTS_ENABLED', on);
        as(role);
        for (const route of [reportRoute, exportRoute]) expect((await get(route)).status).toBe(403);
      }
      expect(await audits(a)).toEqual([]);
    });

    it('gives an admin the report, caps the range at 366 days and refuses a bad one', async () => {
      as('admin');
      const res = await get(reportRoute);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toMatchObject({ available: true, range: { startDay: day(0), endDay: day(9) }, results: { rows: [{ key: 'cart_reminder:1', orders: 1 }] } });
      for (const route of [reportRoute, exportRoute]) expect((await get(route, 'preset=nope')).status).toBe(400);
      // A longer range keeps its end and starts 366 days before it, as in every report.
      expect((await (await get(reportRoute, 'preset=custom&from=2020-01-01&to=2026-06-01')).json()).range).toMatchObject({ endDay: '2026-06-01', days: 366 });
      expect(await audits(a)).toEqual([]);
    });

    it('does nothing with the switch off', async () => {
      vi.stubEnv('SHOP_AUTOMATION_RESULTS_ENABLED', 'TRUE');
      as('admin');
      vi.mocked(automationResults).mockClear();
      const body = await (await get(reportRoute)).json();
      expect(body.available).toBe(false);
      expect(body).not.toHaveProperty('results');
      expect((await get(exportRoute)).status).toBe(404);
      expect(automationResults).not.toHaveBeenCalled();
      expect(await audits(a)).toEqual([]);
    });

    it('exports the CSV with one audit row and no customer data', async () => {
      as('admin');
      const res = await get(exportRoute);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
      expect(res.headers.get('content-disposition')).toBe(`attachment; filename="shop-automations-${day(0)}-to-${day(9)}.csv"`);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      const csv = await res.text();
      expect(csv.replaceAll('"', '')).toContain('cart_reminder:1,INR,1,0,0,1,100.00,100,');
      expect(await audits(a)).toEqual([{ user_id: owner, metadata: { start_day: day(0), end_day: day(9), rows: 1 } }]);
      const json = await (await get(reportRoute)).text();
      for (const text of [csv, json]) expect(text).not.toMatch(/Asha|secret|9198/i);
    });
  });
});
