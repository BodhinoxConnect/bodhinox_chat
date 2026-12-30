import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// Backlog 335 on PostgreSQL: the delay a workspace chose, the review request to buyers of Shopify and WooCommerce orders from the
// store's own delivery to the message, and reviews from a file. Meta is never called.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}
const h = vi.hoisted(() => ({ text: vi.fn(), template: vi.fn(), interactive: vi.fn() }));
vi.mock('@/lib/automations/meta-send', () => ({ engineSendText: h.text, engineSendTemplate: h.template, engineSendInteractive: h.interactive }));

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { requestChatDelete, runChatDelete } from '@/lib/inbox/chat-delete-job';
import { saveShopifyStore, stopShopifyStore } from '@/lib/integrations/shopify/store';
import { processShopifyWebhook } from '@/lib/integrations/shopify/webhooks';
import { processWooWebhook } from '@/lib/integrations/woocommerce/process';
import { createWooStore } from '@/lib/integrations/woocommerce/stores';
import { requestContactErasure, runContactErasure } from '@/lib/privacy/contact-erasure';
import { scheduleDeliveryFollowups } from './order-lifecycle';
import { listReviews, loadProductReviews, loadShopReviews, moderateReview, replyReview } from './review-data';
import { importReviews, listReviewImports, publishReviewImport } from './review-import';
import { handleReviewRating, handleReviewRequestJob, handleReviewText } from './review-jobs';
import { reviewReplyId } from './reviews';
import { getStoreSettings, parseStoreSettings, saveStoreSettings } from './store-settings';

type Staff = TenantContext & { userId: string };
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), agent = randomUUID(), number = randomUUID();
const ctx: Staff = { accountId: account, userId: owner, role: 'owner' };
const asAgent: Staff = { accountId: account, userId: agent, role: 'agent' };
const asOther: Staff = { accountId: other, userId: owner, role: 'owner' };
const soap = randomUUID(), comb = randomUUID(), foreign = randomUUID(), archived = randomUUID();
const seed = String(Date.now()).slice(-8);
const shop = `reviews-${seed}.myshopify.com`;
const meta = { attempts: 1, maxAttempts: 5 };
let client: pg.Client;
let store: { id: string; secret: string };
let lastId = Number(`${seed}000`), hook = 0;
const nextId = () => ++lastId;
const at = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await client.query(sql, args)).rows as T[];

const paid = (id: number, over: Record<string, unknown> = {}) => processShopifyWebhook({
  topic: over.fulfillment_status === 'fulfilled' ? 'orders/fulfilled' : 'orders/paid', shop, webhookId: `reviews-${seed}-${++hook}`, body: {
    id, name: `#${id}`, currency: 'INR', total_price: '500.00', subtotal_price: '500.00', financial_status: 'paid', phone: `+9197${String(id).slice(-8)}`,
    customer: { id: id * 10, first_name: 'Asha' }, line_items: [{ title: 'Neem soap (store name)', sku: 'NEEM', quantity: 2, price: '250.00' }],
    created_at: at(-3 * 1440), updated_at: at(-60 + hook), ...over,
  },
});
/** The store shipped it `minutes` from now (negative: before). */
const shippedAt = (minutes: number) => ({ fulfillment_status: 'fulfilled', fulfillments: [{ status: 'success', created_at: at(minutes) }] });
const woo = (id: number, over: Record<string, unknown> = {}) => {
  const gmt = (minutes: number) => at(minutes).slice(0, 19);
  const rawBody = JSON.stringify({
    id, number: String(id), status: 'processing', currency: 'INR', total: '300.00', date_created_gmt: gmt(-3000), date_modified_gmt: gmt(-60 + hook),
    date_paid_gmt: gmt(-2900), billing: { first_name: 'Ravi', phone: `+9197${String(id).slice(-8)}`, country: 'IN' },
    line_items: [{ name: 'Neem', sku: 'NEEM', quantity: 1, subtotal: '300.00', total: '300.00' }], ...over,
  });
  return processWooWebhook({ storeId: store.id, rawBody, headers: new Headers({
    'x-wc-webhook-topic': 'order.updated', 'x-wc-webhook-delivery-id': `${seed}${++hook}`,
    'x-wc-webhook-signature': createHmac('sha256', store.secret).update(rawBody).digest('base64'),
  }) });
};
const orderOf = async (externalId: string | number) => (await q<{ id: string; contact_id: string }>(
  'SELECT id, contact_id FROM orders WHERE account_id=$1 AND external_id=$2', [account, String(externalId)]))[0];
const jobOf = async (orderId: string) => (await q<{ payload: { orderId: string; shippedAt?: string }; days: number }>(
  "SELECT payload, (extract(epoch FROM run_at - now()) / 86400)::float AS days FROM jobs WHERE type='commerce.review_request' AND dedupe_key=$1", [`review:${orderId}`]))[0];
const base = { currency: 'INR', prices_include_tax: true, default_tax_rate_bps: 1800, reservation_minutes: 15, checkout_enabled: true, low_stock_default: 5,
  document_prefix: 'INV', return_window_days: 7 };
const save = (over: Record<string, unknown>, who: Staff = ctx) => saveStoreSettings(who, parseStoreSettings({ ...base, ...over }));
/** The setting was turned on this many minutes ago. */
const askSince = (minutes: number | null, days = 3) => q(`UPDATE commerce_settings SET review_requests_enabled=true, review_request_delay_days=$2,
  review_store_orders_since=now() - make_interval(mins => $3::int) WHERE account_id=$1`, [account, days, minutes]);

/** A Shopify order that shipped half an hour ago, after the setting was turned on, of a buyer who agreed to marketing. */
async function shipped({ consent = true, over = {} as Record<string, unknown> } = {}) {
  const id = nextId();
  await paid(id, { ...shippedAt(-30), ...over });
  const order = await orderOf(id);
  if (consent) await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [order.contact_id]);
  return { ...order, number: `#${id}`, payload: (await jobOf(order.id))?.payload };
}
type Shipped = Awaited<ReturnType<typeof shipped>>;
const run = (order: Shipped) => handleReviewRequestJob(account, order.payload!, meta);
const ledger = async (orderId: string) => (await q("SELECT status, reason FROM order_messages WHERE order_id=$1 AND kind='review_request'", [orderId]))[0];
const chatOf = async (contactId: string) => (await q<{ id: string }>('SELECT id FROM conversations WHERE contact_id=$1', [contactId]))[0]?.id;
/** The buyer has a chat; `wrote` minutes ago they sent something. */
async function chat(contactId: string, wrote: number) {
  const [{ id }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id', [account, owner, contactId, number]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,created_at) VALUES($1,$2,'customer','text','hi',$3)", [account, id, at(-wrote)]);
  return id;
}

describe.skipIf(!db)('review tools on PostgreSQL (backlog 335)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    client = new pg.Client({ connectionString: db!.owner });
    await client.connect();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Reviews', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, agent]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Reviews',$3),($2,'Other',$3)", [account, other, owner]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner'),($1,$4,'agent')", [account, other, owner, agent]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'test-token','connected',true)`, [number, account, owner, `pn-${account}`]);
    await q("INSERT INTO commerce_settings(account_id,currency) VALUES($1,'INR'),($2,'INR')", [account, other]);
    await q(`INSERT INTO shop_products(id,account_id,name,slug,status,content_reviewed_at) VALUES($1,$5,'Neem soap','neem-soap','published',now()),
      ($2,$5,'Neem comb','neem-comb','published',now()),($3,$6,'Foreign','foreign','published',now()),($4,$5,'Gone','gone','archived',now())`,
    [soap, comb, foreign, archived, account, other]);
    await q(`INSERT INTO shop_variants(account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,'NEEM',25000,false),($1,$3,'COMB',5000,false),
      ($4,$5,'FOREIGN',5000,false),($4,$5,'NEEM',5000,false),($1,$6,'GONE',5000,false)`, [account, soap, comb, other, foreign, archived]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'ask','en','Marketing','APPROVED','Hi {{1}}, how was {{2}} (order {{3}})? Reply 1 to 5.')`, [account, owner]);
    await q("INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,'review_request','ask','en')", [account]);
    await withTenant(ctx, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'test-only', scopes: ['read_orders'] }));
    const made = await withTenant(ctx, (tx) => createWooStore(tx, account, { storeUrl: `https://reviews-${seed}.example.com` }));
    store = { id: made.store.id, secret: made.webhookSecret };
  });
  beforeEach(async () => {
    vi.stubEnv('REVIEW_TOOLS_ENABLED', 'true');
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    vi.stubEnv('WINBACK_REMINDERS_ENABLED', '');
    h.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    h.template.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.template' });
    h.interactive.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.list' });
    await askSince(60);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (client) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [account]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [account]);
      await q('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1 OR dedupe_key LIKE $2', [`shopify:reviews-${seed}-%`, `woocommerce:${store?.id}:%`]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[owner, agent]]);
      await client.end();
    }
    await disconnectDatabases();
  });

  describe('settings', () => {
    const since = async () => (await q<{ since: Date | null }>('SELECT review_store_orders_since AS since FROM commerce_settings WHERE account_id=$1', [account]))[0].since;

    it('saves a delay of 1 to 60 days and starts store orders at the moment they are turned on', async () => {
      await askSince(null);
      for (const days of [0, 61, 1.5, '5', null]) expect(() => parseStoreSettings({ ...base, review_request_delay_days: days })).toThrow();
      expect(() => parseStoreSettings({ ...base, review_store_orders: 'yes' })).toThrow();
      expect(await save({ review_requests_enabled: true, review_request_delay_days: 60, review_store_orders: false }))
        .toMatchObject({ review_request_delay_days: 60, review_store_orders: false, external_orders_on: true });
      expect(await since()).toBeNull();

      const before = Date.now();
      expect(await save({ review_store_orders: true })).toMatchObject({ review_store_orders: true, review_request_delay_days: 60 });
      const first = await since();
      expect(Math.abs(first!.getTime() - before)).toBeLessThan(5000);
      // Another save keeps the moment; without the review request itself nothing runs, so it starts again.
      await save({ review_request_delay_days: 7, review_store_orders: true });
      expect(await since()).toEqual(first);
      await save({ review_requests_enabled: false });
      await save({ review_requests_enabled: true });
      expect((await since())!.getTime()).toBeGreaterThan(first!.getTime());
      expect(await save({ review_store_orders: false })).toMatchObject({ review_store_orders: false });
      expect(await since()).toBeNull();
      await expect(save({ review_store_orders: true }, asAgent)).rejects.toThrow();
      expect(await since()).toBeNull();
    });

    it('with the switch off shows nothing new and leaves the stored values alone', async () => {
      await askSince(60, 9);
      const before = await since();
      vi.stubEnv('REVIEW_TOOLS_ENABLED', '');
      const shown = await save({ review_requests_enabled: true, review_request_delay_days: 999, review_store_orders: false });
      for (const view of [shown, await getStoreSettings(ctx)])
        for (const key of ['review_request_delay_days', 'review_store_orders', 'review_store_orders_since', 'external_orders_on']) expect(view).not.toHaveProperty(key);
      expect(await since()).toEqual(before);
      expect(await q('SELECT review_request_delay_days AS days FROM commerce_settings WHERE account_id=$1', [account])).toEqual([{ days: 9 }]);
    });
  });

  it('counts the chosen days for orders delivered after the change, three with the switch off', async () => {
    const deliver = async () => {
      const [{ id }] = await q<{ id: string }>("INSERT INTO orders(account_id,source,currency,subtotal_minor,status) VALUES($1,'manual','INR',100,'fulfilled') RETURNING id", [account]);
      await withTenant({ accountId: account, role: 'owner' }, (tx) => scheduleDeliveryFollowups(tx, account, id), getWorkerPrisma());
      return id;
    };
    await askSince(null, 10);
    const first = await deliver();
    await askSince(null, 1);
    const second = await deliver();
    vi.stubEnv('REVIEW_TOOLS_ENABLED', '');
    const third = await deliver();
    expect(await Promise.all([first, second, third].map(async (id) => Math.round((await jobOf(id)).days)))).toEqual([10, 1, 3]);
  });

  describe('queueing for store orders', () => {
    it('counts the days from shipping (Shopify) or completion (WooCommerce), once per order', async () => {
      await askSince(3 * 1440, 5);
      const id = nextId(), wooId = nextId();
      await paid(id);
      expect(await jobOf((await orderOf(id)).id)).toBeUndefined();
      await paid(id, shippedAt(-1440));
      const order = await orderOf(id);
      const first = await jobOf(order.id);
      expect(first.days).toBeCloseTo(4, 1);
      expect(Object.keys(first.payload).sort()).toEqual(['orderId', 'shippedAt']);
      await askSince(3 * 1440, 40);
      await paid(id, { ...shippedAt(-1440), closed_at: at(-5) });
      expect((await jobOf(order.id)).days).toBeCloseTo(4, 1);

      await askSince(3 * 1440, 2);
      await woo(wooId);
      await woo(wooId, { status: 'completed', date_completed_gmt: at(-1440).slice(0, 19) });
      expect((await jobOf((await orderOf(`${store.id}:${wooId}`)).id)).days).toBeCloseTo(1, 1);
    });

    it('never asks about an order that shipped before the setting was turned on', async () => {
      const none = async (send: (id: number) => Promise<unknown>, key = (id: number) => String(id)) => {
        const id = nextId();
        await send(id);
        const order = await orderOf(key(id));
        expect(order).toBeDefined();
        expect(await jobOf(order.id)).toBeUndefined();
      };
      // Saved while open, shipped before the setting, and reported only now; first seen already shipped; no ship date at all.
      await none(async (id) => { await paid(id); await paid(id, shippedAt(-90)); });
      await none((id) => paid(id, shippedAt(-90)));
      await none((id) => paid(id, { fulfillment_status: 'fulfilled' }));
      await none((id) => paid(id, { fulfillment_status: 'fulfilled', fulfillments: [{ status: 'cancelled', created_at: at(-10) }] }));
      const wooKey = (id: number) => `${store.id}:${id}`;
      await none((id) => woo(id, { status: 'completed', date_completed_gmt: at(-90).slice(0, 19) }), wooKey);
      await none((id) => woo(id, { status: 'completed' }), wooKey);
      // Shipped weeks ago, though the setting was already on.
      await askSince(60 * 1440);
      await none((id) => paid(id, shippedAt(-31 * 1440)));
      // Not all of it shipped.
      await none((id) => paid(id, { fulfillment_status: 'partial', fulfillments: [{ status: 'success', created_at: at(-10) }] }));
    });

    it('drops a waiting request when the shipment is cancelled in the store, and asks once it ships again', async () => {
      const id = nextId(), wooId = nextId(), key = `${store.id}:${wooId}`;
      await paid(id, shippedAt(-40));
      await woo(wooId, { status: 'completed', date_completed_gmt: at(-40).slice(0, 19) });
      const orders = [await orderOf(id), await orderOf(key)];
      for (const o of orders) expect(await jobOf(o.id)).toBeDefined();
      // An older delivery that arrives late changes nothing.
      await paid(id, { updated_at: at(-5000) });
      expect(await jobOf(orders[0].id)).toBeDefined();
      await paid(id, { fulfillment_status: null, fulfillments: [{ status: 'cancelled', created_at: at(-40) }] });
      await woo(wooId);
      for (const o of orders) expect(await jobOf(o.id)).toBeUndefined();
      expect(await q('SELECT status FROM orders WHERE id=ANY($1::uuid[]) ORDER BY status', [orders.map((o) => o.id)])).toEqual([{ status: 'dispatched' }, { status: 'fulfilled' }]);
      // The late copy of the first shipment does not bring it back; a new shipment does.
      await paid(id, { ...shippedAt(-40), updated_at: at(-5000) });
      expect(await jobOf(orders[0].id)).toBeUndefined();
      await paid(id, { fulfillment_status: 'fulfilled', fulfillments: [{ status: 'cancelled', created_at: at(-40) }, { status: 'success', created_at: at(-10) }] });
      expect((await jobOf(orders[0].id)).days).toBeCloseTo(3, 1);
    });

    it('leaves a request alone that a worker holds, whose send was started, or that was already handled', async () => {
      const back = (id: number) => paid(id, { fulfillment_status: null, fulfillments: [] });
      const [running, started, handled] = [nextId(), nextId(), nextId()];
      for (const id of [running, started, handled]) await paid(id, shippedAt(-30));
      const [a, b, c] = [await orderOf(running), await orderOf(started), await orderOf(handled)];
      await q("UPDATE jobs SET status='running', lease_until=now() + interval '1 minute' WHERE dedupe_key=$1", [`review:${a.id}`]);
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [account, `${account}:order:${b.id}:review_request`]);
      await back(running);
      await back(started);
      expect([Boolean(await jobOf(a.id)), Boolean(await jobOf(b.id))]).toEqual([true, true]);
      // Handled, and its job cleaned up since: shipping again asks nobody twice.
      await q("INSERT INTO order_messages(account_id,order_id,kind,status) VALUES($1,$2,'review_request','sent')", [account, c.id]);
      await back(handled);
      await paid(handled, shippedAt(-5));
      expect(await jobOf(c.id)).toBeUndefined();
    });

    it('queues nothing with a setting or a switch off', async () => {
      const queued = async () => { const id = nextId(); await paid(id, shippedAt(-30)); return Boolean(await jobOf((await orderOf(id)).id)); };
      expect(await queued()).toBe(true);
      await askSince(null);
      expect(await queued()).toBe(false);
      await askSince(60);
      await q('UPDATE commerce_settings SET review_requests_enabled=false WHERE account_id=$1', [account]);
      expect(await queued()).toBe(false);
      await askSince(60);
      vi.stubEnv('REVIEW_TOOLS_ENABLED', '');
      expect(await queued()).toBe(false);
    });
  });

  describe('sending to store buyers', () => {
    it('names our product by its SKU and opens a chat for a new buyer, once also with two workers', async () => {
      const order = await shipped();
      const settled = await Promise.allSettled([run(order), run(order)]);
      expect(settled.some((r) => r.status === 'fulfilled')).toBe(true);
      await run(order);
      expect(h.template).toHaveBeenCalledTimes(1);
      expect(h.template.mock.calls[0][0]).toMatchObject({ accountId: account, contactId: order.contact_id, templateName: 'ask', params: ['Asha', 'Neem soap', order.number],
        conversationId: await chatOf(order.contact_id) });
      expect(h.interactive).not.toHaveBeenCalled();
      expect(await ledger(order.id)).toMatchObject({ status: 'sent' });
    });

    it('shows no store id for a WooCommerce order', async () => {
      const id = nextId();
      await woo(id, { status: 'completed', date_completed_gmt: at(-30).slice(0, 19) });
      const order = await orderOf(`${store.id}:${id}`);
      await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [order.contact_id]);
      await handleReviewRequestJob(account, (await jobOf(order.id)).payload, meta);
      expect(h.template.mock.calls[0][0].params).toEqual(['Ravi', 'Neem soap', `#${id}`]);
    });

    it('sends nothing without a SKU match in this workspace, consent, or a free chat, and says why', async () => {
      const line = (sku: string | null) => ({ line_items: [{ title: 'Soap', sku, quantity: 1, price: '500.00' }] });
      const [unknown, noSku, elsewhere, silent, out, blocked, held] = [await shipped({ over: line('NOPE') }), await shipped({ over: line(null) }), await shipped({ over: line('FOREIGN') }),
        await shipped({ consent: false }), await shipped(), await shipped(), await shipped()];
      await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [out.contact_id]);
      await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.contact_id]);
      await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [await chat(held.contact_id, 5)]);
      const reasons: unknown[] = [];
      for (const order of [unknown, noSku, elsewhere, silent, out, blocked, held]) {
        await run(order);
        reasons.push((await ledger(order.id)).reason);
      }
      expect(reasons).toEqual(['no_product', 'no_product', 'no_product', 'no_marketing_consent', 'opted_out', 'contact_blocked', 'bot_paused']);
      expect([h.template, h.interactive, h.text].every((send) => send.mock.calls.length === 0)).toBe(true);
    });

    it('checks the settings, the switches, the order and the store again when it is due', async () => {
      const [off, again, cancelled, refunded, disconnected, switchOff, ordersOff] = [await shipped(), await shipped(), await shipped(), await shipped(), await shipped(), await shipped(), await shipped()];
      await askSince(null);
      await run(off);
      // Turned off and on again after this one shipped.
      await askSince(10);
      await run(again);
      await askSince(60);
      await q("UPDATE orders SET status='cancelled' WHERE id=$1", [cancelled.id]);
      await run(cancelled);
      await q("UPDATE orders SET refund_state='full' WHERE id=$1", [refunded.id]);
      await run(refunded);
      await withTenant(ctx, (tx) => stopShopifyStore(tx, account), getWorkerPrisma());
      await run(disconnected);
      await withTenant(ctx, (tx) => saveShopifyStore(tx, account, { shop, accessToken: 'test-only', scopes: ['read_orders'] }));
      const reasons = [];
      for (const order of [off, again, cancelled, refunded, disconnected]) reasons.push((await ledger(order.id)).reason);
      expect(reasons).toEqual(['disabled', 'disabled', 'stale_status', 'refunded', 'store_disconnected']);
      vi.stubEnv('REVIEW_TOOLS_ENABLED', '');
      expect(await run(switchOff)).toBeNull();
      vi.stubEnv('REVIEW_TOOLS_ENABLED', 'true');
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
      expect(await run(ordersOff)).toBeNull();
      expect([await ledger(switchOff.id), await ledger(ordersOff.id)]).toEqual([undefined, undefined]);
      expect(h.template).not.toHaveBeenCalled();
    });

    it('writes nothing into a chat that waits to be deleted, so it does go, and opens no other', async () => {
      const store = await shipped(), chatId = await chat(store.contact_id, 5);
      const [{ id: contact }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone,opted_in_at) VALUES($1,$2,'Own buyer','+919812345001',now()) RETURNING id", [account, owner]);
      const [{ id: own }] = await q<{ id: string }>("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status) VALUES($1,'manual',$2,'INR',100,'fulfilled') RETURNING id", [account, contact]);
      await q(`INSERT INTO order_items(account_id,order_id,name,quantity,unit_price_minor,currency,variant_id)
        SELECT $1,$2,'Neem',1,100,'INR',id FROM shop_variants WHERE account_id=$1 AND sku='NEEM'`, [account, own]);
      const chats = [chatId, await chat(contact, 5)];
      for (const id of chats) expect(await requestChatDelete(ctx as Staff & { role: 'owner' }, id, 'delete')).toBe(true);
      await run(store);
      await handleReviewRequestJob(account, { orderId: own }, meta);
      for (const id of [store.id, own]) expect(await ledger(id)).toEqual({ status: 'failed', reason: 'no_conversation' });
      expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key=ANY($1::text[])', [[store.id, own].map((id) => `${account}:order:${id}:review_request`)])).toEqual([]);
      expect([h.template, h.interactive, h.text].every((send) => send.mock.calls.length === 0)).toBe(true);
      for (const id of chats) {
        const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id::text AS id, payload FROM jobs WHERE type='inbox.chat_delete' AND payload->>'conversationId'=$1", [id]);
        expect(await runChatDelete(account, job.payload, job.id)).toBe('deleted');
      }
      expect(await q('SELECT 1 FROM conversations WHERE contact_id=ANY($1::uuid[])', [[store.contact_id, contact]])).toEqual([]);
    });

    it('takes a typed number for the product the message named, also when the store sent the order again', async () => {
      const two = (soapPrice: string) => ({ line_items: [{ title: 'Comb', sku: 'COMB', quantity: 1, price: '250.00' }, { title: 'Soap', sku: 'NEEM', quantity: 1, price: soapPrice }] });
      const order = await shipped({ over: two('250.00') });
      await run(order);
      const [, asked] = h.template.mock.calls[0][0].params as string[];
      const other = asked === 'Neem soap' ? 'Neem comb' : 'Neem soap';
      // New line ids, and now the other line is worth more.
      await paid(Number(order.number.slice(1)), { ...shippedAt(-30), ...two(other === 'Neem soap' ? '900.00' : '1.00') });
      await handleReviewText({ accountId: account, contactId: order.contact_id, conversationId: (await chatOf(order.contact_id))!, messageId: randomUUID(), text: '5' });
      expect(await q('SELECT p.name FROM shop_reviews r JOIN shop_products p ON p.id=r.product_id WHERE r.order_id=$1', [order.id])).toEqual([{ name: asked }]);
    });

    it('takes the stars of the buyer alone, by list inside the window and by a typed number after the template', async () => {
      const [listed, asked, stranger] = [await shipped(), await shipped(), await shipped()];
      const conversation = await chat(listed.contact_id, 5);
      await run(listed);
      expect(h.interactive).toHaveBeenCalledTimes(1);
      const answer = { accountId: account, conversationId: conversation, messageId: randomUUID() };
      expect(await handleReviewRating({ ...answer, contactId: stranger.contact_id, replyId: reviewReplyId(listed.id, soap, 5) })).toMatchObject({ handled: false });
      expect(await handleReviewRating({ ...answer, contactId: listed.contact_id, replyId: reviewReplyId(listed.id, comb, 5) })).toMatchObject({ handled: false });
      expect(await handleReviewRating({ ...answer, contactId: listed.contact_id, replyId: reviewReplyId(listed.id, soap, 5) })).toMatchObject({ handled: true, outcome: 'rated' });

      await run(asked);
      expect(h.template).toHaveBeenCalledTimes(1);
      expect(await handleReviewText({ accountId: account, contactId: asked.contact_id, conversationId: (await chatOf(asked.contact_id))!, messageId: randomUUID(), text: '4' }))
        .toMatchObject({ handled: true, outcome: 'rated' });
      expect(await q('SELECT order_id, product_id, rating, status, source FROM shop_reviews WHERE order_id=ANY($1::uuid[]) ORDER BY rating', [[listed.id, asked.id]])).toEqual([
        { order_id: asked.id, product_id: soap, rating: 4, status: 'pending', source: 'order' }, { order_id: listed.id, product_id: soap, rating: 5, status: 'pending', source: 'order' }]);
    });
  });

  describe('a file of reviews', () => {
    const FILE = ['SKU,Handle,Rating,Body,Review Date,Reviewer Name,Reviewer Email,Phone,Order',
      'NEEM,,5,"Lovely, <b>soft</b>",2026-03-01 08:52:12 UTC,Ravi Kumar,ravi.secret@example.invalid,+919700011122,ORD-77',
      ',neem-comb,4.0,,2026/3/2,,other.secret@example.invalid,,',
      'NEEM,,3,Same,2026-03-03,Asha,,,', 'NEEM,,3,Same,2026-03-03,Anil,,,'].join('\r\n');
    const rows = (importId: string | null) => q('SELECT product_id, rating, body, reviewer_initial, status, order_id, contact_id, source, created_at FROM shop_reviews WHERE import_id=$1 ORDER BY created_at, id', [importId]);

    it('adds the rows as pending reviews and nothing the second time, also when two uploads race', async () => {
      const [a, b] = await Promise.all([importReviews(ctx, FILE), importReviews(ctx, FILE)]);
      expect([a.added + b.added, a.duplicates + b.duplicates, a.skipped, a.errors]).toEqual([4, 4, 0, []]);
      const first = a.added ? a : b;
      const saved = await rows(first.import_id);
      expect(saved).toHaveLength(4);
      expect(saved[0]).toEqual({ product_id: soap, rating: 5, body: 'Lovely, <b>soft</b>', reviewer_initial: 'R.', status: 'pending', order_id: null, contact_id: null,
        source: 'import', created_at: new Date('2026-03-01T12:00:00Z') });
      expect(saved[1]).toMatchObject({ product_id: comb, rating: 4, body: null, reviewer_initial: null });
      // Two people who wrote the same on the same day are two reviews.
      expect(saved.slice(2).map((r) => r.rating)).toEqual([3, 3]);
      expect(await importReviews(ctx, FILE)).toEqual({ import_id: null, added: 0, duplicates: 4, skipped: 0, errors: [] });
      // A longer export of the same app adds the new row alone.
      expect(await importReviews(ctx, `${FILE}\r\nNEEM,,1,New,2026-03-04,,,,`)).toMatchObject({ added: 1, duplicates: 4 });

      const stored = JSON.stringify([await q('SELECT * FROM shop_reviews WHERE account_id=$1', [account]), await q('SELECT * FROM audit_logs WHERE account_id=$1', [account])]);
      for (const secret of ['secret', '97000', 'Kumar', 'ORD-77']) expect(stored).not.toContain(secret);
    });

    it('takes a name whose first letter has no single capital', async () => {
      const result = await importReviews(ctx, 'sku,stars,date,name\nNEEM,5,2026-08-01,ßeta\nNEEM,5,2026-08-02,ﬁona\nNEEM,5,2026-08-03,ärla');
      expect(result).toMatchObject({ added: 3, skipped: 0 });
      expect((await rows(result.import_id)).map((r) => r.reviewer_initial)).toEqual(['ß.', 'ﬁ.', 'Ä.']);
    });

    it('lists bad rows with the reason and keeps to the products of the workspace', async () => {
      const file = ['sku,handle,stars,text,date', 'NEEM,,6,,2026-03-01', 'FOREIGN,,5,,2026-03-01', ',foreign,5,,2026-03-01', 'GONE,,5,,2026-03-01', ',,5,,31/12/2025', 'COMB,,5,Fine,2026-04-01'].join('\n');
      const result = await importReviews(ctx, file);
      expect(result).toMatchObject({ added: 1, duplicates: 0, skipped: 5 });
      expect(result.errors).toEqual([{ row: 2, field: 'stars', code: 'stars' }, { row: 3, field: 'product', code: 'unknown_product' }, { row: 4, field: 'product', code: 'unknown_product' },
        { row: 5, field: 'product', code: 'unknown_product' }, { row: 6, field: 'product', code: 'required' }, { row: 6, field: 'date', code: 'date' }]);
      expect(await q('SELECT 1 FROM shop_reviews WHERE product_id=ANY($1::uuid[])', [[foreign, archived]])).toEqual([]);
      // The same SKU in two workspaces: each file reaches its own product, and the same row is new there.
      const theirs = await importReviews(asOther, 'sku,stars,date\nNEEM,5,2026-04-02');
      expect(await rows(theirs.import_id)).toMatchObject([{ product_id: foreign }]);
    });

    it('is for admins of the workspace, and the app role can add nothing but pending imported reviews', async () => {
      await expect(importReviews(asAgent, 'sku,stars,date\nNEEM,5,2026-05-01')).rejects.toThrow();
      await expect(importReviews({ ...asOther, accountId: account, userId: randomUUID() }, 'sku,stars,date\nNEEM,5,2026-05-01')).rejects.toThrow();
      const [{ id: order }] = await q<{ id: string }>("INSERT INTO orders(account_id,source,currency,subtotal_minor,status) VALUES($1,'manual','INR',100,'fulfilled') RETURNING id", [account]);
      const refused = (sql: string, args: unknown[]) => expect(withTenant(ctx, (tx) => tx.$executeRawUnsafe(sql, ...args))).rejects.toThrow();
      await refused("INSERT INTO shop_reviews(account_id,product_id,rating,source,import_key,import_id,status) VALUES($1::uuid,$2::uuid,5,'import','k',gen_random_uuid(),'published')", [account, soap]);
      await refused('INSERT INTO shop_reviews(account_id,product_id,order_id,rating) VALUES($1::uuid,$2::uuid,$3::uuid,5)', [account, soap, order]);
      await refused("INSERT INTO shop_reviews(account_id,product_id,rating,source,import_key,import_id) VALUES($1::uuid,$2::uuid,5,'import','k',gen_random_uuid())", [other, foreign]);
      // The table itself: no order only for an import, and an import never has one.
      await expect(q('INSERT INTO shop_reviews(account_id,product_id,rating) VALUES($1,$2,5)', [account, soap])).rejects.toThrow(/source_check/);
      await expect(q("INSERT INTO shop_reviews(account_id,product_id,rating,order_id,source,import_key,import_id) VALUES($1,$2,5,$3,'import','k',gen_random_uuid())", [account, soap, order])).rejects.toThrow(/source_check/);
    });

    it('publishes the waiting reviews of that file alone', async () => {
      const mine = await importReviews(ctx, 'sku,stars,date,text\nCOMB,5,2026-06-01,one\nCOMB,4,2026-06-02,two\nCOMB,1,2026-06-03,three');
      const later = await importReviews(ctx, 'sku,stars,date,text\nCOMB,2,2026-06-04,four');
      const [{ id: hidden }] = await q<{ id: string }>("SELECT id FROM shop_reviews WHERE import_id=$1 AND body='three'", [mine.import_id]);
      await moderateReview(ctx, hidden, 'hidden');
      const waiting = async () => (await listReviewImports(ctx)).filter((f) => [mine.import_id, later.import_id].includes(f.id)).map((f) => f.pending);
      expect(await waiting()).toEqual([1, 2]);
      expect(await listReviewImports(asOther)).not.toContainEqual(expect.objectContaining({ id: mine.import_id }));

      await expect(publishReviewImport(asOther, mine.import_id!)).rejects.toMatchObject({ code: 'not_found' });
      await expect(publishReviewImport(ctx, 'nope')).rejects.toMatchObject({ code: 'not_found' });
      expect(await publishReviewImport(asAgent, mine.import_id!).catch(() => 0)).toBe(0);
      expect(await publishReviewImport(ctx, mine.import_id!)).toBe(2);
      expect(await publishReviewImport(ctx, mine.import_id!)).toBe(0);
      expect((await rows(mine.import_id)).map((r) => r.status)).toEqual(['published', 'published', 'hidden']);
      expect((await rows(later.import_id)).map((r) => r.status)).toEqual(['pending']);
      expect(await waiting()).toEqual([1]);
    });

    it('works everywhere without an order: list, answer, hide, counts, the public shop and the erasure of a contact', async () => {
      const [{ id: contact }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Meena','+919812340000') RETURNING id", [account, owner]);
      const [{ id: order }] = await q<{ id: string }>("INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status) VALUES($1,'manual',$2,'INR',100,'fulfilled') RETURNING id", [account, contact]);
      await q("DELETE FROM shop_reviews WHERE account_id=$1 AND product_id=$2", [account, comb]);
      const { import_id: file } = await importReviews(ctx, 'sku,stars,date,text,name\nCOMB,2,2026-07-01,Broke soon,Zoya');
      await publishReviewImport(ctx, file!);
      const own = (tx: Parameters<Parameters<typeof withTenant>[1]>[0]) => loadProductReviews(tx, account, comb);
      const worker = <T,>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant<T>({ accountId: account, role: 'owner' }, fn, getWorkerPrisma());
      expect(await worker(own)).toEqual({ summary: { average: 2, count: 1 }, fromOrders: null, latest: [{ rating: 2, body: 'Broke soon', reviewer: 'Z.', date: '2026-07-01T12:00:00.000Z', imported: true }] });
      await q("INSERT INTO shop_reviews(account_id,product_id,order_id,contact_id,rating,status) VALUES($1,$2,$3,$4,5,'published')", [account, comb, order, contact]);
      const both = await worker(own);
      expect(both).toMatchObject({ summary: { average: 3.5, count: 2 }, fromOrders: { average: 5, count: 1 } });
      expect(both.latest.map((r) => r.imported)).toEqual([undefined, true]);
      const inShop = () => worker((tx) => loadShopReviews(tx, account, { best: false, productIds: [comb] }));
      expect((await inShop()).latest.map((r) => r.imported)).toEqual([undefined, true]);
      expect(await inShop()).toHaveProperty('someImported', true);

      const listed = (await listReviews(ctx, { status: null, before: null, productId: comb })).reviews;
      expect(listed.map((r) => r.imported)).toEqual([undefined, true]);
      expect(await replyReview(ctx, listed[1].id, 'Sorry, we send a new one.')).toMatchObject({ reply: 'Sorry, we send a new one.', imported: true });
      expect(await moderateReview(ctx, listed[1].id, 'hidden')).toMatchObject({ status: 'hidden' });
      expect(await worker(own)).not.toHaveProperty('fromOrders');
      expect(await inShop()).not.toHaveProperty('someImported');

      await requestContactErasure(ctx as Staff & { role: 'owner' }, contact);
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE tenant_id=$1 AND type='contact.erase' ORDER BY created_at DESC LIMIT 1", [account]);
      await runContactErasure(account, job.payload, job.id);
      expect(await q('SELECT 1 FROM contacts WHERE id=$1', [contact])).toEqual([]);
      expect(await q('SELECT source, contact_id FROM shop_reviews WHERE product_id=$1 ORDER BY source', [comb])).toEqual([{ source: 'import', contact_id: null }, { source: 'order', contact_id: null }]);
    });
  });
});
