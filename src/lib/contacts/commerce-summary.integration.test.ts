// The chat side panel's Orders / Payments / Deals summary and the profile's
// payments pages on PostgreSQL: newest few with true counts, payments found
// through the contact's orders and payment links, viewers get deals only, and
// another workspace's contact is null (the routes answer 404).
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { compileAudienceFilter, parseAudienceFilter } from '@/lib/audience/filter';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { contactCommerceSummary, contactPaymentsPage, PAYMENTS_PAGE_SIZE, SUMMARY_LIMIT } from './commerce-summary';
import { SHOP_STATS_MAX_ORDERS } from './shop-stats-config';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), viewerA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
let db: pg.Client;
let asha: string, ravi: string, other: string;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const asOwner = { accountId: A, userId: ownerA, role: 'owner' as const };
const asViewer = { accountId: A, userId: viewerA, role: 'viewer' as const };
const asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
const ADDRESS = JSON.stringify({ name: 'Asha', phone: '+919800000000', line1: '1 MG Road', city: 'Bengaluru',
  state: 'KA', state_code: 'KA', postal_code: '560001', country: 'IN' });
const ORDERS = 4;
const OFFLINE_ON_LINK = PAYMENTS_PAGE_SIZE + 1;

async function order(account: string, contact: string, at: string) {
  const id = randomUUID();
  await q(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,discount_minor,shipping_minor,tax_minor,
      tax_inclusive,total_minor,status,priced_at,shipping_address,amount_paid_minor,paid_at,created_at)
    VALUES($1,$2,'storefront',$3,'INR',10000,0,0,0,true,10000,'paid',now(),$4::jsonb,10000,now(),$5)`, [id, account, contact, ADDRESS, at]);
  await q(`INSERT INTO customer_payments(account_id,source,provider_payment_id,order_id,amount_minor,currency,status,captured_at,settlement,created_at)
    VALUES($1,'razorpay',$2,$3,10000,'INR','captured',now(),'settled',$4)`, [account, `pay_${id.replace(/-/g, '').slice(0, 14)}`, id, at]);
  return id;
}

let contacts = 3;
const newContact = async (name: string) =>
  (await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A, ownerA, `+1517${seed}${++contacts}`, name])).rows[0].id as string;

/** An order in any state, without a payment row: only the order counts towards the shop figures. */
async function shopOrder(contact: string, at: string, over: { currency?: string; total?: number; refunded?: number; status?: string; paid?: boolean } = {}) {
  const { currency = 'INR', total = 10000, refunded = 0, status = 'paid', paid = true } = over;
  return (await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,discount_minor,shipping_minor,tax_minor,
      tax_inclusive,total_minor,status,priced_at,shipping_address,amount_paid_minor,amount_refunded_minor,paid_at,created_at)
    VALUES($1,'storefront',$2,$3,$4,0,0,0,true,$4,$5,now(),$6::jsonb,$7,$8,$9,$10) RETURNING id`,
    [A, contact, currency, total, status, ADDRESS, paid ? total : 0, refunded, paid ? at : null, at])).rows[0].id as string;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('contact commerce summary', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    for (const id of [ownerA, viewerA, agentA, ownerB])
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Summary','test-only-hash')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Summary A',$2),($3,'Summary B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'viewer'),($4,$5,'owner'),($1,$6,'agent')",
      [A, ownerA, viewerA, B, ownerB, agentA]);
    asha = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha') RETURNING id", [A, ownerA, `+1517${seed}1`])).rows[0].id;
    ravi = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Ravi') RETURNING id", [A, ownerA, `+1517${seed}2`])).rows[0].id;
    other = (await q("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Other') RETURNING id", [B, ownerB, `+1517${seed}3`])).rows[0].id;
    for (let i = 0; i < ORDERS; i++) await order(A, asha, `2026-01-0${i + 1}T10:00:00Z`);
    await order(A, ravi, '2026-01-09T10:00:00Z');
    await order(B, other, '2026-01-09T10:00:00Z');
    // Staff-recorded payments against Asha's payment link (no order).
    const link = (await q(`INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,contact_id,status)
      VALUES($1,'razorpay',$2,500,'INR',$3,'created') RETURNING id`, [A, `ref_summary_${seed}`, asha])).rows[0].id;
    for (let i = 0; i < OFFLINE_ON_LINK; i++)
      await q(`INSERT INTO customer_payments(account_id,source,payment_link_id,amount_minor,currency,status,offline_reference,settlement,created_at)
        VALUES($1,'offline',$2,500,'INR','captured',$3,'pending',$4)`, [A, link, `cash-${i}`, `2026-02-01T10:00:${String(i).padStart(2, '0')}Z`]);
    const pipeline = randomUUID(), stage = randomUUID();
    await q("INSERT INTO pipelines(id,account_id,user_id,name) VALUES($1,$2,$3,'Sales')", [pipeline, A, ownerA]);
    await q("INSERT INTO pipeline_stages(id,account_id,pipeline_id,name) VALUES($1,$2,$3,'Proposal')", [stage, A, pipeline]);
    for (const [title, status] of [['One', 'open'], ['Two', 'won'], ['Three', 'open'], ['Four', 'lost']])
      await q('INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,value,status) VALUES($1,$2,$3,$4,$5,$6,1250.5,$7)',
        [A, ownerA, pipeline, stage, asha, title, status]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM audit_logs WHERE account_id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, viewerA, agentA, ownerB]]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('gives the newest few of each block with the true counts', async () => {
    const summary = (await contactCommerceSummary(asOwner, asha))!;
    expect(summary.orders!.count).toBe(ORDERS);
    expect(summary.orders!.items).toHaveLength(SUMMARY_LIMIT);
    expect(summary.orders!.items[0]).toMatchObject({ currency: 'INR', total_minor: 10000, created_at: '2026-01-04T10:00:00.000Z' });
    // Order payments plus the payment link's offline payments; never Ravi's.
    expect(summary.payments!.count).toBe(ORDERS + OFFLINE_ON_LINK);
    expect(summary.payments!.items).toHaveLength(SUMMARY_LIMIT);
    expect(summary.payments!.items[0]).toMatchObject({ source: 'offline', order_id: null, amount_minor: 500 });
    expect(summary.deals!.count).toBe(4);
    expect(summary.deals!.items).toHaveLength(SUMMARY_LIMIT);
    expect(summary.deals!.items[0]).toMatchObject({ value: 1250.5, stage_name: 'Proposal' });
  });

  it('leaves orders and payments out for a viewer', async () => {
    const summary = (await contactCommerceSummary(asViewer, asha))!;
    expect(summary.orders).toBeNull();
    expect(summary.payments).toBeNull();
    expect(summary.deals!.count).toBe(4);
  });

  it("never shows another workspace's contact", async () => {
    expect(await contactCommerceSummary(asOwner, other)).toBeNull();
    expect(await contactCommerceSummary(asB, asha)).toBeNull();
    expect(await contactPaymentsPage(asOwner, other, 0)).toBeNull();
    expect(await contactPaymentsPage(asB, asha, 0)).toBeNull();
  });

  it('pages payments with the total, past the end too', async () => {
    const total = ORDERS + OFFLINE_ON_LINK;
    const first = (await contactPaymentsPage(asOwner, asha, 0))!;
    expect(first).toMatchObject({ total, pageSize: PAYMENTS_PAGE_SIZE });
    expect(first.payments).toHaveLength(PAYMENTS_PAGE_SIZE);
    const second = (await contactPaymentsPage(asOwner, asha, 1))!;
    expect(second.payments).toHaveLength(total - PAYMENTS_PAGE_SIZE);
    expect(new Set([...first.payments, ...second.payments].map((p) => p.id)).size).toBe(total);
    expect(await contactPaymentsPage(asOwner, asha, 9)).toMatchObject({ total, payments: [] });
    expect(await contactPaymentsPage(asOwner, ravi, 0)).toMatchObject({ total: 1 });
  });

  describe('shop figures (v1.4-h)', () => {
    const on = () => vi.stubEnv('CONTACT_SHOP_STATS_ENABLED', 'true');
    afterEach(() => vi.unstubAllEnvs());

    it('gives first and last order and the average days between, in this workspace only', async () => {
      on();
      expect((await contactCommerceSummary(asOwner, asha))!.shop_stats).toEqual({
        orders: ORDERS, capped: false, first_order_at: '2026-01-01T10:00:00.000Z', last_order_at: '2026-01-04T10:00:00.000Z',
        avg_days_between: 1, spend: [{ currency: 'INR', orders: ORDERS, net_minor: 40000, avg_minor: 10000 }], categories: [],
      });
      expect((await contactCommerceSummary(asOwner, ravi))!.shop_stats).toMatchObject({ orders: 1, avg_days_between: null });
      expect((await contactCommerceSummary(asB, other))!.shop_stats).toMatchObject({ orders: 1 });
      expect(await contactCommerceSummary(asB, asha)).toBeNull();
      expect(await contactCommerceSummary(asOwner, other)).toBeNull();
    });

    it('nets refunds and leaves out cancelled, expired and unpaid orders', async () => {
      on();
      const contact = await newContact('Refunds');
      await shopOrder(contact, '2026-03-01T10:00:00Z', { refunded: 4000 });
      await shopOrder(contact, '2026-03-02T10:00:00Z', { refunded: 10000 });
      await shopOrder(contact, '2026-03-03T10:00:00Z', { status: 'cancelled' });
      await shopOrder(contact, '2026-03-04T10:00:00Z', { status: 'expired' });
      await shopOrder(contact, '2026-03-05T10:00:00Z', { status: 'awaiting_payment', paid: false });
      const { orders, shop_stats } = (await contactCommerceSummary(asOwner, contact))!;
      expect(orders!.count).toBe(5);
      expect(shop_stats).toMatchObject({ orders: 2, last_order_at: '2026-03-02T10:00:00.000Z',
        spend: [{ currency: 'INR', orders: 2, net_minor: 6000, avg_minor: 3000 }] });
    });

    it('keeps currencies apart', async () => {
      on();
      const contact = await newContact('Currencies');
      await shopOrder(contact, '2026-03-01T10:00:00Z');
      await shopOrder(contact, '2026-03-02T10:00:00Z', { total: 5001 });
      await shopOrder(contact, '2026-03-03T10:00:00Z', { currency: 'USD', total: 2500 });
      expect((await contactCommerceSummary(asOwner, contact))!.shop_stats).toMatchObject({ orders: 3, spend: [
        { currency: 'INR', orders: 2, net_minor: 15001, avg_minor: 7501 }, { currency: 'USD', orders: 1, net_minor: 2500, avg_minor: 2500 },
      ] });
    });

    it('is empty for a contact without paid orders', async () => {
      on();
      expect((await contactCommerceSummary(asOwner, await newContact('None')))!.shop_stats).toEqual({
        orders: 0, capped: false, first_order_at: null, last_order_at: null, avg_days_between: null, spend: [], categories: [],
      });
    });

    it('agrees with the shop conditions of the audience filter', async () => {
      on();
      const contact = await newContact('Filter');
      await shopOrder(contact, '2026-03-01T10:00:00Z', { refunded: 4000 });
      await shopOrder(contact, '2026-03-02T10:00:00Z', { refunded: 10000 });
      await shopOrder(contact, '2026-03-03T10:00:00Z', { total: 2500 });
      await shopOrder(contact, '2026-03-04T10:00:00Z', { status: 'cancelled' });
      await shopOrder(contact, '2026-03-05T10:00:00Z', { status: 'expired' });
      await shopOrder(contact, '2026-03-06T10:00:00Z', { status: 'awaiting_payment', paid: false });
      const stats = (await contactCommerceSummary(asOwner, contact))!.shop_stats!;
      const net = stats.spend[0].net_minor;
      expect([stats.orders, net]).toEqual([3, 8500]);
      const matches = (field: 'shop_orders' | 'shop_spend', value: number) => withTenant(asOwner, async (tx) => {
        const where = compileAudienceFilter(A, parseAudienceFilter({ conditions: [{ field, op: 'at_least', value }] }));
        return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM contacts c WHERE c.account_id=${A}::uuid AND c.id=${contact}::uuid AND ${where}`).length === 1;
      });
      expect(await matches('shop_orders', stats.orders)).toBe(true);
      expect(await matches('shop_orders', stats.orders + 1)).toBe(false);
      expect(await matches('shop_spend', net)).toBe(true);
      expect(await matches('shop_spend', net + 1)).toBe(false);
    });

    it('gives the top three categories by units, without gifts and uncategorised items', async () => {
      on();
      const contact = await newContact('Categories');
      const first = await shopOrder(contact, '2026-03-01T10:00:00Z');
      const second = await shopOrder(contact, '2026-03-02T10:00:00Z');
      const unpaid = await shopOrder(contact, '2026-03-03T10:00:00Z', { status: 'awaiting_payment', paid: false });
      const variant = async (category: string | null, name: string) => {
        const categoryId = category && (await q('INSERT INTO shop_categories(account_id,name,position) VALUES($1,$2,1) RETURNING id', [A, category])).rows[0].id;
        const product = (await q('INSERT INTO shop_products(account_id,name,category_id) VALUES($1,$2,$3) RETURNING id', [A, name, categoryId])).rows[0].id;
        return (await q('INSERT INTO shop_variants(account_id,product_id,sku,price_minor) VALUES($1,$2,$3,1000) RETURNING id', [A, product, `H-${name}`])).rows[0].id as string;
      };
      const item = (orderId: string, variantId: string | null, quantity: number, gift = false) =>
        q(`INSERT INTO order_items(account_id,order_id,variant_id,name,quantity,unit_price_minor,currency,is_gift)
          VALUES($1,$2,$3,'Item',$4,$5,'INR',$6)`, [A, orderId, variantId, quantity, gift ? 0 : 1000, gift]);
      const oils = await variant('Oils', 'oil'), soaps = await variant('Soaps', 'soap'), teas = await variant('Teas', 'tea');
      const balms = await variant('Balms', 'balm'), loose = await variant(null, 'loose');
      await item(first, teas, 3);
      await item(second, teas, 2);
      await item(first, soaps, 2);
      await item(first, balms, 2);
      await item(second, oils, 1);
      await item(second, oils, 50, true);
      await item(second, loose, 50);
      await item(second, null, 50);
      await item(unpaid, oils, 50);
      const figures = (await contactCommerceSummary(asOwner, contact))!.shop_stats!;
      const { categories } = figures;
      expect(categories.map((c) => [c.name, c.units])).toEqual([['Teas', 5], ['Balms', 2], ['Soaps', 2]]);
      // An agent reads every table behind the figures, so gets the same answer as the owner.
      expect((await contactCommerceSummary(asAgent, contact))!.shop_stats).toEqual(figures);
    });

    it('covers the newest orders up to the cap', async () => {
      on();
      const contact = await newContact('Many');
      await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,discount_minor,shipping_minor,tax_minor,
          tax_inclusive,total_minor,status,priced_at,shipping_address,amount_paid_minor,paid_at,created_at)
        SELECT $1,'storefront',$2,'INR',100,0,0,0,true,100,'paid',now(),$3::jsonb,100,now(),'2026-01-01T00:00:00Z'::timestamptz + n * interval '1 hour'
        FROM generate_series(0,$4::int) n`, [A, contact, ADDRESS, SHOP_STATS_MAX_ORDERS]);
      expect((await contactCommerceSummary(asOwner, contact))!.shop_stats).toMatchObject({
        orders: SHOP_STATS_MAX_ORDERS, capped: true, first_order_at: '2026-01-01T01:00:00.000Z',
        spend: [{ currency: 'INR', orders: SHOP_STATS_MAX_ORDERS, net_minor: SHOP_STATS_MAX_ORDERS * 100, avg_minor: 100 }],
      });
    });

    it('is null for a viewer', async () => {
      on();
      expect(await contactCommerceSummary(asViewer, asha)).toMatchObject({ orders: null, payments: null, shop_stats: null });
    });

    it('is left out with the switch off, and the rest is unchanged', async () => {
      vi.stubEnv('CONTACT_SHOP_STATS_ENABLED', undefined);
      const off = (await contactCommerceSummary(asOwner, asha))!;
      on();
      const full = (await contactCommerceSummary(asOwner, asha))!;
      const { shop_stats, ...rest } = full;
      expect(shop_stats).not.toBeNull();
      expect(off).not.toHaveProperty('shop_stats');
      expect(off).toEqual(rest);
    });
  });
});
