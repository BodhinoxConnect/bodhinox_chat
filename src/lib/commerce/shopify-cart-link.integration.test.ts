import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { processShopifyWebhook, redactShopifyCustomer, redactShopifyShop } from '@/lib/integrations/shopify/webhooks';
import { withJobScope } from '@/lib/jobs/scope';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { flowOrderDue } from '@/lib/flows/engine/commerce';
import { handleLinkReminderJob, schedulePaymentReminders } from '@/lib/payments/link-reminders';
import { createPaymentLinkRecord } from '@/lib/payments/links';
import { settlePaymentTx } from '@/lib/payments/settle';
import { createWhatsAppPayRequest } from '@/lib/payments/whatsapp-pay/requests';
import { contactCommerceSummary } from '@/lib/contacts/commerce-summary';
import { encrypt } from '@/lib/whatsapp/encryption';
import { sendTextMessage } from '@/lib/whatsapp/meta-api';
import { prepareWhatsAppOrderJob } from './checkout';
import { exportOrdersCsv } from './order-export';
import { getOrder, listOrders, recordWhatsAppOrder, updateOrder } from './orders';
import { listOrdersTx, loadOrderDetailTx } from './shop-customer';
import { listShopCustomers, parseCustomerQuery } from './shop-customers';
import { getStoreSettings, parseStoreSettings, saveStoreSettings } from './store-settings';
import { latestOrderId } from './storefront';

// Backlog 340 on PostgreSQL, WhatsApp and Shopify mocked: a WhatsApp cart gets one link, to the Bodhinox checkout or to the same cart in the
// store, never both; all products or no link; and the store order that comes back closes that cart and nothing else.
vi.mock('@/lib/automations/meta-send', async (actual) => ({ ...(await actual<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: vi.fn() }));
vi.mock('@/lib/whatsapp/meta-api', async (actual) => ({ ...(await actual<typeof import('@/lib/whatsapp/meta-api')>()), sendTextMessage: vi.fn() }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const seed = String(Date.now()).slice(-8);
const shop = `cart-${seed}.myshopify.com`, oldShop = `old-${seed}.myshopify.com`;
interface Space { account: string; owner: string; agent: string; contact: string; other: string; chat: string; config: string; phone: string }
const space = (n: number): Space => ({ account: randomUUID(), owner: randomUUID(), agent: randomUUID(), contact: randomUUID(), other: randomUUID(),
  chat: randomUUID(), config: randomUUID(), phone: `9198${seed}${n}` });
const A = space(1), B = space(2);
const admin: TenantContext & { userId: string } = { accountId: A.account, userId: A.owner, role: 'owner' };
let db: pg.Client;
let hook = 0;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const worker = <T,>(accountId: string, fn: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

/** The store's answer per variant id; a variant that is not here does not exist there. */
const variant = (over: Record<string, unknown> = {}, product: Record<string, unknown> = {}) => ({ availableForSale: true, inventoryPolicy: 'DENY', sellableOnlineQuantity: 5,
  inventoryItem: { tracked: true }, product: { status: 'ACTIVE', requiresSellingPlan: false, onlineStoreUrl: 'https://shop.example.test/p', ...product }, ...over });
let stock: Record<string, ReturnType<typeof variant>> = {};
let shopify: 'up' | 'down' | 'denied' = 'up';
const graphql = vi.fn(async (_url: string, init: { body: string }) => {
  if (shopify === 'down') return new Response('', { status: 503 });
  if (shopify === 'denied') return new Response('', { status: 401 });
  const { ids } = JSON.parse(init.body).variables as { ids: string[] };
  return Response.json({ data: { nodes: ids.map((id) => { const v = stock[id.split('/').pop()!]; return v ? { id, ...v } : null; }) } });
});

const setCheckout = (value: string, s = A) => q('UPDATE commerce_settings SET whatsapp_cart_checkout=$2 WHERE account_id=$1', [s.account, value]);
async function cart(items: Array<[string, number]> = [['TEA', 2]], over: { s?: Space; contact?: string; chat?: string } = {}) {
  const s = over.s ?? A, orderId = randomUUID();
  await worker(s.account, (tx) => recordWhatsAppOrder(tx, {
    accountId: s.account, orderId, metaMessageId: `wamid.${randomUUID()}`, contactId: over.contact ?? s.contact, conversationId: over.chat ?? s.chat, whatsappConfigId: s.config,
    order: { catalog_id: null, currency: 'INR', subtotal_minor: 100, note: null, items: items.map(([retailer_id, quantity]) => ({ retailer_id, name: null, quantity, unit_price_minor: 100 })) },
  }));
  return orderId;
}
const jobs = (orderId: string) => q('SELECT id FROM jobs WHERE dedupe_key=$1', [`prep:${orderId}`]);
const run = (orderId: string, attempts = 1, s = A) => prepareWhatsAppOrderJob(s.account, { orderId }, { attempts, maxAttempts: 5 });
const message = async (orderId: string) => (await q("SELECT status, reason FROM order_messages WHERE order_id=$1 AND kind='checkout_link'", [orderId]))[0] ?? null;
const row = async (orderId: string) => (await q<{ cart_checkout: string | null; finished_order_id: string | null; finished_at: Date | null; status: string; paid_at: Date | null }>(
  'SELECT cart_checkout, finished_order_id, finished_at, status, paid_at FROM orders WHERE id=$1', [orderId]))[0];
const texts = () => vi.mocked(sendTextMessage).mock.calls.map((c) => c[0].text);
const shopifyLink = (orderId: string, items = '4001:2') => `https://${shop}/cart/${items}?attributes%5Bbodhinox_order%5D=${orderId}`;

/** A Shopify order delivery; gives our id of the saved order. */
async function storeOrder(id: number, attributes: unknown, over: Record<string, unknown> = {}, phone = A.phone) {
  await processShopifyWebhook({ topic: 'orders/create', shop, webhookId: `cart-${seed}-${++hook}`, body: { id, name: `#${id}`, currency: 'INR', total_price: '500.00',
    phone: `+${phone}`, customer: { id: 900 + id, first_name: 'Asha' }, note_attributes: attributes, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...over } });
  return (await q<{ id: string }>("SELECT id::text AS id FROM orders WHERE account_id=$1 AND source='shopify' AND external_id=$2", [A.account, String(id)]))[0]?.id ?? null;
}
const ref = (orderId: string) => [{ name: 'gift', value: 'no' }, { name: 'bodhinox_order', value: orderId }];
/** A cart that was given its Shopify link. */
async function linkedCart(over: Parameters<typeof cart>[1] = {}) {
  const orderId = await cart([['TEA', 1]], over);
  await run(orderId, 1, over.s);
  expect(await row(orderId)).toMatchObject({ cart_checkout: 'shopify', finished_at: null });
  return orderId;
}

const KEY = 'rzp_test_SHOP';
/** A payment link of the cart that the customer can pay (100 paise, what the cart says it costs). */
async function payLink(orderId: string, status = 'created') {
  const id = randomUUID();
  await q(`INSERT INTO payment_links(provider,id,account_id,reference_id,provider_link_id,provider_key_id,short_url,amount_minor,currency,status,order_id,contact_id,conversation_id,created_at)
    VALUES('razorpay',$1,$2,$3,$4,$5,$6,100,'INR',$7,$8,$9,$10,now()-interval '3 hours')`,
  [id, A.account, `ct_${id.replaceAll('-', '')}`, `plink_${id.slice(0, 8)}`, KEY, `https://rzp.io/i/${id.slice(0, 8)}`, status, orderId, A.contact, A.chat]);
  return id;
}
async function payRequest(orderId: string, status = 'sent') {
  const id = randomUUID();
  await q(`INSERT INTO whatsapp_pay_requests(id,account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,items,body_text,status,sent_at,order_id,contact_id,conversation_id)
    VALUES($1,$2,$3,$4,'razorpay','physical-goods','INR',100,100,'[{"name":"x","amount_minor":100,"quantity":1}]','x',$5,now(),$6,$7,$8)`,
  [id, A.account, `wp_${id.replaceAll('-', '')}`, A.config, status, orderId, A.contact, A.chat]);
  return id;
}
/** The provider's proven payment of a link or request, settled. */
const settle = (of: { link?: string; request?: string }) => worker(A.account, (tx) => settlePaymentTx(tx, { accountId: A.account, paymentLinkId: of.link ?? null, whatsappPayRequestId: of.request ?? null,
  providerPaymentId: `pay_${randomUUID().replaceAll('-', '').slice(0, 14)}`, providerKeyId: KEY, providerAccountId: null, amountMinor: 100, currency: 'INR', status: 'captured', method: 'upi', capturedAt: new Date() }));
const makeLink = (orderId: string) => createPaymentLinkRecord({ accountId: A.account, actor: { kind: 'bot' }, amountMinor: 100, currency: 'INR', orderId, referenceId: `cart-test-${randomUUID().slice(0, 20)}` });
const linksOf = (orderId: string) => q('SELECT id FROM payment_links WHERE order_id=$1', [orderId]);
/** Runs `other` while an open transaction holds the cart, and commits that once `other` waits for it. */
async function whileHeld<T>(hold: (client: pg.Client) => Promise<unknown>, other: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  const client = new pg.Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    await hold(client);
    const pid = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
    const result = Promise.allSettled([other()]);
    await vi.waitFor(async () => { if (!(await q('SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))', [pid])).length) throw new Error('nobody waits'); }, { timeout: 20_000, interval: 50 });
    await client.query('COMMIT');
    return (await result)[0];
  } finally {
    await client.end();
  }
}

async function addSpace(s: Space) {
  await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Cart test', 'test-only-hash' FROM unnest($1::uuid[]) x", [[s.owner, s.agent]]);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Cart link',$2)", [s.account, s.owner]);
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent')", [s.account, s.owner, s.agent]);
  await q("INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default) VALUES($1,$2,$3,$4,$5,$6,'connected',true)",
    [s.config, s.account, s.owner, `p${s.phone}`, `w${s.phone}`, encrypt('test-only-token')]);
  await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$3,$4,'Buyer',$5),($2,$3,$4,'Someone else',$6)", [s.contact, s.other, s.account, s.owner, s.phone, `${s.phone}77`]);
  await addChat(s, s.chat, s.contact);
  await q(`INSERT INTO message_templates(account_id,user_id,name,body_text,status,category,language) VALUES($1,$2,'cart_link','Finish here {{1}} order {{2}}','APPROVED','Utility','en')`, [s.account, s.owner]);
  await q("INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled) VALUES($1,'INR',true,1800,true)", [s.account]);
}
async function addChat(s: Space, id: string, contact: string, hoursAgo = 0) {
  await q('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5)', [id, s.account, s.owner, contact, s.config]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','cart',$3,now()-$4::int*interval '1 hour')",
    [s.account, id, `wamid.in.${randomUUID()}`, hoursAgo]);
}
/** Our variant, and which variant of which store it came from. */
async function addProduct(sku: string, name: string, sources: Array<{ sync: string; variant: string; gone?: boolean }>) {
  const product = randomUUID(), id = randomUUID();
  await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,$3,'published',now())", [product, A.account, name]);
  await q('INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,$4,20000)', [id, A.account, product, sku]);
  for (const s of sources) await q('INSERT INTO shop_variant_sources(account_id,sync_id,source_product_id,source_variant_id,variant_id,gone_at) VALUES($1,$2,$3,$4,$5,CASE WHEN $6 THEN now() END)',
    [A.account, s.sync, `9${s.variant}`, s.variant, id, s.gone ?? false]);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('WhatsApp carts finished in Shopify, on PostgreSQL', { timeout: 180_000 }, () => {
  const store = randomUUID(), oldStore = randomUUID(), sync = randomUUID(), oldSync = randomUUID();
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    for (const s of [A, B]) await addSpace(s);
    await q(`INSERT INTO shopify_stores(id,account_id,shop_domain,access_token_enc,scopes,uninstalled_at) VALUES($1,$3,$4,$6,'read_products,read_orders',NULL),($2,$3,$5,NULL,'',now())`,
      [store, oldStore, A.account, shop, oldShop, encrypt('test-only-token')]);
    await q("INSERT INTO payment_providers(account_id,provider,mode,key_id,key_secret_enc) VALUES($1,'razorpay','test','rzp_test_SHOP',$2)", [A.account, encrypt('test-only-secret')]);
    await q('INSERT INTO shop_product_sync(id,account_id,shopify_store_id,turned_on_by) VALUES($1,$2,$3,$4)', [sync, A.account, store, A.owner]);
    // The store that was connected before: its rows stay, its sync is off.
    await q("INSERT INTO shop_product_sync(id,account_id,shopify_store_id,turned_on_by,status) VALUES($1,$2,$3,$4,'off')", [oldSync, A.account, oldStore, A.owner]);
    await addProduct('TEA', 'Green tea', [{ sync: oldSync, variant: '3001' }, { sync, variant: '4001' }]);
    await addProduct('OIL', 'Hair oil', [{ sync, variant: '4002' }]);
    await addProduct('OLD', 'Old soap', [{ sync: oldSync, variant: '3002' }]);
    await addProduct('GONE', 'Gone cream', [{ sync, variant: '4003', gone: true }]);
    await addProduct('OWN', 'Own candle', []);
  });
  beforeEach(async () => {
    vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', 'true');
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    vi.stubGlobal('fetch', graphql);
    shopify = 'up';
    stock = { 4001: variant(), 4002: variant({ inventoryPolicy: 'CONTINUE', sellableOnlineQuantity: 0 }), 4003: variant() };
    vi.mocked(sendTextMessage).mockReset().mockImplementation(async () => ({ messageId: `wamid.out.${randomUUID()}` }));
    vi.mocked(engineSendTemplate).mockReset().mockImplementation(async () => ({ whatsapp_message_id: `wamid.out.${randomUUID()}` }));
    graphql.mockClear();
    await setCheckout('shopify');
    await q("UPDATE commerce_settings SET checkout_enabled=true, checkout_template_name=NULL, checkout_template_language=NULL WHERE account_id=$1", [A.account]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A.account, B.account]]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:cart-${seed}-%`]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A.account, B.account]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[A.owner, A.agent, B.owner, B.agent]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  describe('which link', () => {
    it('with the switch off nothing changes, whatever the setting says', async () => {
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '1');
      const orderId = await cart();
      expect(await jobs(orderId)).toHaveLength(1);
      await run(orderId);
      expect(texts()).toHaveLength(1);
      expect(texts()[0]).toContain('/shop/');
      expect(texts()[0]).not.toContain(shop);
      expect(graphql).not.toHaveBeenCalled();
      expect(await row(orderId)).toMatchObject({ cart_checkout: null });
      await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [A.account]);
      expect(await jobs(await cart())).toHaveLength(0);
    });

    it('sends one link to the same cart in the store, also while the checkout here is off, and says who shows the price', async () => {
      await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [A.account]);
      const orderId = await cart([['TEA', 2], ['OIL', 7], ['TEA', 1]]);
      expect(await jobs(orderId)).toHaveLength(1);
      await run(orderId);
      await run(orderId, 2);
      expect(texts()).toHaveLength(1);
      // Lines are read by their id, so the products come in either order.
      expect([shopifyLink(orderId, '4001:3,4002:7'), shopifyLink(orderId, '4002:7,4001:3')]).toContain(texts()[0].match(/https:\S+/)?.[0]);
      expect(texts()[0]).toContain('The shop shows the final price');
      expect(await message(orderId)).toEqual({ status: 'sent', reason: null });
      expect(await q('SELECT id FROM storefront_sessions WHERE order_id=$1', [orderId])).toHaveLength(0);
      expect(graphql.mock.calls[0][0]).toContain(`https://${shop}/admin/api/`);
    });

    it('with "nothing" sends no link', async () => {
      await setCheckout('none');
      const orderId = await cart();
      expect(await jobs(orderId)).toHaveLength(0);
      await run(orderId);
      expect(await message(orderId)).toEqual({ status: 'skipped', reason: 'no_cart_link' });
      expect(sendTextMessage).not.toHaveBeenCalled();
    });

    it('a setting changed between two attempts never changes the link', async () => {
      const orderId = await cart();
      shopify = 'down';
      await expect(run(orderId)).rejects.toThrow('did not answer');
      expect(await message(orderId)).toBeNull();
      await setCheckout('bodhinox');
      shopify = 'up';
      await run(orderId, 2);
      expect(texts()).toEqual([expect.stringContaining(shopifyLink(orderId))]);
      // The other way round, with a session made before the switch was on.
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '');
      const before = await cart();
      vi.mocked(sendTextMessage).mockRejectedValueOnce(new Error('connection reset'));
      await expect(run(before)).rejects.toThrow();
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', 'true');
      await setCheckout('shopify');
      await q("UPDATE outbound_intents SET idempotency_key=idempotency_key || '#gone' WHERE idempotency_key=$1", [`${A.account}:order:${before}:checkout_link`]);
      await run(before, 2);
      expect(texts().at(-1)).toContain('/shop/');
      expect(await row(before)).toMatchObject({ cart_checkout: 'bodhinox' });
    });

    it('a cart fixed on Shopify gets no other link when the switch is turned off', async () => {
      const orderId = await cart();
      shopify = 'down';
      await expect(run(orderId)).rejects.toThrow();
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '');
      await run(orderId, 2);
      expect(await message(orderId)).toEqual({ status: 'skipped', reason: 'shopify_link_off' });
      expect(sendTextMessage).not.toHaveBeenCalled();
    });

    it('two workers send it once', async () => {
      const orderId = await cart();
      await Promise.allSettled([run(orderId), run(orderId), run(orderId)]);
      expect(texts()).toHaveLength(1);
    });

    it('an unclear send waits for the team; "send again" gives the same link, also after the setting changed', async () => {
      const orderId = await cart();
      vi.mocked(sendTextMessage).mockRejectedValueOnce(new Error('connection reset'));
      await expect(run(orderId)).rejects.toThrow();
      expect((await message(orderId))?.status).toBe('outcome_unknown');
      await run(orderId, 2).catch(() => {});
      expect(sendTextMessage).toHaveBeenCalledTimes(1);
      await setCheckout('bodhinox');
      const [intent] = await q<{ id: string }>('SELECT id::text AS id FROM outbound_intents WHERE idempotency_key=$1', [`${A.account}:order:${orderId}:checkout_link`]);
      await q("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [`prep:${orderId}`]);
      await q('UPDATE outbound_intents SET job_id=(SELECT id FROM jobs WHERE dedupe_key=$2) WHERE id=$1', [intent.id, `prep:${orderId}`]);
      expect(await resolveNeedsReview(admin, intent.id, 'send_again')).toMatchObject({ requeued: true });
      await run(orderId);
      await run(orderId);
      expect(texts()).toHaveLength(2);
      expect(texts()[1]).toBe(texts()[0]);
      expect(texts()[1]).toContain(shopifyLink(orderId));
    });
  });

  describe('all or nothing', () => {
    const refused = async (items: Array<[string, number]>, reason: string, product: string | null) => {
      const orderId = await cart(items);
      await run(orderId, 5);
      await run(orderId, 5);
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(await message(orderId)).toEqual({ status: 'failed', reason });
      const told = await q<{ title: string; body: string; user_id: string }>('SELECT title, body, user_id::text AS user_id FROM notifications WHERE dedupe_key=$1', [`shopify-link-failed:${orderId}`]);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatchObject({ title: 'Could not make the Shopify link', user_id: A.owner });
      if (product) expect(told[0].body).toContain(product);
      const [event] = await q<{ detail: string }>("SELECT detail FROM order_events WHERE order_id=$1 AND kind='shopify_link_failed' LIMIT 1", [orderId]);
      const lines = await q<{ id: string }>('SELECT id::text AS id FROM order_items WHERE order_id=$1 AND retailer_id=$2', [orderId, items.at(-1)![0]]);
      expect(product ? lines.map((l) => `item_${l.id.replaceAll('-', '')}`) : [reason]).toContain(event.detail);
    };

    it('sends no link when one product is not in the connected store', async () => {
      await refused([['TEA', 1], ['OWN', 1]], 'shopify_item_missing', 'Own candle');
      await refused([['TEA', 1], ['UNKNOWN', 1]], 'shopify_item_missing', 'UNKNOWN');
      await refused([['TEA', 1], ['GONE', 1]], 'shopify_item_missing', 'Gone cream');
      // Known only from the store that is no longer connected.
      await refused([['TEA', 1], ['OLD', 1]], 'shopify_item_missing', 'Old soap');
      expect(graphql).not.toHaveBeenCalled();
    });

    it.each([
      ['not for sale', variant({ availableForSale: false })],
      ['too few left', variant({ sellableOnlineQuantity: 1 })],
      ['a draft', variant({}, { status: 'DRAFT' })],
      ['by subscription only', variant({}, { requiresSellingPlan: true })],
      ['not in the online store', variant({}, { onlineStoreUrl: null })],
    ])('sends no link for a product that is %s', async (_why, answer) => {
      stock[4001] = answer;
      await refused([['OIL', 1], ['TEA', 2]], 'shopify_item_unavailable', 'Green tea');
    });

    it('counts a product that is on two lines together, and one the store no longer has as not for sale', async () => {
      await refused([['TEA', 3], ['TEA', 3]], 'shopify_item_unavailable', 'Green tea');
      delete stock[4001];
      await refused([['TEA', 1]], 'shopify_item_unavailable', 'Green tea');
    });

    it('says that the sync is paused or off, or no store is connected, and blames no product', async () => {
      try {
        for (const status of ['paused', 'off']) {
          await q('UPDATE shop_product_sync SET status=$2 WHERE id=$1', [sync, status]);
          await refused([['TEA', 1]], 'shopify_sync_off', null);
        }
        await q('UPDATE shopify_stores SET uninstalled_at=now() WHERE id=$1', [store]);
        await refused([['TEA', 1]], 'shopify_not_connected', null);
      } finally {
        await q('UPDATE shopify_stores SET uninstalled_at=NULL WHERE id=$1', [store]);
        await q("UPDATE shop_product_sync SET status='on' WHERE id=$1", [sync]);
      }
    });

    it('tells the team when the store refuses us or stays silent to the last attempt', async () => {
      shopify = 'denied';
      await refused([['TEA', 1]], 'shopify_not_connected', null);
      shopify = 'down';
      await refused([['TEA', 1]], 'shopify_unreachable', null);
    });
  });

  describe('where it goes', () => {
    it('after 24 hours uses the checkout template, and without one sends nothing', async () => {
      const contact = randomUUID(), chat = randomUUID();
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Late',$4)", [contact, A.account, A.owner, `${A.phone}55`]);
      await addChat(A, chat, contact, 30);
      const first = await cart([['TEA', 1]], { contact, chat });
      await run(first);
      expect((await message(first))?.reason).toBe('no_template');
      await q("UPDATE commerce_settings SET checkout_template_name='cart_link', checkout_template_language='en' WHERE account_id=$1", [A.account]);
      const second = await cart([['TEA', 1]], { contact, chat });
      await run(second);
      await run(second, 2);
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(engineSendTemplate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(vi.mocked(engineSendTemplate).mock.calls[0][0])).toContain(shopifyLink(second, '4001:1'));
    });

    it('a deleted chat: the customer\'s live chat, and none that is being deleted', async () => {
      const contact = randomUUID(), gone = randomUUID(), live = randomUUID();
      await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Moved',$4)", [contact, A.account, A.owner, `${A.phone}66`]);
      await addChat(A, gone, contact);
      const orderId = await cart([['TEA', 1]], { contact, chat: gone });
      await q('DELETE FROM conversations WHERE id=$1', [gone]);
      await addChat(A, live, contact);
      await run(orderId);
      expect(await q("SELECT id FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [live])).toHaveLength(1);
      const next = await cart([['TEA', 1]], { contact, chat: live });
      const [{ cutoff }] = await q<{ cutoff: string }>('SELECT max(arrival_sequence)::text AS cutoff FROM messages WHERE conversation_id=$1', [live]);
      await q("INSERT INTO jobs(type,tenant_id,payload,dedupe_key) VALUES('inbox.chat_delete',$1,$2,$3)",
        [A.account, JSON.stringify({ conversationId: live, action: 'delete', cutoff }), `cart-test-delete:${live}`]);
      await run(next);
      expect(await message(next)).toEqual({ status: 'failed', reason: 'no_conversation' });
      expect(texts()).toHaveLength(1);
    });
  });

  describe('the order that comes back', () => {
    it('closes the cart: shown with the order, no longer open, never paid', async () => {
      const orderId = await linkedCart();
      const counted = async () => (await listShopCustomers(admin, parseCustomerQuery(new URLSearchParams()), false)).customers.find((c) => c.contact.id === A.contact)?.orders;
      const before = await counted();
      expect(before).toBeGreaterThan(0);
      const saved = await storeOrder(1001, ref(orderId), { financial_status: 'paid' });
      expect(await counted()).toBe(before); // the cart and its paid order are one
      expect(await row(orderId)).toMatchObject({ finished_order_id: saved, status: 'new', paid_at: null });
      const shown = await getOrder(admin, orderId);
      expect(shown).toMatchObject({ finished_order: { id: saved, ref: '#1001' }, status: 'new', paid_at: null });
      const ids = async (filters: Parameters<typeof listOrders>[1]) => (await listOrders(admin, { ...filters, ids: [orderId] })).orders.map((o) => o.id);
      expect(await ids({})).toEqual([orderId]);
      expect(await ids({ status: 'new' })).toEqual([]);
      expect(await ids({ payment: 'waiting' })).toEqual([]);
      // Nothing is charged or changed here any more.
      await expect(updateOrder(admin, orderId, { status: 'confirmed' })).rejects.toMatchObject({ code: 'external_readonly' });
      await expect(createPaymentLinkRecord({ accountId: A.account, actor: { kind: 'agent', userId: A.owner, role: 'owner' }, amountMinor: 100, currency: 'INR', orderId,
        referenceId: `cart-test-${randomUUID().slice(0, 20)}` })).rejects.toMatchObject({ code: 'external_readonly' });
      expect(await q('SELECT id FROM payment_links WHERE order_id=$1', [orderId])).toHaveLength(0);
      // A late job sends no link for it, and a later delivery of the same order changes nothing.
      await q("DELETE FROM order_messages WHERE order_id=$1", [orderId]);
      await q("UPDATE outbound_intents SET idempotency_key=idempotency_key || '#gone' WHERE idempotency_key=$1", [`${A.account}:order:${orderId}:checkout_link`]);
      await run(orderId);
      expect(await message(orderId)).toEqual({ status: 'skipped', reason: 'order_not_open' });
      const { finished_at } = await row(orderId);
      await storeOrder(1001, ref(orderId), { updated_at: new Date(Date.now() + 5000).toISOString() });
      expect((await row(orderId)).finished_at).toEqual(finished_at);
      expect(await q("SELECT id FROM order_events WHERE order_id=$1 AND kind='finished_in_store'", [orderId])).toHaveLength(1);
    });

    it('does nothing for a reference that is not an open cart of the same customer here', async () => {
      const mine = await linkedCart();
      const theirs = await cart([['TEA', 1]], { contact: A.other });
      await q("UPDATE orders SET cart_checkout='shopify' WHERE id=$1", [theirs]);
      const foreign = await cart([['TEA', 1]], { s: B });
      await q("UPDATE orders SET cart_checkout='shopify' WHERE id=$1", [foreign]);
      const elsewhere = await cart(); // never got a Shopify link
      const paid = await linkedCart();
      await q('UPDATE orders SET paid_at=now() WHERE id=$1', [paid]);
      const cancelled = await linkedCart();
      await q("UPDATE orders SET status='cancelled' WHERE id=$1", [cancelled]);
      let id = 2000;
      for (const target of [theirs, foreign, elsewhere, paid, cancelled]) {
        expect(await storeOrder(++id, ref(target))).toBeTruthy();
        expect(await row(target)).toMatchObject({ finished_order_id: null, finished_at: null });
      }
      for (const attributes of [undefined, null, 'x', [null], [{ name: 'bodhinox_order' }], [{ name: 'bodhinox_order', value: "' OR 1=1" }], ref(randomUUID()), ref(`${mine} `)])
        expect(await storeOrder(++id, attributes)).toBeTruthy();
      // The customer's own cart, ordered by someone else, or already cancelled in the store.
      await storeOrder(++id, ref(mine), {}, `${A.phone}77`);
      await storeOrder(++id, ref(mine), { cancelled_at: new Date().toISOString() });
      expect(await row(mine)).toMatchObject({ finished_order_id: null, finished_at: null });
    });

    it('one order closes one cart, and a cart is closed once', async () => {
      const first = await linkedCart(), second = await linkedCart();
      const one = await storeOrder(3001, ref(first));
      await storeOrder(3001, ref(second), { updated_at: new Date(Date.now() + 5000).toISOString() });
      expect(await row(second)).toMatchObject({ finished_order_id: null });
      await storeOrder(3002, ref(first));
      expect(await row(first)).toMatchObject({ finished_order_id: one });
      await expect(q('UPDATE orders SET finished_order_id=$2, finished_at=now() WHERE id=$1', [second, one])).rejects.toThrow('orders_finished_order_key');
    });

    it('needs both switches', async () => {
      const orderId = await linkedCart();
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '');
      expect(await storeOrder(4001, ref(orderId))).toBeTruthy();
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', 'true');
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
      expect(await storeOrder(4002, ref(orderId))).toBeNull();
      expect(await row(orderId)).toMatchObject({ finished_order_id: null, finished_at: null });
    });

    it('an erased or redacted store order leaves the cart closed, without its number', async () => {
      const byCustomer = await linkedCart(), byDelete = await linkedCart(), byShop = await linkedCart();
      await storeOrder(5001, ref(byCustomer));
      const deleted = await storeOrder(5002, ref(byDelete));
      await storeOrder(5003, ref(byShop));
      await worker(A.account, (tx) => redactShopifyCustomer(tx, A.account, shop, { customerId: '5901', orderIds: ['5001'] } as never));
      expect(await row(byShop)).toMatchObject({ finished_order_id: expect.any(String) });
      await q('DELETE FROM orders WHERE id=$1', [deleted]);
      await worker(A.account, (tx) => redactShopifyShop(tx, A.account, shop));
      for (const id of [byCustomer, byDelete, byShop]) {
        expect(await row(id)).toMatchObject({ finished_order_id: null, finished_at: expect.any(Date) });
        expect(await getOrder(admin, id)).toMatchObject({ finished_order: null, finished_at: expect.any(String) });
      }
    });
  });

  describe('never two ways to pay for one cart', () => {
    const cancels = async (id: string) => (await q('SELECT id FROM jobs WHERE dedupe_key = ANY($1)', [[`payment-link-cancel:${id}`, `wapay-cancel:${id}`]])).length;
    const exceptions = (orderId: string) => q('SELECT e.kind, e.status, p.status AS payment, p.settlement, p.amount_minor::int AS amount FROM payment_exceptions e JOIN customer_payments p ON p.id=e.payment_id WHERE e.order_id=$1', [orderId]);
    const kept = { kind: 'payment_on_closed_order', status: 'open', payment: 'captured', settlement: 'exception', amount: 100 };

    it('a finished cart: its open link and request are cancelled, and money that still arrives goes to the team', async () => {
      const orderId = await linkedCart();
      const link = await payLink(orderId), request = await payRequest(orderId);
      await storeOrder(6001, ref(orderId));
      expect([await cancels(link), await cancels(request)]).toEqual([1, 1]);
      expect(await settle({ link })).toMatchObject({ kind: 'exception', exception: 'payment_on_closed_order' });
      expect(await settle({ request })).toMatchObject({ kind: 'exception', exception: 'payment_on_closed_order' });
      expect(await exceptions(orderId)).toEqual([kept, kept]);
      expect(await row(orderId)).toMatchObject({ status: 'new', paid_at: null, finished_order_id: expect.any(String) });
      expect(await q("SELECT id FROM order_events WHERE order_id=$1 AND kind='payment_exception'", [orderId])).toHaveLength(2);
    });

    it('a payment and the store order at the same moment: the cart is paid or finished, never both', async () => {
      // The payment holds the cart, the store order waits: paid, and not finished.
      const paidFirst = await linkedCart();
      await whileHeld((c) => c.query("UPDATE orders SET status='paid', paid_at=now(), amount_paid_minor=100 WHERE id=$1", [paidFirst]), () => storeOrder(6101, ref(paidFirst)));
      expect(await row(paidFirst)).toMatchObject({ status: 'paid', finished_at: null });
      // The store order holds it, the payment waits: finished, and the money is an exception.
      const finishedFirst = await linkedCart();
      const link = await payLink(finishedFirst);
      const outcome = await whileHeld((c) => c.query('UPDATE orders SET finished_at=now() WHERE id=$1', [finishedFirst]), () => settle({ link }));
      expect(outcome).toMatchObject({ status: 'fulfilled', value: { kind: 'exception', exception: 'payment_on_closed_order' } });
      expect(await row(finishedFirst)).toMatchObject({ status: 'new', paid_at: null });
      expect(await exceptions(finishedFirst)).toEqual([kept]);
      // Both for real, whoever is first.
      const both = await linkedCart(), other = await payLink(both);
      await Promise.all([settle({ link: other }), storeOrder(6102, ref(both))]);
      const { paid_at, finished_at } = await row(both);
      expect([paid_at, finished_at].filter(Boolean)).toHaveLength(1);
    });

    it('a finished cart gets no reminder, and an open one still does', async () => {
      vi.stubEnv('PAYMENT_REMINDERS_ENABLED', 'true');
      await q("INSERT INTO payment_nudge_settings(account_id,reminders_enabled,reminders_enabled_at) VALUES($1,true,now()-interval '10 days') ON CONFLICT (account_id) DO NOTHING", [A.account]);
      const finished = await linkedCart(), open = await linkedCart();
      const reminders: Record<string, string> = {};
      for (const orderId of [finished, open]) {
        const link = await payLink(orderId);
        await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) SELECT account_id,conversation_id,'bot','text','Pay '||short_url,$2,created_at FROM payment_links WHERE id=$1", [link, `wamid.pay.${link}`]);
        reminders[orderId] = link;
      }
      await storeOrder(6201, ref(finished));
      await schedulePaymentReminders(A.account);
      vi.mocked(sendTextMessage).mockClear();
      const remind = async (orderId: string) => {
        const [{ id }] = await q<{ id: string }>('SELECT id::text AS id FROM payment_link_reminders WHERE payment_link_id=$1', [reminders[orderId]]);
        return withJobScope({ accountId: A.account, role: 'owner' }, () => handleLinkReminderJob(A.account, { reminderId: id }, { jobId: randomUUID(), attempts: 1, maxAttempts: 3 }));
      };
      expect(await remind(finished)).toBe('order_closed');
      expect(sendTextMessage).not.toHaveBeenCalled();
      expect(await remind(open)).toBe('sent');
      expect(sendTextMessage).toHaveBeenCalledTimes(1);
    });

    it('a cart with a Shopify link, or about to get one, gets no payment link or request', async () => {
      const given = await linkedCart(), next = await cart();
      await q('UPDATE commerce_settings SET checkout_enabled=false WHERE account_id=$1', [A.account]);
      for (const orderId of [given, next]) {
        expect(await flowOrderDue(A.account, A.contact, orderId)).toEqual({ kind: 'refused', reason: 'shopify_cart' });
        await expect(makeLink(orderId)).rejects.toMatchObject({ code: 'shopify_cart' });
        await expect(createPaymentLinkRecord({ accountId: A.account, actor: { kind: 'agent', userId: A.agent, role: 'agent' }, amountMinor: 100, currency: 'INR', orderId,
          referenceId: `cart-test-${randomUUID().slice(0, 20)}` })).rejects.toMatchObject({ code: 'shopify_cart' });
        expect(await linksOf(orderId)).toHaveLength(0);
      }
      // The link stays open in the store after the switch is off, so the refusal stays too; a cart that never got one is as before.
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '');
      expect(await flowOrderDue(A.account, A.contact, given)).toEqual({ kind: 'refused', reason: 'shopify_cart' });
      expect(await flowOrderDue(A.account, A.contact, next)).toMatchObject({ kind: 'due', amountMinor: 100 });
      // With another setting too.
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', 'true');
      await setCheckout('none');
      expect(await flowOrderDue(A.account, A.contact, next)).toMatchObject({ kind: 'due' });
    });

    it('no request in the chat either', async () => {
      vi.stubEnv('WHATSAPP_PAY_ENABLED', 'true');
      await q("INSERT INTO whatsapp_pay_configs(account_id,whatsapp_config_id,enabled,configuration_name,goods_type,importer_name,importer_address,verified_status) VALUES($1,$2,true,'razorpay','digital-goods','A','{}','active')", [A.account, A.config]);
      const ask = (orderId: string) => createWhatsAppPayRequest({ manual: false, accountId: A.account, conversationId: A.chat, amountMinor: 100, message: 'Pay',
        system: { referenceId: `wp_${randomUUID().replaceAll('-', '')}`, orderId } });
      for (const orderId of [await linkedCart(), await cart()]) await expect(ask(orderId)).rejects.toMatchObject({ code: 'shopify_cart' });
    });

    it('a cart that can already be paid here gets no Shopify link', async () => {
      for (const ask of [(id: string) => payLink(id), (id: string) => payLink(id, 'unknown'), (id: string) => payLink(id, 'paid'), (id: string) => payRequest(id)]) {
        const orderId = await cart();
        await ask(orderId);
        await run(orderId);
        await run(orderId, 2);
        expect(await message(orderId)).toEqual({ status: 'skipped', reason: 'payment_open' });
        expect(await row(orderId)).toMatchObject({ cart_checkout: null });
      }
      expect(sendTextMessage).not.toHaveBeenCalled();
      // A link that can no longer be paid does not count.
      const free = await cart();
      await payLink(free, 'cancelled');
      await run(free);
      expect(texts()).toHaveLength(1);
    });

    it('a link and the Shopify link at the same moment: the later one sees the first, under the lock', async () => {
      await setCheckout('bodhinox');
      const given = await cart();
      const refused = await whileHeld((c) => c.query("UPDATE orders SET cart_checkout='shopify' WHERE id=$1", [given]), () => makeLink(given));
      expect(refused).toMatchObject({ status: 'rejected', reason: { code: 'shopify_cart' } });
      const finished = await cart();
      const late = await whileHeld((c) => c.query('UPDATE orders SET finished_at=now() WHERE id=$1', [finished]), () => makeLink(finished));
      expect(late).toMatchObject({ status: 'rejected', reason: { code: 'external_readonly' } });
      expect([...await linksOf(given), ...await linksOf(finished)]).toHaveLength(0);
      await setCheckout('shopify');
      const asked = await cart();
      await whileHeld((c) => c.query(`INSERT INTO payment_links(provider,account_id,reference_id,amount_minor,currency,status,order_id) SELECT 'razorpay',account_id,$2,100,'INR','creating',id FROM orders WHERE id=$1 FOR UPDATE`,
        [asked, `ct_${randomUUID().replaceAll('-', '')}`]), () => run(asked));
      expect(await message(asked)).toEqual({ status: 'skipped', reason: 'payment_open' });
    });
  });

  it('a finished cart is not listed or counted beside its store order, and the file says what it is', async () => {
    const contact = randomUUID(), chat = randomUUID(), phone = `${A.phone}88`;
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Once',$4)", [contact, A.account, A.owner, phone]);
    await addChat(A, chat, contact);
    const carts: string[] = [];
    for (let i = 0; i < 2; i++) carts.push(await linkedCart({ contact, chat }));
    const buyer = { accountId: A.account, contactId: contact } as Parameters<typeof listOrdersTx>[1];
    const seen = () => worker(A.account, async (tx) => ({ list: (await listOrdersTx(tx, buyer, 1)).orders.length, latest: await latestOrderId(tx, A.account, contact) }));
    expect(await seen()).toEqual({ list: 2, latest: carts[1] });
    let last = '';
    for (const [i, id] of carts.entries()) last = (await storeOrder(7001 + i, ref(id), {}, phone))!;
    expect(await seen()).toEqual({ list: 0, latest: null });
    expect(await worker(A.account, (tx) => loadOrderDetailTx(tx, buyer, carts[0]))).toBeNull();
    const summary = await contactCommerceSummary(admin, contact);
    expect(summary!.orders).toMatchObject({ count: 2, items: [{ source: 'shopify' }, { source: 'shopify' }] });
    // Two purchases, not four.
    expect((await getOrder(admin, last)).risk.reasons).not.toContain('order_burst');
    const { csv } = await exportOrdersCsv(admin, { ids: carts });
    expect(csv.match(/finished_in_store/g)).toHaveLength(2);
  });

  describe('who may change what', () => {
    const body = { currency: 'INR', prices_include_tax: true, default_tax_rate_bps: 1800, reservation_minutes: 15, checkout_enabled: true, low_stock_default: 5, document_prefix: 'RCPT', return_window_days: 7 };
    it('the setting: owners and admins, only with the switch, and kept by a save that does not send it', async () => {
      await saveStoreSettings(admin, parseStoreSettings({ ...body, whatsapp_cart_checkout: 'none' }));
      expect(await getStoreSettings(admin)).toMatchObject({ whatsapp_cart_checkout: 'none' });
      await saveStoreSettings(admin, parseStoreSettings(body));
      expect(await getStoreSettings(admin)).toMatchObject({ whatsapp_cart_checkout: 'none' });
      expect(() => parseStoreSettings({ ...body, whatsapp_cart_checkout: 'paypal' })).toThrow();
      await expect(saveStoreSettings({ accountId: A.account, userId: A.agent, role: 'agent' }, parseStoreSettings({ ...body, whatsapp_cart_checkout: 'shopify' }))).rejects.toThrow();
      vi.stubEnv('SHOPIFY_CART_LINK_ENABLED', '');
      expect(parseStoreSettings({ ...body, whatsapp_cart_checkout: 'shopify' })).not.toHaveProperty('whatsapp_cart_checkout');
      const off = await saveStoreSettings(admin, parseStoreSettings(body));
      expect(off).not.toHaveProperty('whatsapp_cart_checkout');
      expect(off).not.toHaveProperty('shopify_connected');
      expect(await q('SELECT whatsapp_cart_checkout AS v FROM commerce_settings WHERE account_id=$1', [A.account])).toEqual([{ v: 'none' }]);
    });

    it('the cart columns: the worker alone, and only inside one workspace', async () => {
      const mine = await cart(), foreign = await cart([['TEA', 1]], { s: B });
      for (const column of ["cart_checkout='shopify'", 'finished_at=now()', 'finished_order_id=NULL'])
        await expect(withTenant(admin, (tx) => tx.$executeRawUnsafe(`UPDATE orders SET ${column} WHERE id='${mine}'::uuid`))).rejects.toThrow();
      await expect(q('UPDATE orders SET finished_order_id=$2, finished_at=now() WHERE id=$1', [mine, foreign])).rejects.toThrow('orders_finished_order_fkey');
      expect(await worker(B.account, (tx) => tx.$executeRaw`UPDATE orders SET cart_checkout='shopify' WHERE id=${mine}::uuid`)).toBe(0);
    });
  });
});
