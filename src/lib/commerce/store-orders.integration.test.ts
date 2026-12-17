import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// Orders of a connected store on the Orders page, in reports and in automations (v1.2-b) on PostgreSQL. The orders come
// in through the real webhook path (v1.2-a); every staff action that would change one is refused and writes nothing.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

import { parseRange } from '@/lib/analytics/range';
import { commerceStats } from '@/lib/analytics/commerce';
import { contactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { bulkCreateShipments } from '@/lib/fulfilment/bulk-dispatch';
import { requestShipment } from '@/lib/fulfilment/shipments';
import { saveShopifyStore } from '@/lib/integrations/shopify/store';
import { processShopifyWebhook } from '@/lib/integrations/shopify/webhooks';
import { processWooWebhook } from '@/lib/integrations/woocommerce/process';
import { createWooStore } from '@/lib/integrations/woocommerce/stores';
import { createPaymentLinkRecord } from '@/lib/payments/links';
import { recordOfflinePayment } from '@/lib/payments/offline';
import { withJobScope } from '@/lib/jobs/scope';
import { savePaymentProvider } from '@/lib/payments/providers';
import { requestRefund } from '@/lib/payments/refunds';
import { createWhatsAppPayRequest } from '@/lib/payments/whatsapp-pay/requests';
import { globalSearch } from '@/lib/search/global';
import { encrypt } from '@/lib/whatsapp/encryption';
import { editOrder, ensureBalanceLink, previewOrderEdit } from './order-edits';
import { exportOrdersCsv } from './order-export';
import { cancelAndRefund, recordDelivery, recordDispatch, recordFeedback, transitionOrder } from './order-lifecycle';
import { getOrder, listOrders, updateOrder } from './orders';
import { createReturn } from './returns';
import { listOrdersTx } from './shop-customer';
import { salesReport, stockValueReport, taxReport } from './shop-reports';
import { refundToStoreCredit } from './store-credit';
import { requestOrderTaxInvoice, setOrderBuyerTax } from './tax-invoice-orders';

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const asA = { accountId: A, userId: ownerA, role: 'owner' as const };
const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
const seed = String(Date.now()).slice(-8);
const shopA = `so-a-${seed}.myshopify.com`;
const DIMS = { length_cm: 20, breadth_cm: 15, height_cm: 10, weight_grams: 500 };
const phone = { shopify: `+9197${seed}`, woo: `+9196${seed}`, own: `+9195${seed}` };
const shopifyId = Number(`${seed}01`), wooId = Number(`${seed}02`);
let owner: pg.Client;
let hook = 0;
let shopifyOrder = '', wooOrder = '', ownOrder = '';
let storeA = { id: '', secret: '' }, storeB = '';
const fetchMock = vi.fn<typeof fetch>(async () => { throw new Error('nothing may be called'); });

const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
const runJob = (eventId: string) => withJobScope({ accountId: A, role: 'owner' }, () => handleEventDispatchJob(A, { eventId }));
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args)).rows[0];
const code = (work: Promise<unknown>) => work.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e));

async function shopify(id: number, name: string, over: Record<string, unknown> = {}) {
  return processShopifyWebhook({ topic: 'orders/create', shop: shopA, webhookId: `so-${seed}-${++hook}`, body: {
    id, name, currency: 'INR', total_price: '500.00', subtotal_price: '500.00', financial_status: 'paid', phone: phone.shopify,
    customer: { id: id * 10, first_name: 'Asha' }, line_items: [{ title: 'Neem soap', sku: 'NEEM', quantity: 2, price: '250.00' }],
    updated_at: new Date().toISOString(), ...over,
  } });
}
async function woo(id: number, number: string) {
  const raw = JSON.stringify({ id, number, status: 'processing', currency: 'INR', total: '300.00', date_modified_gmt: '2026-11-02T10:00:00',
    date_paid_gmt: new Date().toISOString().slice(0, 19), billing: { first_name: 'Ravi', phone: phone.woo, country: 'IN' },
    line_items: [{ name: 'Tulsi', quantity: 3, subtotal: '300.00', total: '300.00' }] });
  return processWooWebhook({ storeId: storeA.id, rawBody: raw, headers: new Headers({
    'x-wc-webhook-topic': 'order.created', 'x-wc-webhook-delivery-id': `${seed}${++hook}`,
    'x-wc-webhook-signature': createHmac('sha256', storeA.secret).update(raw).digest('base64'),
  }) });
}
/** Everything a refused action could have written. */
async function snapshot(id: string) {
  const tables = ['order_events', 'order_returns', 'order_shipments', 'payment_links', 'whatsapp_pay_requests', 'customer_payments', 'customer_refunds'];
  const counts: Record<string, number> = {};
  for (const t of tables) counts[t] = (await one(`SELECT count(*)::int AS n FROM ${t} WHERE account_id=$1 AND order_id=$2`, [A, id])).n;
  for (const t of ['outbound_intents', 'inventory_movements', 'stock_reservations', 'commerce_documents', 'audit_logs'])
    counts[t] = (await one(`SELECT count(*)::int AS n FROM ${t} WHERE account_id=$1`, [A])).n;
  counts.jobs = (await one('SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1', [A])).n;
  return { order: await one('SELECT * FROM orders WHERE id=$1', [id]), items: (await q('SELECT * FROM order_items WHERE order_id=$1 ORDER BY id', [id])).rows, counts };
}

describe.skipIf(!db)('store orders for staff on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    if (!/test/i.test((await one('SELECT current_database() AS name')).name)) throw new Error('Requires an isolated test database');
    process.env.EXTERNAL_ORDERS_ENABLED = 'true';
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'SO', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, agentA, viewerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'SO A',$2),($3,'SO B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($1,$4,'viewer'),($5,$6,'owner')", [A, ownerA, agentA, viewerA, B, ownerB]);
    await withTenant(asA, (tx) => saveShopifyStore(tx, A, { shop: shopA, accessToken: 'test-only', scopes: ['read_orders'] }));
    const made = await withTenant(asA, (tx) => createWooStore(tx, A, { storeUrl: `https://so-a-${seed}.example.com` }));
    storeA = { id: made.store.id, secret: made.webhookSecret };
    storeB = (await withTenant(asB, (tx) => createWooStore(tx, B, { storeUrl: `https://so-b-${seed}.example.com` }))).store.id;
    await q("INSERT INTO courier_connections(account_id,provider,api_email,pickup_location,default_length_cm,default_breadth_cm,default_height_cm,default_weight_grams) VALUES($1,'shiprocket','api@example.invalid','Primary',20,15,10,500)", [A]);
    await withTenant(asA, (tx) => savePaymentProvider(tx, A, { keyId: 'rzp_test_Store1234567', keySecret: 'test-only-secret' }));

    expect(await shopify(shopifyId, '#1001')).toBe('recorded');
    await woo(wooId, '2002');
    shopifyOrder = (await one('SELECT id FROM orders WHERE account_id=$1 AND external_id=$2', [A, String(shopifyId)])).id;
    wooOrder = (await one('SELECT id FROM orders WHERE account_id=$1 AND external_id=$2', [A, `${storeA.id}:${wooId}`])).id;
    const contact = (await one("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Meera',$3) RETURNING id", [A, ownerA, phone.own])).id;
    ownOrder = (await one(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor,tax_minor,tax_inclusive,status,priced_at,paid_at,amount_paid_minor,payment_method)
      VALUES($1,'storefront',$2,'INR',20000,20000,0,true,'paid',now(),now(),20000,'online') RETURNING id`, [A, contact])).id;
    await q("INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency,tax_rate_bps,tax_minor,line_total_minor) VALUES($1,$2,'Balm',1,20000,'INR',0,0,20000)", [A, ownOrder]);
    vi.stubGlobal('fetch', fetchMock);
  });
  beforeEach(() => {
    process.env.EXTERNAL_ORDERS_ENABLED = 'true';
    fetchMock.mockClear();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.EXTERNAL_ORDERS_ENABLED;
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2', [`shopify:so-${seed}-%`, `woocommerce:${storeA.id}:%`]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, agentA, viewerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('lists, filters and searches by the number the store shows, and never returns the store id', async () => {
    const idsOf = async (filters: Parameters<typeof listOrders>[1]) => (await listOrders(asA, filters)).orders.map((o) => o.id).sort();
    expect(await idsOf({})).toEqual([shopifyOrder, wooOrder, ownOrder].sort());
    expect(await idsOf({ source: 'shopify' })).toEqual([shopifyOrder]);
    for (const term of ['1001', '#1001']) expect(await idsOf({ q: term }), term).toEqual([shopifyOrder]);
    expect(await idsOf({ q: '2002' })).toEqual([wooOrder]);
    // The store id in a WooCommerce external_id is not searchable, so it never matches every order of the store.
    expect(await idsOf({ q: storeA.id.slice(0, 8) })).toEqual([]);
    const listed = await listOrders(asA, {});
    expect(listed.orders.find((o) => o.id === shopifyOrder)).toMatchObject({ source: 'shopify', external_number: '#1001' });
    expect(JSON.stringify(listed)).not.toContain('external_store_id');
    const { csv } = await exportOrdersCsv(asA, { source: 'woocommerce' });
    expect(csv).toContain('"#2002"');
    expect(csv).not.toContain(storeA.id);
  });

  it('opens a store order read-only with a link to its own store', async () => {
    expect(await getOrder(asA, shopifyOrder)).toMatchObject({ read_only: true, external_status: 'paid', store_url: `https://${shopA}/admin/orders/${shopifyId}` });
    expect(await getOrder(asA, wooOrder)).toMatchObject({ read_only: true, store_url: `https://so-a-${seed}.example.com/wp-admin/post.php?post=${wooId}&action=edit` });
    expect(await getOrder(asA, ownOrder)).toMatchObject({ read_only: false, store_url: null });
  });

  it('keeps another workspace out, even when the order names its store', async () => {
    for (const id of [shopifyOrder, wooOrder]) expect(await code(getOrder(asB, id))).toBe('not_found');
    expect((await listOrders(asB, { q: '1001' })).orders).toEqual([]);
    expect((await globalSearch(asB, { q: '1001' })).orders).toEqual([]);
    expect(await code(recordDispatch(asB, shopifyOrder))).toBe('not_found');
    await q('UPDATE orders SET external_store_id=$2 WHERE id=$1', [wooOrder, storeB]);
    try {
      expect((await getOrder(asA, wooOrder)).store_url).toBeNull();
    } finally {
      await q('UPDATE orders SET external_store_id=$2 WHERE id=$1', [wooOrder, storeA.id]);
    }
  });

  it('refuses every staff action on a store order, writes nothing and calls nobody', async () => {
    vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
    const config = (await one("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,'connected',true) RETURNING id",
      [A, ownerA, `75${seed}`, `76${seed}`, encrypt('test-only-token')])).id;
    await q(`INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,importer_name,importer_address,verified_status)
      VALUES($1,$2,true,'so-razorpay','digital-goods','SO Traders',$3,'active')`, [A, config, JSON.stringify({ address_line1: '1 Road', city: 'Pune', country_code: 'IN', postal_code: '411001' })]);

    for (const id of [shopifyOrder, wooOrder]) {
      const { contact_id } = await one('SELECT contact_id FROM orders WHERE id=$1', [id]);
      const conversation = (await one("INSERT INTO conversations(account_id,user_id,contact_id,status,whatsapp_config_id) VALUES($1,$2,$3,'open',$4) RETURNING id", [A, ownerA, contact_id, config])).id;
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)", [A, conversation, `wamid.so.${seed}.${id.slice(0, 8)}`]);
      // As if a payment of it had been taken here: the refund paths refuse the order itself, not only a missing payment.
      const payment = (await one(`INSERT INTO customer_payments(account_id,source,provider_payment_id,order_id,amount_minor,currency,status,settlement,captured_at)
        VALUES($1,'razorpay',$2,$3,10000,'INR','captured','settled',now()) RETURNING id`, [A, `pay_so${id.slice(0, 8)}`, id])).id;
      const item = (await one('SELECT id FROM order_items WHERE order_id=$1', [id])).id;
      const lines = [{ variantId: randomUUID(), qty: 1 }];
      const before = await snapshot(id);

      const actions: Record<string, () => Promise<unknown>> = {
        status: () => updateOrder(asA, id, { status: 'cancelled' }),
        statusAndNote: () => updateOrder(asA, id, { status: 'fulfilled', note: 'x' }),
        transition: () => transitionOrder(asA, id, { from: before.order.status, to: 'cancelled' }),
        dispatch: () => recordDispatch(asA, id),
        deliver: () => recordDelivery(asA, id),
        feedback: () => recordFeedback(asA, id, 5),
        cancelAndRefund: () => cancelAndRefund(asA, id, { refundedOutside: true }),
        previewEdit: () => previewOrderEdit(asA, id, { expectedVersion: 0, lines }),
        edit: () => editOrder(asA, id, { expectedVersion: 0, lines, reason: 'x', clientRequestId: randomUUID(), refundedOutside: false }),
        balanceLink: () => ensureBalanceLink(asA, id, randomUUID()),
        returns: () => createReturn(asA, id, { items: [{ order_item_id: item, qty: 1 }] }),
        buyerTax: () => setOrderBuyerTax(asA, id, { gstin: '27AAPFU0939F1ZV', legal_name: 'Acme' }),
        taxInvoice: () => requestOrderTaxInvoice(asA, id),
        offlinePayment: () => recordOfflinePayment(asA, id, { amount: '100.00', method: 'cash', clientRequestId: randomUUID() }),
        paymentLink: () => createPaymentLinkRecord({ accountId: A, actor: { kind: 'agent', userId: ownerA, role: 'owner' }, amountMinor: 10000, currency: 'INR',
          orderId: id, referenceId: `so_${randomUUID().replace(/-/g, '')}` }),
        whatsappPay: () => createWhatsAppPayRequest({ manual: false, accountId: A, conversationId: conversation, amountMinor: 10000, message: 'Pay',
          system: { referenceId: `wp_${randomUUID().replace(/-/g, '')}`, orderId: id } } as Parameters<typeof createWhatsAppPayRequest>[0]),
        refund: () => requestRefund(asA, { paymentId: payment, amountMinor: 100, reason: 'customer_request' as never, restock: false }),
        storeCredit: () => refundToStoreCredit(asA, { paymentId: payment, amountMinor: 100, reason: 'customer_request' as never, clientRequestId: randomUUID() }),
        shipment: () => requestShipment(asA, id, DIMS),
      };
      const answers: Record<string, string> = {};
      for (const [name, run] of Object.entries(actions)) answers[name] = await code(run());
      expect(answers).toEqual(Object.fromEntries(Object.keys(actions).map((name) => [name, 'external_readonly'])));
      expect(JSON.stringify(await bulkCreateShipments(asA, [id]))).toContain('external_readonly');
      expect(await snapshot(id)).toEqual(before);

      // The team's own tags and note stay editable.
      expect(await updateOrder(asA, id, { note: 'Called', tags: ['vip'] })).toMatchObject({ note: 'Called', tags: ['vip'], status: before.order.status });
      await q('DELETE FROM customer_payments WHERE id=$1', [payment]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('counts store sales per source and leaves GST and stock value alone', async () => {
    const range = parseRange({ preset: '30d' }, 'UTC');
    const read = () => withTenant(asA, async (tx) => ({
      sales: await salesReport(tx, A, range), stats: await commerceStats(tx, A, range), tax: await taxReport(tx, A, range), stock: await stockValueReport(tx, A),
    }));
    const { sales, stats, tax, stock } = await read();
    expect(Object.fromEntries(sales.byChannel.map((c) => [c.channel, [c.orders, c.netMinor]]))).toEqual({ shopify: [1, 50000], woocommerce: [1, 30000], storefront: [1, 20000] });
    expect(sales.byDay.reduce((n, d) => n + d.netMinor, 0)).toBe(100000);
    expect(JSON.stringify(stats)).toContain('"netMerchandiseMinor":100000');
    await q("UPDATE orders SET paid_at=paid_at - interval '90 days' WHERE id = ANY($1::uuid[])", [[shopifyOrder, wooOrder]]);
    const without = await read();
    await q("UPDATE orders SET paid_at=paid_at + interval '90 days' WHERE id = ANY($1::uuid[])", [[shopifyOrder, wooOrder]]);
    expect(without.sales.byChannel.map((c) => c.channel)).toEqual(['storefront']);
    expect([without.tax, without.stock]).toEqual([tax, stock]);
  });

  it('shows it in the chat panel and in search to agents only, and never to the buyer in the Bodhinox shop', async () => {
    const { contact_id } = await one('SELECT contact_id FROM orders WHERE id=$1', [shopifyOrder]);
    const agent: TenantContext = { accountId: A, userId: agentA, role: 'agent' }, viewer: TenantContext = { accountId: A, userId: viewerA, role: 'viewer' };
    expect((await contactCommerceSummary(agent, contact_id))?.orders?.items).toEqual([expect.objectContaining({ id: shopifyOrder, source: 'shopify', external_number: '#1001' })]);
    expect((await globalSearch(agent, { q: '#1001' })).orders).toEqual([expect.objectContaining({ id: shopifyOrder, title: '#1001' })]);
    expect((await globalSearch(agent, { q: '2002' })).orders.map((o) => o.title)).toEqual(['#2002']);
    expect((await globalSearch(viewer, { q: '1001' })).orders).toEqual([]);
    expect((await withTenant({ accountId: A, role: 'owner' }, (tx) => listOrdersTx(tx, { accountId: A, contactId: contact_id } as Parameters<typeof listOrdersTx>[1], 1),
      getWorkerPrisma())).orders).toEqual([]);
  });

  it('starts only the flow and rule that name the store, once, and nothing while the switch is off', async () => {
    const flow = async (config: object) => {
      const id = (await one(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,entry_node_id)
        VALUES($1,$2,'Store','order_created',$3,'whatsapp','start') RETURNING id`, [A, ownerA, JSON.stringify(config)])).id as string;
      const version = (await one(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,'order_created',$3,'start','{}','whatsapp',$4,$5) RETURNING id`, [A, id, JSON.stringify(config), JSON.stringify([
        { node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } }, { node_key: 'done', node_type: 'end', config: {} }]), ownerA])).id;
      await q("UPDATE flows SET published_version_id=$1, status='active' WHERE id=$2", [version, id]);
      return id;
    };
    const rule = async (config: object) => (await one(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,'Store','order_created',$3,true,'whatsapp') RETURNING id`, [A, ownerA, JSON.stringify(config)])).id as string;
    const tag = (await one("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,'from shopify') RETURNING id", [A, ownerA])).id;
    const named = await flow({ source: 'shopify' }), any = await flow({});
    const rules = { shopify: await rule({ source: 'shopify' }), woo: await rule({ source: 'woocommerce' }), any: await rule({}) };
    for (const id of Object.values(rules))
      await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'add_tag',$3,0)", [A, id, JSON.stringify({ tag_id: tag })]);
    const ran = async () => ({
      named: (await q('SELECT vars FROM flow_runs WHERE flow_id=$1', [named])).rows, any: (await q('SELECT 1 FROM flow_runs WHERE flow_id=$1', [any])).rowCount,
      rules: await Promise.all([rules.shopify, rules.woo, rules.any].map(async (id) => (await one('SELECT count(*)::int AS n FROM automation_logs WHERE automation_id=$1', [id])).n)),
    });
    // The same buyer orders again: first processed while the switch is off, then another order while it is on.
    const order = async (id: number, name: string) => {
      await shopify(id, name);
      return (await one("SELECT d.id FROM domain_events d JOIN orders o ON o.id=d.subject_id WHERE o.account_id=$1 AND o.external_id=$2 AND d.type='order.created'", [A, String(id)])).id as string;
    };
    const first = await order(shopifyId + 10, '#1010');
    process.env.EXTERNAL_ORDERS_ENABLED = '';
    await runJob(first);
    expect(await ran()).toEqual({ named: [], any: 0, rules: [0, 0, 0] });

    process.env.EXTERNAL_ORDERS_ENABLED = 'true';
    const second = await order(shopifyId + 11, '#1011');
    await runJob(second);
    await runJob(second);
    const after = await ran();
    expect(after).toMatchObject({ any: 0, rules: [1, 0, 0] });
    expect(after.named).toEqual([{ vars: expect.objectContaining({ event_source: 'shopify', event_order_number: '#1011' }) }]);
    const intents = (await q('SELECT idempotency_key AS key FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [A, `%domain-event:${second}:%`])).rows;
    expect(new Set(intents.map((r) => r.key)).size).toBe(intents.length);
  });

  it('keeps the order but drops the link once the store is disconnected', async () => {
    await q('DELETE FROM woocommerce_stores WHERE id=$1', [storeA.id]);
    expect(await getOrder(asA, wooOrder)).toMatchObject({ read_only: true, store_url: null });
  });
});
