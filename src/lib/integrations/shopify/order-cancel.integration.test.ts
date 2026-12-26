import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// "Possible duplicate" and cancelling a Shopify order by a person (B02 329 b, c) on PostgreSQL. Orders come in through the real webhook
// path; Shopify is a fake that counts its cancels.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

import { ensureWalkInContact } from '@/lib/commerce/counter-sale';
import { getOrder, listOrders } from '@/lib/commerce/orders';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { requestShopifyCancel, runShopifyCancelCheck } from './order-cancel';
import { loadShopifyToken, saveShopifyStore } from './store';
import { processShopifyWebhook } from './webhooks';

const A = randomUUID(), B = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), adminB = randomUUID();
const asA = { accountId: A, userId: adminA, role: 'admin' as const }, asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asB = { accountId: B, userId: adminB, role: 'admin' as const };
const seed = String(Date.now()).slice(-8);
const shopA = `can-a-${seed}.myshopify.com`, shopB = `can-b-${seed}.myshopify.com`;
const NOW = Date.now() - 3_600_000, HOUR = 3_600_000;
let owner: pg.Client;
let lastId = Number(`${seed}000`), hook = 0;

const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows;
const deliver = (topic: string, body: Record<string, unknown>, shop: string) => processShopifyWebhook({ topic, shop, webhookId: `can-${seed}-${++hook}`, body });
/** A saved cash on delivery order; returns our id and Shopify's. */
async function order(phone: string, at: number, over: Record<string, unknown> = {}, shop = shopA, topic = 'orders/create') {
  const id = ++lastId, when = new Date(at).toISOString();
  expect(await deliver(topic, { id, name: `#${id}`, currency: 'INR', total_price: '500.00', subtotal_price: '500.00', financial_status: 'pending',
    payment_gateway_names: ['Cash on Delivery (COD)'], phone, line_items: [{ title: 'Neem soap', sku: 'SOAP-1', quantity: 2, price: '250.00' }],
    created_at: when, processed_at: when, updated_at: when, ...over }, shop)).toBe('recorded');
  const [row] = await q('SELECT id::text AS id FROM orders WHERE external_id=$1 AND external_store_id=$2', [String(id), shop]);
  return { id: row.id as string, ext: String(id) };
}
let person = 0;
const newPhone = () => `+9198${seed.slice(-6)}${String(++person).padStart(2, '0')}`;
/** Two equal orders of a new customer, the second one marked. */
const pair = async () => { const phone = newPhone(); return { first: await order(phone, NOW - 2 * HOUR), second: await order(phone, NOW) }; };
const markOf = async (id: string, ctx: typeof asA | typeof asAgent | typeof asB = asA) => (await getOrder(ctx, id)).possible_duplicate?.id ?? null;

type State = Record<string, unknown>;
const COD = { manualPaymentGateway: true }, ONLINE = { manualPaymentGateway: false };
const OPEN: State = { cancelledAt: null, displayFinancialStatus: 'PENDING', displayFulfillmentStatus: 'UNFULFILLED', unpaid: true, capturable: false, edited: false,
  subtotalLineItemsQuantity: 2, currentSubtotalLineItemsQuantity: 2,
  totalReceivedSet: { shopMoney: { amount: '0.0' } }, transactions: [COD] };
/** Like Shopify, only the fields the query names, at every level: a field that is dropped from the query is missing in the answer. */
function selected(query: string, type: string, value: State): State {
  const tokens = query.slice(query.indexOf(type) + type.length).replace(/\([^)]*\)/g, '').match(/[{}]|\w+/g)!;
  let at = 1;
  const pick = (from: unknown): unknown => {
    const start = at;
    if (Array.isArray(from)) return from.length ? from.map((one) => { at = start; return pick(one); }) : (pick({}), []);
    const out: State = {};
    while (tokens[at] !== '}') {
      const name = tokens[at++], inner = (from as State | undefined)?.[name];
      if (tokens[at] !== '{') out[name] = inner;
      else { at++; out[name] = pick(inner); }
    }
    at++;
    return out;
  };
  return pick(value) as State;
}
/** Shopify: `states` by order id (default: open, unpaid, cash on delivery); `cancel` is its answer to a cancel, 'timeout' or an HTTP status. */
function shopify(states: Record<string, State | null> = {}, cancel: unknown = { orderCancel: { job: { id: 'gid://shopify/Job/1' }, orderCancelUserErrors: [] } }, reads: 'ok' | 'down' = 'ok') {
  const cancels: Record<string, unknown>[] = [];
  const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init!.body)) as { query: string; variables: Record<string, unknown> };
    if (query.startsWith('mutation OrderCancel')) {
      cancels.push(variables);
      // Every value is declared and handed to orderCancel, or Shopify would refuse the request.
      for (const name of Object.keys(variables)) expect(query).toMatch(new RegExp(`\\$${name}: .*[(, ]${name}: \\$${name}[,)]`));
      expect(query).toContain('{ job { id } orderCancelUserErrors { code } }');
      if (typeof cancel === 'number') return new Response('{}', { status: cancel });
      if (cancel === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      return Response.json(cancel && typeof cancel === 'object' && 'errors' in cancel ? cancel : { data: cancel });
    }
    if (reads === 'down') return new Response('', { status: 502 });
    return Response.json({ data: { nodes: (variables.ids as string[]).map((gid) => {
      const state = states[gid.split('/').pop()!];
      return state === null ? null : selected(query, '... on Order', { id: gid, ...OPEN, ...state });
    }) } });
  });
  return { cancels, fetchImpl: fetchImpl as unknown as typeof fetch };
}
const cancel = (id: string, s: ReturnType<typeof shopify>, ctx: Parameters<typeof requestShopifyCancel>[0] = asA, notifyCustomer = false) =>
  requestShopifyCancel(ctx, id, { notifyCustomer }, { fetchImpl: s.fetchImpl });
const events = async (id: string) => (await q("SELECT kind, detail, actor FROM order_events WHERE order_id=$1 AND kind LIKE 'shopify_cancel%' ORDER BY created_at", [id]))
  .map((e) => [e.kind, e.detail, e.actor].filter(Boolean).join(' '));
const requestOf = async (id: string) => (await q("SELECT id::text AS id FROM order_events WHERE order_id=$1 AND kind='shopify_cancel_requested' ORDER BY created_at DESC LIMIT 1", [id]))[0]?.id as string;
const intents = async (id: string) => (await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2 ORDER BY created_at', [A, `${A}:shopify-cancel:${id}:%`])).map((r) => r.status);
const check = async (id: string, s: ReturnType<typeof shopify>, attempts = 1) =>
  runShopifyCancelCheck(A, { orderId: id, requestId: await requestOf(id) }, { attempts, maxAttempts: 6 }, { fetchImpl: s.fetchImpl });
const statusOf = async (id: string) => (await q('SELECT status FROM orders WHERE id=$1', [id]))[0].status;
const grant = (scopes: string) => q('UPDATE shopify_stores SET scopes=$2 WHERE account_id=$1', [A, scopes]);

describe.skipIf(!db)('possible duplicates and cancelling them in Shopify', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Can', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, agentA, adminB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Can A',$2),($3,'Can B',$4)", [A, adminA, B, adminB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'admin')", [A, adminA, agentA, B, adminB]);
    const scopes = ['read_customers', 'write_orders'];
    await withTenant(asA, (tx) => saveShopifyStore(tx, A, { shop: shopA, accessToken: 'test-only-a', scopes }));
    await withTenant(asB, (tx) => saveShopifyStore(tx, B, { shop: shopB, accessToken: 'test-only-b', scopes }));
  });
  beforeEach(async () => {
    for (const name of ['EXTERNAL_ORDERS_ENABLED', 'DUPLICATE_ORDERS_ENABLED', 'SHOPIFY_ORDER_CANCEL_ENABLED']) vi.stubEnv(name, 'true');
    vi.stubEnv('SHOPIFY_API_KEY', 'fixture-key');
    vi.stubEnv('SHOPIFY_API_SECRET', 'test-only-secret');
    await grant('read_customers,write_orders');
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:can-${seed}-%`]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[adminA, agentA, adminB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('marks only the later of two equal orders, up to exactly 24 hours apart', async () => {
    const phone = newPhone(), base = NOW - 60 * HOUR;
    const first = await order(phone, base), limit = await order(phone, base + 24 * HOUR);
    const late = await order(newPhone(), base), over = await order((await q('SELECT c.phone FROM contacts c JOIN orders o ON o.contact_id=c.id WHERE o.id=$1', [late.id]))[0].phone, base + 24 * HOUR + 1000);
    expect([await markOf(first.id), await markOf(limit.id), await markOf(late.id), await markOf(over.id)]).toEqual([null, first.id, null, null]);
    // The list carries the same mark, and both name the order as the store does.
    const { orders } = await listOrders(asAgent, { contactId: (await getOrder(asA, first.id)).contact!.id });
    expect(orders.map((o) => o.possible_duplicate)).toEqual([{ id: first.id, source: 'shopify', external_id: first.ext, external_number: `#${first.ext}` }, null]);
  });

  it('needs the same customer, items, total, currency and shop', async () => {
    const phone = newPhone();
    await order(phone, NOW - HOUR);
    const item = (over: object) => ({ line_items: [{ title: 'Neem soap', sku: 'SOAP-1', quantity: 2, price: '250.00', ...over }] });
    const other = [
      await order(newPhone(), NOW), await order(phone, NOW, { total_price: '501.00' }), await order(phone, NOW, { currency: 'USD' }),
      await order(phone, NOW, item({ sku: 'SOAP-2' })), await order(phone, NOW, item({ quantity: 1, price: '500.00' })),
      await order(phone, NOW, { line_items: [] }), await order(phone, NOW, {}, shopB),
    ];
    for (const o of other.slice(0, -1)) expect(await markOf(o.id)).toBeNull();
    expect(await markOf(other.at(-1)!.id, asB)).toBeNull();
    // The same items split over two lines are the same order; an order without a customer is never marked.
    const split = await order(phone, NOW, { line_items: [1, 2].map(() => ({ title: 'Neem soap', sku: 'SOAP-1', quantity: 1, price: '250.00' })) });
    expect(await markOf(split.id)).not.toBeNull();
    await q('UPDATE orders SET contact_id=NULL WHERE id=$1', [split.id]);
    expect(await markOf(split.id)).toBeNull();
  });

  it('neither order may be shipped, cancelled or expired', async () => {
    const { first, second } = await pair();
    for (const [id, status] of [[first.id, 'dispatched'], [first.id, 'cancelled'], [first.id, 'expired'], [second.id, 'partially_shipped'], [second.id, 'cancelled']]) {
      const before = await statusOf(id);
      expect(await markOf(second.id)).toBe(first.id);
      await q('UPDATE orders SET status=$2 WHERE id=$1', [id, status]);
      expect(await markOf(second.id)).toBeNull();
      await q('UPDATE orders SET status=$2 WHERE id=$1', [id, before]);
    }
  });

  it('with the switches off, orders carry neither mark nor button, and nothing is cancelled', async () => {
    const { second } = await pair();
    vi.stubEnv('DUPLICATE_ORDERS_ENABLED', '');
    const s = shopify(), off = await getOrder(asA, second.id);
    expect('possible_duplicate' in off || 'shopify_cancel' in off).toBe(false);
    await expect(cancel(second.id, s)).rejects.toMatchObject({ status: 404 });
    vi.stubEnv('DUPLICATE_ORDERS_ENABLED', 'true');
    vi.stubEnv('SHOPIFY_ORDER_CANCEL_ENABLED', '');
    expect('shopify_cancel' in (await getOrder(asA, second.id))).toBe(false);
    await expect(cancel(second.id, s)).rejects.toMatchObject({ status: 404 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('an admin cancels the marked order: one request without a refund, recorded, and the order changes only with the webhook', async () => {
    const { first, second } = await pair();
    expect((await getOrder(asA, second.id)).shopify_cancel).toBe('available');
    expect((await getOrder(asAgent, second.id)).shopify_cancel).toBeNull();
    expect((await getOrder(asA, first.id)).shopify_cancel).toBeNull();
    const s = shopify();
    expect(await cancel(second.id, s)).toBe('requested');
    expect(s.cancels).toEqual([expect.objectContaining({ orderId: `gid://shopify/Order/${second.ext}`, notifyCustomer: false, restock: true, refundMethod: { originalPaymentMethodsRefund: false } })]);
    expect(await events(second.id)).toEqual(['shopify_cancel_requested staff']);
    expect(await q("SELECT user_id::text AS u, action, metadata FROM audit_logs WHERE account_id=$1 AND resource_id=$2", [A, second.id]))
      .toEqual([{ u: adminA, action: 'order.shopify_cancel_requested', metadata: { customer_email: false, request_id: await requestOf(second.id), kept_order_id: first.id } }]);
    expect(await statusOf(second.id)).toBe('confirmed');
    expect((await getOrder(asAgent, second.id)).shopify_cancel).toBe('requested');
    await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'cancel_pending', status: 409 });
    expect(s.cancels).toHaveLength(1);

    // Not cancelled yet: the job looks again later. Then Shopify is done, and its webhook changes the order.
    await expect(check(second.id, s)).rejects.toThrow('not cancelled');
    const done = shopify({ [second.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } });
    expect(await check(second.id, done, 2)).toBe('done');
    expect([await statusOf(second.id), await intents(second.id), done.cancels]).toEqual(['confirmed', ['accepted'], []]);
    // Shopify is done and its webhook is still on the way: no button, and no second request.
    expect((await getOrder(asA, second.id)).shopify_cancel).toBe('requested');
    await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'already_cancelled', status: 409 });
    expect(s.cancels).toHaveLength(1);
    await deliver('orders/cancelled', { id: Number(second.ext), name: `#${second.ext}`, currency: 'INR', total_price: '500.00', financial_status: 'pending',
      cancelled_at: new Date().toISOString(), updated_at: new Date().toISOString(), line_items: [] }, shopA);
    expect(await statusOf(second.id)).toBe('cancelled');
    expect((await getOrder(asA, second.id)).shopify_cancel).toBeNull();
    expect(await events(second.id)).toEqual(['shopify_cancel_requested staff', 'shopify_cancel_done system']);
  });

  it('Shopify emails the customer only when it was ticked', async () => {
    const { second } = await pair(), s = shopify();
    await cancel(second.id, s, asA, true);
    expect(s.cancels[0].notifyCustomer).toBe(true);
    expect(await events(second.id)).toEqual(['shopify_cancel_requested with_email staff']);
  });

  it('an agent, a viewer and another workspace cannot cancel', async () => {
    const { second } = await pair(), s = shopify();
    await expect(cancel(second.id, s, asAgent)).rejects.toMatchObject({ status: 403 });
    await expect(cancel(second.id, s, { ...asAgent, role: 'viewer' })).rejects.toMatchObject({ status: 403 });
    await expect(cancel(second.id, s, asB)).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(s.fetchImpl).not.toHaveBeenCalled();
    expect(await events(second.id)).toEqual([]);
  });

  it('refuses an order that our copy knows as paid, partly paid, held or shipped, without asking Shopify', async () => {
    const s = shopify();
    for (const [set, code] of [["status='paid'", 'already_paid'], ["external_status='partially_paid'", 'already_paid'], ["external_status='authorized'", 'already_paid'],
      ['paid_at=now()', 'already_paid'], ["status='partially_shipped'", 'already_shipped'], ["status='dispatched'", 'already_shipped'], ["status='cancelled'", 'already_cancelled']]) {
      const { second } = await pair();
      await q(`UPDATE orders SET ${set} WHERE id=$1`, [second.id]);
      expect((await getOrder(asA, second.id)).shopify_cancel).toBeNull();
      await expect(cancel(second.id, s)).rejects.toMatchObject({ code });
    }
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses what Shopify says right before the cancel, and a person may try again', async () => {
    const { first, second } = await pair();
    const cases: [Record<string, State | null>, string][] = [
      [{ [second.ext]: { displayFinancialStatus: 'PAID', unpaid: false } }, 'already_paid'],
      [{ [second.ext]: { displayFinancialStatus: 'PARTIALLY_PAID', unpaid: false } }, 'already_paid'],
      [{ [second.ext]: { displayFinancialStatus: 'AUTHORIZED', capturable: true } }, 'already_paid'],
      [{ [second.ext]: { totalReceivedSet: { shopMoney: { amount: '0.01' } } } }, 'already_paid'],
      [{ [second.ext]: { displayFinancialStatus: 'SOMETHING_NEW' } }, 'already_paid'],
      [{ [second.ext]: { displayFulfillmentStatus: 'PARTIALLY_FULFILLED' } }, 'already_shipped'],
      [{ [second.ext]: { displayFulfillmentStatus: 'FULFILLED' } }, 'already_shipped'],
      [{ [second.ext]: { displayFulfillmentStatus: 'IN_PROGRESS' } }, 'already_shipped'],
      [{ [second.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } }, 'already_cancelled'],
      [{ [second.ext]: null }, 'order_not_found'],
      // The other order was cancelled in the store meanwhile: this one is the last.
      [{ [first.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } }, 'not_duplicate'],
      [{ [first.ext]: null }, 'not_duplicate'],
      // It is there, but no order that stands any more, or handled already.
      ...['REFUNDED', 'PARTIALLY_REFUNDED', 'VOIDED', 'EXPIRED', 'SOMETHING_NEW', null].map((displayFinancialStatus): [Record<string, State>, string] =>
        [{ [first.ext]: { displayFinancialStatus } }, 'not_duplicate']),
      ...['FULFILLED', 'PARTIALLY_FULFILLED', 'IN_PROGRESS', 'ON_HOLD'].map((displayFulfillmentStatus): [Record<string, State>, string] =>
        [{ [first.ext]: { displayFulfillmentStatus } }, 'not_duplicate']),
      [{ [first.ext]: { edited: true } }, 'edited'],
      [{ [second.ext]: { edited: true } }, 'edited'],
      [{ [second.ext]: { edited: undefined } }, 'edited'],
      // An item taken off without an edit, or a count that is missing.
      [{ [first.ext]: { currentSubtotalLineItemsQuantity: 1 } }, 'edited'],
      [{ [second.ext]: { currentSubtotalLineItemsQuantity: 1 } }, 'edited'],
      [{ [first.ext]: { subtotalLineItemsQuantity: undefined, currentSubtotalLineItemsQuantity: undefined } }, 'edited'],
      // An online payment may still come in, for either order; what is not known counts as one.
      ...[first, second].flatMap(({ ext }) => [[ONLINE], [COD, ONLINE], [], [{}], undefined, null, Array(20).fill(COD)].map((transactions): [Record<string, State>, string] =>
        [{ [ext]: { transactions } }, 'payment_pending'])),
    ];
    for (const [states, code] of cases) {
      const s = shopify(states);
      await expect(cancel(second.id, s)).rejects.toMatchObject({ code, status: 409 });
      expect(s.cancels).toEqual([]);
      expect((await events(second.id)).at(-1)).toBe(`shopify_cancel_refused ${code} system`);
    }
    await expect(cancel(second.id, shopify({}, undefined, 'down'))).rejects.toMatchObject({ code: 'shopify_unreachable', status: 502 });
    const refused = shopify({}, { orderCancel: { job: null, orderCancelUserErrors: [{ code: 'INVALID' }] } });
    await expect(cancel(second.id, refused)).rejects.toMatchObject({ code: 'store_refused' });
    await expect(cancel(second.id, shopify({}, { errors: [{ extensions: { code: 'ACCESS_DENIED' } }] }))).rejects.toMatchObject({ code: 'no_permission' });
    await expect(cancel(second.id, shopify({}, { errors: [{ extensions: { code: 'THROTTLED' } }] }))).rejects.toMatchObject({ code: 'shopify_unreachable' });
    expect(new Set(await intents(second.id))).toEqual(new Set(['failed']));
    // An earlier order that is paid or held stands, whatever its payments are.
    expect(await cancel(second.id, shopify({ [first.ext]: { displayFinancialStatus: 'PAID', unpaid: false, transactions: [ONLINE] } }))).toBe('requested');
  });

  it('of three in a row, no two cancels rely on each other', async () => {
    // Z and A are 23 hours apart, A and B two: A is marked against Z, and B against A.
    const row = async () => { const phone = newPhone(), base = NOW - 30 * HOUR; return [await order(phone, base), await order(phone, base + 23 * HOUR), await order(phone, base + 25 * HOUR)]; };
    const [z, a, b] = await row(), s = shopify();
    expect([await markOf(z.id), await markOf(a.id), await markOf(b.id)]).toEqual([null, z.id, a.id]);
    expect(await cancel(a.id, s)).toBe('requested');
    await expect(cancel(b.id, s)).rejects.toMatchObject({ code: 'other_cancel_pending', status: 409 });
    // Shopify is done with A, its webhook is on the way: B is the one to keep.
    expect(await check(a.id, shopify({ [a.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } }))).toBe('done');
    await expect(cancel(b.id, s)).rejects.toMatchObject({ code: 'not_duplicate' });
    expect([s.cancels.length, await events(b.id)]).toEqual([1, []]);

    // The other way round: B is being cancelled because A stays, so A stays until that ended.
    const [, a2, b2] = await row(), t = shopify();
    expect(await cancel(b2.id, t)).toBe('requested');
    await expect(cancel(a2.id, t)).rejects.toMatchObject({ code: 'other_cancel_pending' });
    expect(await check(b2.id, t, 6)).toBe('not_done');
    expect(await cancel(a2.id, t)).toBe('requested');

    // A refused request cancelled nothing, so it keeps nobody.
    const [, a6, b6] = await row(), y = shopify();
    await expect(cancel(b6.id, shopify({}, undefined, 'down'))).rejects.toMatchObject({ code: 'shopify_unreachable' });
    expect(await cancel(a6.id, y)).toBe('requested');

    // B is really cancelled, and its webhook came: A was kept for it and stays, for good. Z and A may not both lose their pair.
    const [z4, a4, b4] = await row(), w = shopify();
    expect(await cancel(b4.id, w)).toBe('requested');
    await q("UPDATE orders SET status='cancelled' WHERE id=$1", [b4.id]);
    await expect(cancel(a4.id, w)).rejects.toMatchObject({ code: 'other_cancel_pending' });
    expect(await check(b4.id, shopify({ [b4.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } }))).toBe('done');
    expect(await markOf(a4.id)).toBe(z4.id);
    await expect(cancel(a4.id, w)).rejects.toMatchObject({ code: 'kept', status: 409 });
    expect(w.cancels.length).toBe(1);

    // The same when nobody knows how it ended, or the request is older than a day.
    const [, a5, b5] = await row(), x = shopify();
    expect(await cancel(b5.id, x)).toBe('requested');
    await q("UPDATE order_events SET created_at=created_at - interval '2 days' WHERE order_id=$1", [b5.id]);
    await expect(cancel(a5.id, x)).rejects.toMatchObject({ code: 'kept' });
    await q("INSERT INTO order_events(account_id,order_id,kind,actor) VALUES($1,$2,'shopify_cancel_unclear','system')", [A, b5.id]);
    await expect(cancel(a5.id, x)).rejects.toMatchObject({ code: 'kept' });
    // Asked again and refused: that says nothing about the first request, which may have cancelled B.
    await expect(cancel(b5.id, shopify({ [b5.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } }))).rejects.toMatchObject({ code: 'already_cancelled' });
    await expect(cancel(a5.id, x)).rejects.toMatchObject({ code: 'kept' });
    await expect(cancel(b5.id, shopify({}, undefined, 'down'))).rejects.toMatchObject({ code: 'shopify_unreachable' });
    await expect(cancel(a5.id, x)).rejects.toMatchObject({ code: 'kept' });
    expect(x.cancels.length).toBe(1);
    // Shopify itself says that B was not cancelled.
    await q("INSERT INTO order_events(account_id,order_id,kind,actor) VALUES($1,$2,'shopify_cancel_not_done','system')", [A, b5.id]);
    expect(await cancel(a5.id, x)).toBe('requested');

    // Both at once: one goes out.
    const [, a3, b3] = await row(), u = shopify();
    const both = await Promise.allSettled([cancel(a3.id, u), cancel(b3.id, u)]);
    expect([both.map((r) => r.status).sort(), u.cancels.length]).toEqual([['fulfilled', 'rejected'], 1]);

    // Three within a day are both marked against the first one, which stays: both can go.
    const phone = newPhone(), v = shopify();
    const [, second, third] = [await order(phone, NOW - 3 * HOUR), await order(phone, NOW - 2 * HOUR), await order(phone, NOW - HOUR)];
    expect([await cancel(third.id, v), await cancel(second.id, v)]).toEqual(['requested', 'requested']);
  });

  it('an order the shop refunded is no duplicate to compare with', async () => {
    const { first, second } = await pair();
    for (const state of ['partial', 'full']) {
      await q('UPDATE orders SET refund_state=$2, amount_refunded_minor=100 WHERE id=$1', [first.id, state]);
      expect(await markOf(second.id)).toBeNull();
      await expect(cancel(second.id, shopify())).rejects.toMatchObject({ code: 'not_duplicate' });
    }
  });

  it('a line without a SKU is marked as "same names" and cannot be cancelled', async () => {
    const lines = (...skus: (string | null)[]) => ({ line_items: skus.map((sku, i) => ({ title: `Shirt ${i}`, sku, quantity: 1, price: '250.00' })) });
    const s = shopify();
    for (const over of [lines(null, null), lines('SHIRT-1', null), lines('SHIRT-1', 'size L / red')]) {
      const phone = newPhone(), first = await order(phone, NOW - HOUR, over), second = await order(phone, NOW, over);
      const seen = await getOrder(asA, second.id);
      expect([seen.possible_duplicate, seen.shopify_cancel]).toEqual([{ id: first.id, source: 'shopify', external_id: first.ext, external_number: `#${first.ext}`, names_only: true }, null]);
      await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'no_sku', status: 409 });
    }
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('counter sales to the walk-in customer are never marked', async () => {
    const { first, second } = await pair();
    await q('UPDATE orders SET contact_id=$2 WHERE id = ANY($1::uuid[])', [[first.id, second.id], await ensureWalkInContact(asA)]);
    expect(await markOf(second.id)).toBeNull();
  });

  it('an HTTP error to the cancel itself is never answered with a second one', async () => {
    for (const status of [401, 403]) {
      const { second } = await pair(), s = shopify({}, status);
      await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'no_permission', status: 409 });
      expect([s.cancels.length, await intents(second.id), (await events(second.id)).at(-1)]).toEqual([1, ['failed'], 'shopify_cancel_refused no_permission system']);
    }
    // Shopify's documents do not say that nothing was done, so the check finds out.
    for (const status of [429, 500, 502, 503, 504]) {
      const { second } = await pair(), s = shopify({}, status);
      expect(await cancel(second.id, s)).toBe('unclear');
      await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'cancel_pending' });
      await expect(check(second.id, s)).rejects.toThrow('not cancelled');
      expect([s.cancels.length, await intents(second.id), await events(second.id)]).toEqual([1, ['unknown'], ['shopify_cancel_requested staff']]);
    }
  });

  it('a timeout is never sent again: the check reads cancelledAt, and only then may a person ask again', async () => {
    const { second } = await pair(), s = shopify({}, 'timeout');
    expect(await cancel(second.id, s)).toBe('unclear');
    expect(await intents(second.id)).toEqual(['unknown']);
    expect((await listNeedsReview(asA, { kind: 'order' })).items).toEqual([]);
    expect((await listNeedsReview(asA, { kind: 'shopify_cancel' })).items.filter((item) => item.order_id === second.id)).toEqual([expect.objectContaining({
      kind: 'shopify_cancel', reason: 'outcome_unknown', order_id: second.id, can_send_again: false, contact: expect.objectContaining({ id: expect.any(String) }) })]);
    await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'cancel_pending' });
    for (let attempt = 1; attempt < 6; attempt++) await expect(check(second.id, s, attempt)).rejects.toThrow();
    expect(await check(second.id, s, 6)).toBe('not_done');
    expect(s.cancels).toHaveLength(1);
    expect([await events(second.id), await intents(second.id)]).toEqual([['shopify_cancel_requested staff', 'shopify_cancel_not_done system'], ['failed']]);
    expect((await getOrder(asA, second.id)).shopify_cancel).toBe('available');

    // The same, but Shopify did it although its answer was lost. The worker runs the job by its type, with the switch off too.
    expect(await cancel(second.id, s)).toBe('unclear');
    vi.stubEnv('SHOPIFY_ORDER_CANCEL_ENABLED', '');
    const [job] = await q("SELECT id::text, type, tenant_id::text, payload, 1 AS attempts, max_attempts, run_at > now() + interval '1 minute' AS later FROM jobs WHERE type='shopify.cancel_check' AND payload->>'requestId'=$1", [await requestOf(second.id)]);
    expect(job.later).toBe(true);
    const done = shopify({ [second.ext]: { cancelledAt: '2026-12-26T10:00:00Z' } });
    vi.stubGlobal('fetch', done.fetchImpl);
    try { await handleJob({ ...job, lease_token: randomUUID() } as Job); } finally { vi.unstubAllGlobals(); }
    expect([(await intents(second.id)).at(-1), (await events(second.id)).at(-1), done.cancels]).toEqual(['accepted', 'shopify_cancel_done system', []]);
    expect(await check(second.id, done)).toBe('skipped');
  });

  it('two clicks at once make one request', async () => {
    const { second } = await pair(), s = shopify();
    const results = await Promise.allSettled([cancel(second.id, s), cancel(second.id, s)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(s.cancels).toHaveLength(1);
  });

  it('an outcome Shopify never told stays open for review', async () => {
    const { second } = await pair();
    await cancel(second.id, shopify({}, 'timeout'));
    expect(await check(second.id, shopify({}, undefined, 'down'), 6)).toBe('unclear');
    expect([await intents(second.id), (await events(second.id)).at(-1)]).toEqual([['unknown'], 'shopify_cancel_unclear system']);
    // An admin looked in Shopify: the row goes, and nothing is queued or sent.
    const row = (await listNeedsReview(asA, { kind: 'shopify_cancel' })).items.find((item) => item.order_id === second.id)!;
    const jobs = async () => (await q('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1', [A]))[0].n, before = await jobs();
    expect(await resolveNeedsReview(asA, row.id, 'send_again')).toMatchObject({ requeued: false });
    expect([await intents(second.id), await jobs()]).toEqual([['failed'], before]);
    // The same for "it was cancelled".
    const other = (await pair()).second;
    await cancel(other.id, shopify({}, 'timeout'));
    const open = (await listNeedsReview(asA, { kind: 'shopify_cancel' })).items.find((item) => item.order_id === other.id)!, queued = await jobs();
    expect(await resolveNeedsReview(asA, open.id, 'was_sent')).toMatchObject({ requeued: false });
    expect([await intents(other.id), await jobs()]).toEqual([['accepted'], queued]);
  });

  it('the newest event counts, also when its transaction began first and waited for the lock', async () => {
    const { second } = await pair(), holder = new pg.Client({ connectionString: db!.owner });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM orders WHERE id=$1 FOR UPDATE', [second.id]);
      const waiting = cancel(second.id, shopify());
      await vi.waitFor(async () => expect((await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%FOR UPDATE%'")).length).toBeGreaterThan(0), { timeout: 20_000 });
      await holder.query("INSERT INTO order_events(account_id,order_id,kind,detail,actor,created_at) VALUES($1,$2,'shopify_cancel_refused','store_refused','system',clock_timestamp())", [A, second.id]);
      await holder.query('COMMIT');
      expect(await waiting).toBe('requested');
    } finally {
      await holder.end();
    }
    expect((await getOrder(asA, second.id)).shopify_cancel).toBe('requested');
  });

  it('a request nobody could settle blocks a new one for a day only', async () => {
    const { second } = await pair();
    await q("INSERT INTO order_events(account_id,order_id,kind,actor,created_at) VALUES($1,$2,'shopify_cancel_requested','staff',now() - interval '23 hours')", [A, second.id]);
    await expect(cancel(second.id, shopify())).rejects.toMatchObject({ code: 'cancel_pending' });
    await q("DELETE FROM order_events WHERE order_id=$1 AND kind='shopify_cancel_requested'", [second.id]);
    await q("INSERT INTO order_events(account_id,order_id,kind,actor,created_at) VALUES($1,$2,'shopify_cancel_requested','staff',now() - interval '25 hours')", [A, second.id]);
    expect(await cancel(second.id, shopify())).toBe('requested');
  });

  it('a store that did not grant write_orders has no button; renewing its access keeps what was granted', async () => {
    const { second } = await pair(), s = shopify();
    await grant('read_orders,read_customers');
    expect((await getOrder(asA, second.id)).shopify_cancel).toBeNull();
    await expect(cancel(second.id, s)).rejects.toMatchObject({ code: 'no_permission' });
    expect(s.fetchImpl).not.toHaveBeenCalled();

    await grant('read_customers,write_orders');
    await q("UPDATE shopify_stores SET refresh_token_enc=access_token_enc, access_token_expires_at=now() - interval '1 minute', refresh_token_expires_at=now() + interval '30 days' WHERE account_id=$1", [A]);
    const renewed = await loadShopifyToken(A, { fetchImpl: (async () => Response.json({ access_token: 'test-only-new', scope: 'read_customers', refresh_token: 'test-only-r', expires_in: 3600, refresh_token_expires_in: 7776000 })) as typeof fetch });
    expect(renewed?.accessToken).toBe('test-only-new');
    expect((await getOrder(asA, second.id)).shopify_cancel).toBe('available');
  });
});
