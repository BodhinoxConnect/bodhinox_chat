import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// Shopify and WooCommerce orders saved as orders (v1.2-a) on PostgreSQL: one transaction per delivery, redelivery and
// reordering, webhooks sent once, no message to the buyer, staff cannot change them, tenancy and redaction.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

const fail = vi.hoisted(() => ({ beforeCommit: false, storeGone: false }));
vi.mock('@/lib/commerce/webhook-receipts', async (actual) => {
  const real = await actual<typeof import('@/lib/commerce/webhook-receipts')>();
  return { ...real, markWebhookReceiptProcessed: async (...args: Parameters<typeof real.markWebhookReceiptProcessed>) => {
    if (fail.beforeCommit) throw new Error('lost before commit');
    return real.markWebhookReceiptProcessed(...args);
  } };
});
vi.mock('./woocommerce/stores', async (actual) => {
  const real = await actual<typeof import('./woocommerce/stores')>();
  return { ...real, wooStoreExists: async (...args: Parameters<typeof real.wooStoreExists>) => !fail.storeGone && real.wooStoreExists(...args) };
});

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { handleOrderFollowupJob } from '@/lib/commerce/order-followup';
import { handleReviewRequestJob } from '@/lib/commerce/review-jobs';
import { handleCodConfirmJob } from '@/lib/commerce/cart-followup-jobs';
import { handleOrderEmailJob } from '@/lib/commerce/email-jobs';
import { createCheckoutLinkJob } from '@/lib/commerce/checkout';
import { listOrdersTx } from '@/lib/commerce/shop-customer';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyExternalRefundTx } from './external-orders';
import { saveShopifyStore } from './shopify/store';
import { processShopifyWebhook } from './shopify/webhooks';
import { processWooWebhook } from './woocommerce/process';
import { createWooStore } from './woocommerce/stores';

const accountA = randomUUID(), accountB = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const asA: TenantContext = { accountId: accountA, userId: ownerA, role: 'owner' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const workerA: TenantContext = { accountId: accountA, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const shopA = `ext-a-${seed}.myshopify.com`, shopB = `ext-b-${seed}.myshopify.com`;
let owner: pg.Client;
let hook = 0, lastId = Number(`${seed}000`);
const stores: { id: string; secret: string }[] = [];
let rule = '', flow = '';
const nextId = () => ++lastId;
const meta = { attempts: 1, maxAttempts: 5 };
const phoneOf = (id: number) => `+9198${String(id).slice(-8)}`;
const at = (minute: number) => new Date(Date.UTC(2026, 10, 2, 10, minute)).toISOString();

async function shopify(topic: string, id: number, over: Record<string, unknown> = {}, opts: { shop?: string; webhookId?: string } = {}) {
  return processShopifyWebhook({ topic, shop: opts.shop ?? shopA, webhookId: opts.webhookId ?? `ext-${seed}-${++hook}`, body: {
    id, name: `#${id}`, currency: 'INR', total_price: '500.00', subtotal_price: '450.00', financial_status: 'pending', phone: phoneOf(id),
    customer: { id: id * 10, first_name: 'Asha', email: `asha${id}@example.invalid` }, shipping_address: { address1: '12 Lake Road' }, note: 'ring twice',
    line_items: [{ title: 'Neem soap', sku: 'NEEM', quantity: 2, price: '225.00' }], updated_at: at(0), ...over,
  } });
}
async function woo(topic: string, id: number, over: Record<string, unknown> = {}, store = stores[0]) {
  const raw = JSON.stringify({
    id, number: String(id), status: 'pending', currency: 'INR', total: '300.00', date_modified_gmt: '2026-11-02T10:00:00',
    billing: { first_name: 'Ravi', phone: phoneOf(id), country: 'IN' }, line_items: [{ name: 'Tulsi', quantity: 3, subtotal: '300.00', total: '300.00' }], ...over,
  });
  return processWooWebhook({ storeId: store.id, rawBody: raw, headers: new Headers({
    'x-wc-webhook-topic': topic, 'x-wc-webhook-delivery-id': `${seed}${++hook}`,
    'x-wc-webhook-signature': createHmac('sha256', store.secret).update(raw).digest('base64'),
  }) });
}

const one = async (sql: string, args: unknown[]) => (await owner.query(sql, args)).rows[0];
const count = async (sql: string, args: unknown[]) => Number((await one(`SELECT count(*)::int AS n ${sql}`, args)).n);
async function orders(externalId: string, accountId = accountA) {
  return (await owner.query(`SELECT o.*, (SELECT json_agg(json_build_object('name',i.name,'sku',i.sku,'quantity',i.quantity,'price',i.unit_price_minor,
      'variant',i.variant_id,'retailer',i.retailer_id)) FROM order_items i WHERE i.order_id=o.id) AS items
    FROM orders o WHERE o.account_id=$1 AND o.external_id=$2`, [accountId, externalId])).rows;
}
const eventsOf = async (orderId: string) =>
  (await owner.query('SELECT id::text AS id, type FROM domain_events WHERE subject_id=$1 ORDER BY type', [orderId])).rows as { id: string; type: string }[];
const typesOf = async (orderId: string) => (await eventsOf(orderId)).map((e) => e.type);
const deliveries = async (externalId: string) =>
  (await owner.query("SELECT payload::text AS p FROM jobs WHERE tenant_id=$1 AND type='webhook.delivery' AND payload::text LIKE $2 ORDER BY created_at",
    [accountA, `%${externalId}%`])).rows.map((r) => /order\.(created|paid|shipped|delivered)/.exec(r.p)?.[0]).sort();

describe.skipIf(!db)('store orders on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Ext', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Ext A',$2),($3,'Ext B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    await withTenant(asA, (tx) => saveShopifyStore(tx, accountA, { shop: shopA, accessToken: 'test-only', scopes: ['read_orders'] }));
    await withTenant(asB, (tx) => saveShopifyStore(tx, accountB, { shop: shopB, accessToken: 'test-only', scopes: ['read_orders'] }));
    for (const n of [1, 2]) {
      const made = await withTenant(asA, (tx) => createWooStore(tx, accountA, { storeUrl: `https://ext-${n}-${seed}.example.com` }));
      stores.push({ id: made.store.id, secret: made.webhookSecret });
    }
    await owner.query('INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events,channels) VALUES($1,$2,$3,$4,$5,$6)',
      [accountA, ownerA, 'https://hooks.example.com/ext', encrypt('whsec_ext'), ['order.created', 'order.paid', 'order.shipped', 'order.delivered'], ['whatsapp']]);
    // A rule and a live flow for every order, with no source filter.
    rule = (await one(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Every order','order_created','{}',true,'whatsapp') RETURNING id`, [accountA, ownerA])).id;
    flow = (await one(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id)
      VALUES($1,$2,'Every order','order_created','{}','whatsapp','start') RETURNING id`, [accountA, ownerA])).id;
    const version = (await one(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,'order_created','{}','start','{}','whatsapp',$3,$4) RETURNING id`, [accountA, flow, JSON.stringify([
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }]), ownerA])).id;
    await owner.query("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version, flow]);
  });
  beforeEach(() => {
    process.env.EXTERNAL_ORDERS_ENABLED = 'true';
    Object.assign(fail, { beforeCommit: false, storeGone: false });
  });
  afterAll(async () => {
    delete process.env.EXTERNAL_ORDERS_ENABLED;
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:ext-${seed}-%`]);
      for (const s of stores) await owner.query('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`woocommerce:${s.id}:%`]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('adds four columns and a validated check', async () => {
    const cols = (await owner.query("SELECT column_name FROM information_schema.columns WHERE table_name='orders' AND column_name LIKE 'external\\_%' ORDER BY 1")).rows;
    expect(cols.map((c) => c.column_name)).toEqual(['external_id', 'external_number', 'external_status', 'external_store_id', 'external_updated_at']);
    expect(await one("SELECT convalidated FROM pg_constraint WHERE conname='orders_external_fields_check'", [])).toEqual({ convalidated: true });
    await expect(owner.query("INSERT INTO orders(account_id,source,external_id,currency,subtotal_minor,external_status) VALUES($1,'shopify','bad','INR',1,'on hold')", [accountA]))
      .rejects.toThrow(/orders_external_fields_check/);
  });

  it('one delivery saves the receipt, event, order and lines together, and nothing at all when it fails before the commit', async () => {
    const id = nextId(), webhookId = `ext-${seed}-${++hook}`;
    fail.beforeCommit = true;
    await expect(shopify('orders/create', id, {}, { webhookId })).rejects.toThrow('lost before commit');
    expect(await orders(String(id))).toEqual([]);
    expect(await count('FROM commerce_events WHERE account_id=$1 AND external_id=$2', [accountA, String(id)])).toBe(0);
    expect(await count('FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:${webhookId}:%`])).toBe(0);

    fail.beforeCommit = false;
    expect(await shopify('orders/create', id, {}, { webhookId })).toBe('recorded');
    const [order, ...rest] = await orders(String(id));
    expect(rest).toEqual([]);
    expect(order).toMatchObject({
      source: 'shopify', external_number: `#${id}`, external_store_id: shopA, external_status: 'pending', status: 'awaiting_payment', currency: 'INR',
      total_minor: '50000', subtotal_minor: '45000', amount_paid_minor: '0', paid_at: null, priced_at: null, conversation_id: null,
      items: [{ name: 'Neem soap', sku: 'NEEM', quantity: 2, price: 22500, variant: null, retailer: null }],
    });
    expect(order.contact_id).not.toBeNull();
    expect(JSON.stringify(order)).not.toMatch(/Lake Road|ring twice|@example\.invalid/);
    const events = await eventsOf(order.id);
    expect(events.map((e) => e.type)).toEqual(['order.created']);
    expect(await count("FROM jobs WHERE type='events.dispatch' AND dedupe_key=$1", [`domain-event:${events[0].id}`])).toBe(1);

    // The same webhook again changes nothing; another webhook for the order updates the one row.
    expect(await shopify('orders/create', id, { total_price: '1.00', updated_at: at(9) }, { webhookId })).toBe('duplicate');
    expect((await orders(String(id)))[0].total_minor).toBe('50000');
    await shopify('orders/create', id, { total_price: '700.00', updated_at: at(1), line_items: [{ title: 'Clay pot', sku: 'has space', quantity: 1, price: '700.00' }] });
    const after = await orders(String(id));
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ total_minor: '70000', items: [{ name: 'Clay pot', sku: null, quantity: 1 }] });
    expect(await typesOf(order.id)).toEqual(['order.created']);
  });

  it('five concurrent webhooks of one order give one order', async () => {
    const id = nextId();
    await Promise.all(Array.from({ length: 5 }, () => shopify('orders/paid', id, { financial_status: 'paid' })));
    const rows = await orders(String(id));
    expect(rows).toHaveLength(1);
    expect(rows[0].items).toHaveLength(1);
    expect(await typesOf(rows[0].id)).toEqual(['order.created', 'order.paid']);
  });

  it('survives any delivery order: the status only moves up and older content never overwrites newer', async () => {
    const id = nextId();
    await shopify('orders/paid', id, { financial_status: 'paid', updated_at: at(5), total_price: '600.00' });
    await shopify('orders/create', id, { updated_at: at(1), total_price: '500.00', line_items: [] });
    let [order] = await orders(String(id));
    expect(order).toMatchObject({ status: 'paid', external_status: 'paid', total_minor: '60000', amount_paid_minor: '60000' });
    expect(order.paid_at).not.toBeNull();
    expect(order.items).toHaveLength(1);
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.paid']);

    await shopify('orders/fulfilled', id, { financial_status: 'paid', fulfillment_status: 'fulfilled', updated_at: at(6) });
    expect((await orders(String(id)))[0].status).toBe('dispatched');
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.paid', 'order.shipped']);

    await shopify('orders/cancelled', id, { financial_status: 'refunded', cancelled_at: at(7), updated_at: at(7) });
    await shopify('orders/fulfilled', id, { financial_status: 'paid', fulfillment_status: 'fulfilled', updated_at: at(8) });
    [order] = await orders(String(id));
    expect(order.status).toBe('cancelled');
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.paid', 'order.shipped']);
  });

  it('cash collected after shipping still records order.paid, once', async () => {
    const id = nextId(), cod = { payment_gateway_names: ['Cash on Delivery (COD)'] };
    await shopify('orders/create', id, cod);
    expect((await orders(String(id)))[0]).toMatchObject({ status: 'confirmed', payment_method: 'cod' });
    await shopify('orders/fulfilled', id, { ...cod, fulfillment_status: 'fulfilled', updated_at: at(1) });
    let [order] = await orders(String(id));
    expect(order).toMatchObject({ status: 'dispatched', paid_at: null, amount_paid_minor: '0' });
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.shipped']);
    for (const minute of [2, 3])
      await shopify('orders/paid', id, { ...cod, financial_status: 'paid', fulfillment_status: 'fulfilled', updated_at: at(minute) });
    [order] = await orders(String(id));
    expect(order).toMatchObject({ status: 'dispatched', amount_paid_minor: '50000', paid_at: new Date(at(2)) });
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.paid', 'order.shipped']);
  });

  it('WooCommerce: walks the statuses, keeps two stores apart and rolls back when the store is gone', async () => {
    const id = nextId();
    const key = (n: number) => `${stores[n].id}:${id}`;
    expect((await woo('order.created', id)).status).toBe(200);
    expect((await orders(key(0)))[0]).toMatchObject({ status: 'awaiting_payment', external_number: String(id), external_store_id: stores[0].id, external_status: 'pending' });
    // An update that stands for no commerce event still updates the order.
    expect((await woo('order.updated', id, { status: 'on-hold', total: '310.00', date_modified_gmt: '2026-11-02T10:01:00' })).body).toMatchObject({ events: 0 });
    expect((await orders(key(0)))[0]).toMatchObject({ status: 'awaiting_payment', external_status: 'on-hold', total_minor: '31000' });
    await woo('order.updated', id, { status: 'processing', date_paid_gmt: '2026-11-02T10:02:00', date_modified_gmt: '2026-11-02T10:02:00' });
    expect((await orders(key(0)))[0]).toMatchObject({ status: 'paid', paid_at: new Date('2026-11-02T10:02:00Z') });
    await woo('order.updated', id, { status: 'completed', date_paid_gmt: '2026-11-02T10:02:00', date_modified_gmt: '2026-11-02T10:03:00' });
    const [order] = await orders(key(0));
    expect(order.status).toBe('fulfilled');
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.delivered', 'order.paid']);

    await woo('order.created', id, { total: '99.00' }, stores[1]);
    expect((await orders(key(1)))[0]).toMatchObject({ total_minor: '9900', external_store_id: stores[1].id });
    expect((await orders(key(0)))[0].total_minor).toBe('30000');

    const gone = nextId();
    fail.storeGone = true;
    expect((await woo('order.created', gone)).status).toBe(404);
    expect(await orders(`${stores[0].id}:${gone}`)).toEqual([]);
    expect(await count('FROM commerce_events WHERE account_id=$1 AND external_id=$2', [accountA, String(gone)])).toBe(0);
  });

  it('WooCommerce: a failed payment can still be paid', async () => {
    const id = nextId(), key = `${stores[0].id}:${id}`;
    await woo('order.created', id, { status: 'failed' });
    expect((await orders(key))[0]).toMatchObject({ status: 'awaiting_payment', external_status: 'failed', amount_paid_minor: '0' });
    for (const minute of ['02', '03'])
      await woo('order.updated', id, { status: 'processing', date_paid_gmt: '2026-11-02T10:02:00', date_modified_gmt: `2026-11-02T10:${minute}:00` });
    const [order] = await orders(key);
    expect(order).toMatchObject({ status: 'paid', amount_paid_minor: '30000' });
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.paid']);
  });

  it('WooCommerce: cash on delivery is confirmed, and paid only when completed', async () => {
    const id = nextId(), key = `${stores[0].id}:${id}`, cod = { payment_method: 'cod' }, paid = { ...cod, date_paid_gmt: '2026-11-02T10:01:00' };
    await woo('order.created', id, cod);
    expect((await orders(key))[0].status).toBe('awaiting_payment');
    await woo('order.updated', id, { ...paid, status: 'processing', date_modified_gmt: '2026-11-02T10:01:00' });
    let [order] = await orders(key);
    expect(order).toMatchObject({ status: 'confirmed', payment_method: 'cod', paid_at: null, amount_paid_minor: '0' });
    expect(await typesOf(order.id)).toEqual(['order.created']);
    await woo('order.updated', id, { ...paid, status: 'completed', date_modified_gmt: '2026-11-02T10:05:00' });
    [order] = await orders(key);
    expect(order).toMatchObject({ status: 'fulfilled', amount_paid_minor: '30000' });
    expect(await typesOf(order.id)).toEqual(['order.created', 'order.delivered', 'order.paid']);
  });

  it('WooCommerce: a refund in the order payload is recorded, follows newer deliveries only, and Shopify content never clears one', async () => {
    const id = nextId(), key = `${stores[0].id}:${id}`;
    const paid = { status: 'processing', total: '100.00', date_paid_gmt: '2026-11-02T10:01:00' };
    const refundOf = async (externalId: string) => {
      const [o] = await orders(externalId);
      return [o.amount_refunded_minor, o.refund_state, o.status];
    };
    const update = (minute: string, over: Record<string, unknown> = {}) => woo('order.updated', id, { ...paid, date_modified_gmt: `2026-11-02T10:${minute}:00`, ...over });
    await woo('order.created', id, { ...paid, refunds: [] });
    expect(await refundOf(key)).toEqual(['0', 'none', 'paid']);
    const two = { refunds: [{ id: 1, reason: '', total: '-10.00' }, { id: 2, reason: '', total: '-5.50' }] };
    await update('05', two);
    expect(await refundOf(key)).toEqual(['1550', 'partial', 'paid']);
    // Older, and without a refunds list.
    await update('04', { refunds: [{ id: 1, reason: '', total: '-10.00' }] });
    await update('06');
    expect(await refundOf(key)).toEqual(['1550', 'partial', 'paid']);
    // A refund can be deleted in WooCommerce.
    await update('07', { refunds: [] });
    expect(await refundOf(key)).toEqual(['0', 'none', 'paid']);

    const shop = nextId();
    await shopify('orders/paid', shop, { financial_status: 'paid' });
    expect(await withTenant(workerA, (tx) => applyExternalRefundTx(tx, accountA,
      { source: 'shopify', externalId: String(shop), storeId: shopA, refundedMinor: 12050, full: false, monotonic: true }), getWorkerPrisma())).toBe('updated');
    await shopify('orders/fulfilled', shop, { financial_status: 'partially_refunded', fulfillment_status: 'fulfilled', updated_at: at(5) });
    expect(await refundOf(String(shop))).toEqual(['12050', 'partial', 'dispatched']);
  });

  it('an order first seen shipped or completed still records that, once', async () => {
    const id = nextId(), done = nextId(), shipped = { financial_status: 'paid', fulfillment_status: 'fulfilled' };
    await shopify('orders/fulfilled', id, { ...shipped, updated_at: at(2) });
    await shopify('orders/create', id, { updated_at: at(1) });
    await shopify('orders/fulfilled', id, { ...shipped, updated_at: at(3) });
    expect(await typesOf((await orders(String(id)))[0].id)).toEqual(['order.created', 'order.paid', 'order.shipped']);
    await woo('order.updated', done, { status: 'completed', date_paid_gmt: '2026-11-02T10:02:00' });
    expect(await typesOf((await orders(`${stores[0].id}:${done}`))[0].id)).toEqual(['order.created', 'order.delivered', 'order.paid']);
  });

  it('switch off: no order, and one direct webhook; switch on: one webhook per event through the feed', async () => {
    const off = nextId();
    process.env.EXTERNAL_ORDERS_ENABLED = '';
    expect(await shopify('orders/paid', off, { financial_status: 'paid' })).toBe('recorded');
    expect(await orders(String(off))).toEqual([]);
    expect(await deliveries(String(off))).toEqual(['order.paid']);

    process.env.EXTERNAL_ORDERS_ENABLED = 'true';
    const on = nextId();
    await shopify('orders/create', on);
    await shopify('orders/paid', on, { financial_status: 'paid', updated_at: at(1) });
    expect(await deliveries(String(on))).toEqual([]);
    const [order] = await orders(String(on));
    for (const event of [...await eventsOf(order.id), ...await eventsOf(order.id)]) await handleEventDispatchJob(accountA, { eventId: event.id });
    expect(await deliveries(String(on))).toEqual(['order.created', 'order.paid']);
  });

  it('never messages the buyer, touches no stock and starts no rule or flow', async () => {
    const id = nextId();
    const key = `${stores[0].id}:${id}`;
    await woo('order.created', id, { status: 'processing', payment_method: 'cod' });
    const [placed] = await orders(key);
    // As if a COD question were pending: the handler still refuses, because the order is the store's.
    await owner.query("UPDATE orders SET cod_confirmation='pending' WHERE id=$1", [placed.id]);
    await handleCodConfirmJob(accountA, { orderId: placed.id }, meta);
    await createCheckoutLinkJob(accountA, { orderId: placed.id, attempt: 0 });
    await woo('order.updated', id, { status: 'completed', payment_method: 'cod', date_paid_gmt: '2026-11-02T10:02:00', date_modified_gmt: '2026-11-02T10:03:00' });
    for (const kind of ['dispatched', 'delivered', 'feedback', 'product_follow_up', 'repeat_purchase', 'digital_delivery'] as const)
      await handleOrderFollowupJob(accountA, { orderId: placed.id, kind }, meta);
    await handleReviewRequestJob(accountA, { orderId: placed.id }, meta);
    expect(await handleOrderEmailJob(accountA, { orderId: placed.id })).toBe('done');
    await owner.query('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3)', [accountA, ownerA, placed.contact_id]);
    for (const event of await eventsOf(placed.id)) await handleEventDispatchJob(accountA, { eventId: event.id });

    expect(await count('FROM order_messages WHERE order_id=$1', [placed.id])).toBe(0);
    expect(await count('FROM shop_order_emails WHERE order_id=$1', [placed.id])).toBe(0);
    expect(await count('FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [accountA, `%${placed.id}%`])).toBe(0);
    expect(await count('FROM automation_logs WHERE automation_id=$1', [rule])).toBe(0);
    expect(await count('FROM flow_runs WHERE flow_id=$1', [flow])).toBe(0);
    // Across every order this file saved: only the feed and its webhooks were ever queued, and no stock moved.
    const types = (await owner.query("SELECT DISTINCT type FROM jobs WHERE tenant_id=$1 AND type ~ '^(commerce|shop|events|webhook)[.]' ORDER BY 1", [accountA])).rows;
    expect(types.map((t) => t.type)).toEqual(['events.dispatch', 'webhook.delivery']);
    for (const table of ['inventory_movements', 'stock_reservations']) expect(await count(`FROM ${table} WHERE account_id=$1`, [accountA])).toBe(0);
    // The buyer's own list in the Bodhinox shop does not show it.
    expect((await withTenant(workerA, (tx) => listOrdersTx(tx, { accountId: accountA, contactId: placed.contact_id } as Parameters<typeof listOrdersTx>[1], 1),
      getWorkerPrisma())).orders).toEqual([]);
  });

  it('with win-back reminders on, every notice except the reorder reminder still does nothing', async () => {
    const id = nextId();
    const key = `${stores[0].id}:${id}`;
    process.env.WINBACK_REMINDERS_ENABLED = 'true';
    try {
      await woo('order.updated', id, { status: 'completed', date_paid_gmt: '2026-11-02T10:02:00' });
      const [placed] = await orders(key);
      for (const kind of ['dispatched', 'delivered', 'feedback', 'product_follow_up', 'digital_delivery'] as const)
        await handleOrderFollowupJob(accountA, { orderId: placed.id, kind }, meta);
      await handleReviewRequestJob(accountA, { orderId: placed.id }, meta);
      expect(await handleOrderEmailJob(accountA, { orderId: placed.id })).toBe('done');
      expect(await count('FROM order_messages WHERE order_id=$1', [placed.id])).toBe(0);
      // The workspace never asked for the reorder reminder, so that one only records why it stopped.
      await handleOrderFollowupJob(accountA, { orderId: placed.id, kind: 'repeat_purchase' }, meta);
      expect((await owner.query('SELECT kind, status, reason FROM order_messages WHERE order_id=$1', [placed.id])).rows)
        .toEqual([{ kind: 'repeat_purchase', status: 'skipped', reason: 'reorder_off' }]);
      expect(await count("FROM jobs WHERE tenant_id=$1 AND type='commerce.order_followup'", [accountA])).toBe(0);
    } finally {
      delete process.env.WINBACK_REMINDERS_ENABLED;
    }
  });

  it('the source is what stops those jobs: the same order placed by hand does leave rows', async () => {
    const contact = (await one("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Meera',$3) RETURNING id", [accountA, ownerA, phoneOf(nextId())])).id;
    const result: Record<string, unknown> = {};
    for (const source of ['woocommerce', 'manual']) {
      const place = async (status: string, method: string, cod: string | null) => (await one(`INSERT INTO orders(account_id,source,external_id,contact_id,currency,
          subtotal_minor,total_minor,tax_inclusive,status,payment_method,cod_confirmation,checkout_attempt,priced_at)
        VALUES($1,$2,$3,$4,'INR',30000,30000,true,$5,$6,$7,1,$8) RETURNING id`, [accountA, source, `control:${nextId()}`, contact, status, method, cod,
        status === 'awaiting_payment' ? new Date() : null])).id as string;
      const unpaid = await place('awaiting_payment', 'online', null);
      await createCheckoutLinkJob(accountA, { orderId: unpaid, attempt: 1 });
      const placed = await place('confirmed', 'cod', 'pending');
      await handleCodConfirmJob(accountA, { orderId: placed }, meta);
      await handleOrderFollowupJob(accountA, { orderId: placed, kind: 'dispatched' }, meta);
      await handleReviewRequestJob(accountA, { orderId: placed }, meta);
      const email = await handleOrderEmailJob(accountA, { orderId: placed });
      result[source] = {
        unpaid: (await one('SELECT status FROM orders WHERE id=$1', [unpaid])).status, email,
        messages: (await owner.query('SELECT kind FROM order_messages WHERE order_id=$1 ORDER BY kind', [placed])).rows.map((r) => r.kind),
        emails: await count('FROM shop_order_emails WHERE order_id=$1', [placed]),
      };
    }
    expect(result).toEqual({
      woocommerce: { unpaid: 'awaiting_payment', email: 'done', messages: [], emails: 0 },
      // No Razorpay account: the link job closes the order.
      manual: { unpaid: 'expired', email: 'skipped', messages: ['cod_confirm', 'dispatched', 'review_request'], emails: 1 },
    });
  });

  it('staff cannot change the status of a store order; other orders behave as before', async () => {
    const id = nextId();
    await shopify('orders/create', id);
    const [order] = await orders(String(id));
    const set = (orderId: string, status: string) => (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) =>
      tx.$executeRaw`UPDATE orders SET status=${status} WHERE account_id=${accountA}::uuid AND id=${orderId}::uuid`;
    await expect(withTenant(asA, set(order.id, 'confirmed'))).rejects.toThrow(/order_external_readonly/);
    await expect(withTenant(asA, set(order.id, 'dispatched'), getWorkerPrisma())).rejects.toThrow(/order_external_readonly/);
    await expect(withTenant(asA, (tx) => tx.$executeRaw`UPDATE orders SET external_number='x' WHERE id=${order.id}::uuid`)).rejects.toThrow(/permission denied/);
    expect(await withTenant(workerA, set(order.id, 'paid'), getWorkerPrisma())).toBe(1);
    const manual = (await one("INSERT INTO orders(account_id,source,currency,subtotal_minor,status) VALUES($1,'manual','INR',100,'new') RETURNING id", [accountA])).id;
    expect(await withTenant(asA, set(manual, 'confirmed'))).toBe(1);
    await expect(withTenant(asA, set(manual, 'paid'))).rejects.toThrow(/order_status_forbidden/);
  });

  it('keeps workspaces apart, whatever the body names', async () => {
    const id = nextId();
    await shopify('orders/create', id, { account_id: accountB, external_store_id: shopB });
    await shopify('orders/create', id, { total_price: '900.00' }, { shop: shopB });
    const [a] = await orders(String(id)), [b] = await orders(String(id), accountB);
    expect([a.total_minor, a.external_store_id, b.total_minor, b.external_store_id]).toEqual(['50000', shopA, '90000', shopB]);
    const seen = await withTenant(asB, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM orders WHERE id=${a.id}::uuid UNION ALL SELECT id FROM order_items WHERE order_id=${a.id}::uuid`);
    expect(seen).toEqual([]);
    expect(await withTenant(asB, (tx) => tx.$executeRaw`UPDATE orders SET note='x' WHERE id=${a.id}::uuid`)).toBe(0);
  });

  it('redaction unlinks the order before erasing the contact the store created', async () => {
    const first = nextId(), second = nextId();
    for (const id of [first, second]) await shopify('orders/create', id);
    const [order] = await orders(String(first)), [other] = await orders(String(second));
    // Shopify names the customer but not the order: the order is found through its recorded event.
    expect(await shopify('customers/redact', first, { customer: { id: first * 10 }, orders_to_redact: [] })).toBe('redacted');
    expect((await orders(String(first)))[0]).toMatchObject({ contact_id: null, total_minor: '50000' });
    expect(await count('FROM contacts WHERE id=$1', [order.contact_id])).toBe(0);
    expect(await count('FROM contacts WHERE id=$1', [other.contact_id])).toBe(1);

    await owner.query('UPDATE shopify_stores SET uninstalled_at=now() WHERE account_id=$1', [accountA]);
    expect(await shopify('shop/redact', second)).toBe('redacted');
    expect(await count("FROM orders WHERE account_id=$1 AND source='shopify' AND contact_id IS NOT NULL", [accountA])).toBe(0);
    expect(await count('FROM contacts WHERE id=$1', [other.contact_id])).toBe(0);
    expect(await count("FROM orders WHERE account_id=$1 AND source='woocommerce' AND contact_id IS NOT NULL", [accountA])).toBeGreaterThan(0);
  });
});
