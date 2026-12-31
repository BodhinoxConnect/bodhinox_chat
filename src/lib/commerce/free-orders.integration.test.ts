import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { createCheckoutLinkJob, expireReservation, FREE_ORDER_LIMIT, placeOrder } from './checkout';
import { issueOrderReceiptTx } from './documents';
import { applyCouponTx, issueSessionTx, loadSession, quoteSessionTx, setAddressTx, setPaymentMethodTx, updateCartTx } from './storefront';
import type { StoreError } from './store-settings';

// V1 batch B on PostgreSQL: an order with a zero total (a free product, or a 100 % coupon) is confirmed paid at
// place with no Razorpay connection and no payment link; every paid effect runs once; coupon limits still hold;
// one contact may place at most FREE_ORDER_LIMIT.perContactPerDay free orders a day; priced orders are unchanged.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const accountA = randomUUID(), accountB = randomUUID(), owner = randomUUID(), ownerB = randomUUID();
const product = randomUUID(), freeProduct = randomUUID(), digitalProduct = randomUUID();
const priced = randomUUID(), free = randomUUID(), digital = randomUUID();
const productB = randomUUID(), freeB = randomUUID();
const contacts = Array.from({ length: 12 }, () => randomUUID());
const [buyer, second, third, capped, neighbour, racer, codBuyer, digitalBuyer, pricedBuyer] = contacts;
const contactB = randomUUID();
let db: pg.Client;

const tenant = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());
const ADDRESS = {
  name: 'Test buyer', phone: '+919876543210', line1: '1 MG Road', city: 'Bengaluru', state: 'Karnataka', state_code: '29',
  postal_code: '560001', country: 'IN',
};

interface Ready { accountId: string; sessionId: string; version: number; total: number; payable: number }

/** A shop session with one line and an address, optionally a coupon and cash on delivery. A refused quote is left for place to refuse. */
async function readySession(contactId: string, opts: { variantId?: string; qty?: number; coupon?: string; cod?: boolean; accountId?: string; ttlHours?: number } = {}): Promise<Ready> {
  const accountId = opts.accountId ?? accountA;
  const sessionId = randomUUID();
  await tenant(accountId, (tx) => issueSessionTx(tx, accountId, {
    sessionId, contactId, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: opts.ttlHours ?? 24, createdBy: null,
  }));
  await tenant(accountId, (tx) => updateCartTx(tx, accountId, sessionId, { expectedVersion: 1, lines: [{ variantId: opts.variantId ?? free, qty: opts.qty ?? 1 }] }));
  await tenant(accountId, (tx) => setAddressTx(tx, accountId, sessionId, { expectedVersion: 2, address: ADDRESS }));
  let version = 3;
  if (opts.coupon) {
    await tenant(accountId, (tx) => applyCouponTx(tx, accountId, sessionId, { expectedVersion: version, code: opts.coupon }));
    version += 1;
  }
  if (opts.cod) {
    await tenant(accountId, (tx) => setPaymentMethodTx(tx, accountId, sessionId, { expectedVersion: version, paymentMethod: 'cod' }));
    version += 1;
  }
  const quote = await tenant(accountId, async (tx) => (await quoteSessionTx(tx, accountId, (await loadSession(tx, accountId, sessionId))!)).result);
  return { accountId, sessionId, version, total: quote.ok ? quote.quote.totalMinor : 0, payable: quote.ok ? quote.quote.payableMinor : 0 };
}

const place = (s: Ready, now?: Date) => placeOrder(s.accountId, s.sessionId, {
  expectedVersion: s.version, expectedTotalMinor: s.total, expectedPayableMinor: s.payable, clientRequestId: randomUUID(),
}, now);

const attempt = async (contactId: string, opts: Parameters<typeof readySession>[1]) => place(await readySession(contactId, opts));

const level = async (variantId: string) => (await db.query(
  'SELECT on_hand::int AS on_hand, reserved::int AS reserved FROM inventory_levels WHERE variant_id=$1', [variantId])).rows[0] as { on_hand: number; reserved: number };
const count = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows[0].n as number;
const orderCount = (contactId: string) => count('SELECT count(*)::int AS n FROM orders WHERE contact_id=$1', [contactId]);

/** Everything a free order writes, to check it is written once and not again on a replay. */
async function effects(orderId: string) {
  const q = (sql: string) => count(sql, [orderId]);
  return {
    events: (await db.query('SELECT kind FROM order_events WHERE order_id=$1 ORDER BY kind', [orderId])).rows.map((r) => r.kind as string),
    receiptJobs: await count('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`receipt:order:${orderId}`]),
    linkJobs: await count(`SELECT count(*)::int AS n FROM jobs WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2`, [`colink:${orderId}:%`, `resv-exp:${orderId}:%`]),
    created: await q(`SELECT count(*)::int AS n FROM domain_events WHERE subject_id=$1 AND type='order.created'`),
    paid: await q(`SELECT count(*)::int AS n FROM domain_events WHERE subject_id=$1 AND type='order.paid'`),
    coupons: (await db.query('SELECT status FROM coupon_redemptions WHERE order_id=$1', [orderId])).rows.map((r) => r.status as string),
    links: await q('SELECT count(*)::int AS n FROM payment_links WHERE order_id=$1'),
    payments: await q('SELECT count(*)::int AS n FROM customer_payments WHERE order_id=$1'),
  };
}

async function seedAccount(accountId: string, ownerId: string, name: string) {
  await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,$3,'test-only-hash')", [ownerId, `${ownerId}@example.invalid`, name]);
  await db.query('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [accountId, name, ownerId]);
  await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic')", [accountId]);
  await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, ownerId]);
  await db.query(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes)
    VALUES($1,'INR',true,1800,true,15)`, [accountId]);
  // A free shipping rate: a cart can total zero.
  await db.query(`INSERT INTO shipping_rates(account_id,name,country,fee_minor,tax_rate_bps) VALUES($1,'India','IN',0,0)`, [accountId]);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('V1 batch B free orders on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    // Account A has NO payment_providers row: no Razorpay connection.
    await seedAccount(accountA, owner, 'Free orders A');
    await db.query(`INSERT INTO contacts(id,account_id,user_id,name,phone)
      SELECT c, $2, $3, 'Buyer', '1415777' || lpad(n::text, 4, '0') FROM unnest($1::uuid[]) WITH ORDINALITY AS t(c, n)`, [contacts, accountA, owner]);
    await db.query(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Triphala','published',now()),($3,$2,'Sample','published',now())`,
      [product, accountA, freeProduct]);
    await db.query(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at,is_digital,digital_url)
      VALUES($1,$2,'Free guide','published',now(),true,'https://files.example.test/guide.pdf')`, [digitalProduct, accountA]);
    await db.query(`INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'TRI-100',20000),($4,$2,$5,'SAMPLE',0)`,
      [priced, accountA, product, free, freeProduct]);
    await db.query(`INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,$3,'GUIDE',0,false)`,
      [digital, accountA, digitalProduct]);
    await db.query(`INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000),($1,$3,1000)`, [accountA, priced, free]);
    await db.query(`INSERT INTO coupons(account_id,code,kind,value,per_contact_limit,max_redemptions) VALUES($1,'ALLFREE','percent',10000,1,2)`, [accountA]);

    await seedAccount(accountB, ownerB, 'Free orders B');
    await db.query(`INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer B','14158880001')`, [contactB, accountB, ownerB]);
    await db.query(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Sample B','published',now())`, [productB, accountB]);
    await db.query(`INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'SAMPLE-B',0)`, [freeB, accountB, productB]);
    await db.query(`INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,1000)`, [accountB, freeB]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await db.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await db.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[owner, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  let firstOrder = '';
  let firstSession: Ready;
  let firstEffects: Awaited<ReturnType<typeof effects>>;
  let receiptId = '';

  it('(a) places a 100 %-coupon cart as paid with no Razorpay connection and runs each paid effect once', async () => {
    const before = await level(priced);
    firstSession = await readySession(buyer, { variantId: priced, qty: 2, coupon: 'ALLFREE' });
    expect(firstSession).toMatchObject({ total: 0, payable: 0 });
    const placed = await place(firstSession);
    expect(placed.created).toBe(true);
    firstOrder = placed.orderId;
    const { rows: [order] } = await db.query(`SELECT status, paid_at, total_minor::int AS total, amount_paid_minor::int AS paid, reservation_expires_at
      FROM orders WHERE id=$1`, [firstOrder]);
    expect(order).toMatchObject({ status: 'paid', total: 0, paid: 0, reservation_expires_at: null });
    expect(order.paid_at).toBeInstanceOf(Date);
    // Stock committed: the hold is gone and the units left the shelf.
    expect(await level(priced)).toEqual({ on_hand: before.on_hand - 2, reserved: before.reserved });
    firstEffects = await effects(firstOrder);
    expect(firstEffects.events.filter((k) => k === 'free_order')).toHaveLength(1);
    expect(firstEffects.events).not.toContain('paid_with_credit');
    expect(firstEffects.events).not.toContain('tender_applied');
    expect(firstEffects.events).not.toContain('cod_confirmed');
    expect(firstEffects).toMatchObject({ receiptJobs: 1, linkJobs: 0, created: 1, paid: 1, coupons: ['committed'], links: 0, payments: 0 });
    receiptId = await tenant(accountA, (tx) => issueOrderReceiptTx(tx, accountA, firstOrder));
    const { rows: [doc] } = await db.query(`SELECT kind, total_minor::int AS total, payment_id FROM commerce_documents WHERE id=$1`, [receiptId]);
    expect(doc).toEqual({ kind: 'receipt', total: 0, payment_id: null });
    // The receipt adds its own 'document_issued' event: the baseline for the replay checks below.
    firstEffects = await effects(firstOrder);
  });

  it('(b) a replayed place, the link job and the expiry job change nothing', async () => {
    const stock = await level(priced);
    await expect(place(firstSession)).resolves.toEqual({ orderId: firstOrder, created: false });
    await createCheckoutLinkJob(accountA, { orderId: firstOrder, attempt: 1 });
    await expireReservation(accountA, { orderId: firstOrder, attempt: 1 });
    expect(await effects(firstOrder)).toEqual(firstEffects);
    expect(await level(priced)).toEqual(stock);
    expect((await db.query('SELECT status FROM orders WHERE id=$1', [firstOrder])).rows[0].status).toBe('paid');
    await expect(tenant(accountA, (tx) => issueOrderReceiptTx(tx, accountA, firstOrder))).resolves.toBe(receiptId);
  });

  it('(c) keeps the coupon per-contact limit and its total redemptions', async () => {
    const stock = await level(priced);
    // The coupon may be refused when applied or at place; either way nothing is written or held.
    await expect(attempt(buyer, { variantId: priced, coupon: 'ALLFREE' })).rejects.toMatchObject({ code: 'coupon_limit_reached' });
    expect(await level(priced)).toEqual(stock);
    expect(await orderCount(buyer)).toBe(1);
    await expect(place(await readySession(second, { variantId: priced, coupon: 'ALLFREE' }))).resolves.toMatchObject({ created: true });
    const stock2 = await level(priced);
    await expect(attempt(third, { variantId: priced, coupon: 'ALLFREE' })).rejects.toMatchObject({ code: 'coupon_exhausted' });
    expect(await level(priced)).toEqual(stock2);
    expect(await orderCount(third)).toBe(0);
  });

  it('(d) caps the free orders of one contact a day, counting concurrent places in turn', async () => {
    for (let i = 0; i < FREE_ORDER_LIMIT.perContactPerDay; i += 1) await expect(place(await readySession(capped))).resolves.toMatchObject({ created: true });
    const stock = await level(free);
    const next = await readySession(capped, { ttlHours: 48 });
    await expect(place(next)).rejects.toMatchObject({ code: 'free_order_limit' });
    expect(await level(free)).toEqual(stock);
    expect(await orderCount(capped)).toBe(FREE_ORDER_LIMIT.perContactPerDay);
    // Another contact is not affected; a day later the same contact may order again.
    await expect(place(await readySession(neighbour))).resolves.toMatchObject({ created: true });
    await expect(place(next, new Date(Date.now() + 25 * 3_600_000))).resolves.toMatchObject({ created: true });

    const sessions: Ready[] = [];
    for (let i = 0; i < FREE_ORDER_LIMIT.perContactPerDay + 2; i += 1) sessions.push(await readySession(racer));
    // A new shop link revokes the contact's earlier unplaced ones; reopen them so every place really races.
    await db.query('UPDATE storefront_sessions SET revoked_at=NULL WHERE id = ANY($1::uuid[])', [sessions.map((s) => s.sessionId)]);
    const results = await Promise.allSettled(sessions.map((s) => place(s)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(FREE_ORDER_LIMIT.perContactPerDay);
    for (const r of results.filter((x): x is PromiseRejectedResult => x.status === 'rejected'))
      expect((r.reason as StoreError).code).toBe('free_order_limit');
    expect(await orderCount(racer)).toBe(FREE_ORDER_LIMIT.perContactPerDay);
  });

  it('(d2) a zero-total order staff made by hand does not use up the free-order allowance', async () => {
    const gifted = contacts[9];
    for (let i = 0; i <= FREE_ORDER_LIMIT.perContactPerDay; i += 1)
      await db.query(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,total_minor,tax_inclusive,status,priced_at,payment_method)
        VALUES($1,$2,'manual',$3,'INR',0,0,true,'confirmed',now(),'online')`, [randomUUID(), accountA, gifted]);
    await expect(place(await readySession(gifted))).resolves.toMatchObject({ created: true });
  });

  it('(e) a zero-total cash-on-delivery order is paid with no COD confirmation', async () => {
    await db.query('UPDATE commerce_settings SET cod_enabled=true, cod_fee_minor=0, cod_confirm_enabled=true WHERE account_id=$1', [accountA]);
    try {
      const s = await readySession(codBuyer, { cod: true });
      expect(s.total).toBe(0);
      const { orderId } = await place(s);
      const { rows: [order] } = await db.query('SELECT status, payment_method, cod_confirmation FROM orders WHERE id=$1', [orderId]);
      expect(order).toEqual({ status: 'paid', payment_method: 'cod', cod_confirmation: null });
      const e = await effects(orderId);
      expect(e.events).not.toContain('cod_confirmed');
      expect(e.events).toContain('free_order');
      expect(await count('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`cod_confirm:${orderId}`])).toBe(0);
    } finally {
      await db.query('UPDATE commerce_settings SET cod_enabled=false, cod_confirm_enabled=false WHERE account_id=$1', [accountA]);
    }
  });

  it('(f) a free digital product queues its delivery once', async () => {
    const sessionId = randomUUID();
    await tenant(accountA, (tx) => issueSessionTx(tx, accountA, {
      sessionId, contactId: digitalBuyer, conversationId: null, whatsappConfigId: null, purpose: 'shop', source: 'shop', orderId: null, ttlHours: 24, createdBy: null,
    }));
    await tenant(accountA, (tx) => updateCartTx(tx, accountA, sessionId, { expectedVersion: 1, lines: [{ variantId: digital, qty: 1 }] }));
    const { orderId } = await placeOrder(accountA, sessionId, { expectedVersion: 2, expectedTotalMinor: 0, expectedPayableMinor: 0, clientRequestId: randomUUID() });
    expect((await db.query('SELECT status FROM orders WHERE id=$1', [orderId])).rows[0].status).toBe('paid');
    expect(await count('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`ofu:${orderId}:digital_delivery`])).toBe(1);
  });

  it('(g) a priced order still needs Razorpay and still waits for payment', async () => {
    const stock = await level(priced);
    const s = await readySession(pricedBuyer, { variantId: priced });
    expect(s.total).toBeGreaterThan(0);
    await expect(place(s)).rejects.toMatchObject({ code: 'online_unavailable' });
    expect(await level(priced)).toEqual(stock);
    expect(await orderCount(pricedBuyer)).toBe(0);
    await db.query(`INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'razorpay','test','rzp_test_SHOP','enc')`, [accountA]);
    const { orderId } = await place(s);
    const { rows: [order] } = await db.query('SELECT status, reservation_expires_at FROM orders WHERE id=$1', [orderId]);
    expect(order.status).toBe('awaiting_payment');
    expect(order.reservation_expires_at).toBeInstanceOf(Date);
    expect(await count('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`colink:${orderId}:1`])).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1', [`resv-exp:${orderId}:1`])).toBe(1);
    const e = await effects(orderId);
    expect(e.events).not.toContain('free_order');
    expect(e.paid).toBe(0);
  });

  it('(h) keeps free orders inside their account', async () => {
    await expect(placeOrder(accountB, firstSession.sessionId, {
      expectedVersion: firstSession.version, expectedTotalMinor: 0, expectedPayableMinor: 0, clientRequestId: randomUUID(),
    })).rejects.toMatchObject({ code: 'not_found' });
    const seen = await tenant(accountB, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM orders WHERE id=${firstOrder}::uuid`);
    expect(seen).toEqual([]);
    // Account A's many free orders do not count toward account B's contact.
    for (let i = 0; i < FREE_ORDER_LIMIT.perContactPerDay; i += 1)
      await expect(place(await readySession(contactB, { accountId: accountB, variantId: freeB }))).resolves.toMatchObject({ created: true });
    await expect(place(await readySession(contactB, { accountId: accountB, variantId: freeB }))).rejects.toMatchObject({ code: 'free_order_limit' });
  });
});
