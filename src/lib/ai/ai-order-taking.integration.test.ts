import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// v1.5-g on PostgreSQL as the worker: the AI order (prices from the database, the owner's cap, one live AI link per chat,
// replay-safe), the Razorpay link made once per customer message (Razorpay mocked), the one follow-up, tenancy and the
// new constraints.
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));
const h = vi.hoisted(() => {
  let n = 0;
  return {
    create: vi.fn(async (args: { referenceId: string; amountMinor: number }) => ({ outcome: 'created' as const, link: {
      id: `plink_A${++n}x${Date.now() % 100000}`, shortUrl: `https://rzp.io/l/t${n}`, status: 'created', amountMinor: args.amountMinor, amountPaidMinor: 0,
      currency: 'INR', referenceId: args.referenceId, expireBy: null, payments: [],
    } }) as unknown),
    fetchByReference: vi.fn(async () => null as unknown),
    sendText: vi.fn<(args: Record<string, unknown>) => Promise<{ whatsapp_message_id: string }>>(async () => ({ whatsapp_message_id: `wamid.fu.${++n}` })),
  };
});
vi.mock('@/lib/payments/razorpay', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/razorpay')>()), createPaymentLink: h.create, fetchPaymentLinkByReference: h.fetchByReference,
}));
vi.mock('@/lib/automations/meta-send', async (orig) => ({ ...(await orig<typeof import('@/lib/automations/meta-send')>()), engineSendText: h.sendText }));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { aiOrderId, AiOrderRefusal, createAiOrderTx } from '@/lib/commerce/manual-orders';
import { savePaymentProvider } from '@/lib/payments/providers';
import { aiPaymentReference } from '@/lib/payments/links';
import type { RichContext } from './agent-assets';
import type { SellItem } from './customer-context';
import { loadCustomerContextForReply } from './customer-context';
import { planCommerceReply } from './reply-commerce';
import { aiFollowupIntentKey, handleSalesFollowupJob } from './sales-followup';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const account = randomUUID(), other = randomUUID(), owner = randomUUID();
const buyer = randomUUID(), buyer2 = randomUUID(), otherBuyer = randomUUID(), conv = randomUUID(), conv2 = randomUUID(), otherConv = randomUUID();
const number = randomUUID(), product = randomUUID(), variant = randomUUID(), agentId = randomUUID();
let db: pg.Client;

const worker = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: account, role: 'owner' }, fn, getWorkerPrisma());
const order = (inbound: string, over: { qty?: number; max?: number; conversationId?: string; variantId?: string } = {}) =>
  worker((tx) => createAiOrderTx(tx, { accountId: account, conversationId: over.conversationId ?? conv, inboundMessageId: inbound,
    lines: [{ variantId: over.variantId ?? variant, qty: over.qty ?? 2 }], maxMinor: over.max ?? 1_000_000, now: new Date() }));
const refusal = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof AiOrderRefusal ? e.code : String(e)));
const reserved = async () => (await db.query('SELECT reserved FROM inventory_levels WHERE account_id=$1 AND variant_id=$2', [account, variant])).rows[0].reserved as number;
const ordersFor = async (inbound: string) => (await db.query('SELECT count(*)::int AS n FROM orders WHERE id=$1', [aiOrderId(account, inbound)])).rows[0].n as number;
const item: SellItem = { id: 'S1', productId: product, variantId: variant, name: 'Face oil', sku: 'OIL-15', retailerId: null, productUrl: 'https://app.example.test/s/x/p/1' };
const context = (maxMinor = 1_000_000): RichContext => ({ channel: 'whatsapp', agentId, assets: [], selling: true, items: [item],
  orderTaking: { maxMinor, followupText: 'Still want it?', agentId } });
const plan = (inbound: string, conversationId = conv, qty = 1) => planCommerceReply({ accountId: account, role: 'owner' }, {
  action: { type: 'payment_link', items: [{ id: 'S1', qty }] }, context: context(), text: 'Your order is ready', allow: { urls: [], origins: [] },
  healthWorkspace: false, reply: { conversationId, contactId: buyer, inboundMessageId: inbound } }, getWorkerPrisma());

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI order taking on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'AIORDER','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'AIORDER shop',$3),($2,'AIORDER other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes)
      VALUES($1,'INR',true,0,true,30),($2,'INR',true,0,true,30)`, [account, other]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [account, `aiorder-${account.slice(0, 8)}`]);
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Face oil','published',now())", [product, account]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'OIL-15',129900)", [variant, account, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,10)', [account, variant]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aiorder',$5,'connected',true)`, [number, account, owner, `pn-${account.slice(0, 8)}`, encrypt('token-test')]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer','919800000201'),($4,$5,$3,'Other','919800000202'),($6,$2,$3,'Buyer two','919800000203')",
      [buyer, account, owner, otherBuyer, other, buyer2]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5),($6,$2,$3,$7,$5)',
      [conv, account, owner, buyer, number, conv2, buyer2]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id) VALUES($1,$2,$3,$4)', [otherConv, other, owner, otherBuyer]);
    await q("INSERT INTO ai_agents(id,account_id,name,role,instructions,channels,order_max_minor,sales_followup_text) VALUES($1,$2,'Shop','sales','Sell.',ARRAY['whatsapp'],1000000,'Still want it?')",
      [agentId, account]);
    await withTenant({ accountId: account, userId: owner, role: 'owner' }, (tx) => savePaymentProvider(tx, account, { keyId: 'rzp_test_AbCdEf123456', keySecret: 'test-only-secret' }));
  });
  beforeEach(() => {
    vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true');
    vi.stubEnv('AI_SELLING_ENABLED', 'true');
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true');
    h.create.mockClear();
    h.sendText.mockClear();
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[account, other]]).catch(() => undefined);
      await db.query('DELETE FROM outbound_intents WHERE account_id = ANY($1::uuid[])', [[account, other]]).catch(() => undefined);
      await db.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[account, other]]).catch(() => undefined);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('prices from the database, holds the stock, queues the hold expiry, and a replay makes nothing more', async () => {
    const first = await order('wamid.o1');
    expect(first).toEqual({ orderId: aiOrderId(account, 'wamid.o1'), created: true });
    const row = (await db.query(`SELECT source, status, total_minor::int AS total, checkout_attempt, contact_id::text AS contact,
      reservation_expires_at > now() + interval '29 minutes' AS held FROM orders WHERE id=$1`, [first.orderId])).rows[0];
    expect(row).toEqual({ source: 'ai', status: 'awaiting_payment', total: 259800, checkout_attempt: 1, contact: buyer, held: true });
    expect((await db.query('SELECT unit_price_minor::int AS unit, quantity FROM order_items WHERE order_id=$1', [first.orderId])).rows).toEqual([{ unit: 129900, quantity: 2 }]);
    expect(await reserved()).toBe(2);
    expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE dedupe_key=$1 AND type='commerce.reservation_expiry'", [`resv-exp:${first.orderId}:1`])).rows[0].n).toBe(1);
    expect((await db.query("SELECT count(*)::int AS n FROM order_events WHERE order_id=$1 AND kind='ai_created'", [first.orderId])).rows[0].n).toBe(1);
    expect(await order('wamid.o1')).toEqual({ orderId: first.orderId, created: false });
    expect(await reserved()).toBe(2);
    await db.query("UPDATE orders SET status='cancelled' WHERE id=$1", [first.orderId]);
    await db.query('UPDATE inventory_levels SET reserved=0 WHERE account_id=$1', [account]);
  });

  it("refuses over the owner's cap, more than the stock, and another workspace's chat or variant, leaving nothing behind", async () => {
    expect(await refusal(order('wamid.o2', { max: 259799 }))).toBe('over_limit');
    expect(await refusal(order('wamid.o3', { qty: 0 }))).toBe('invalid_cart');
    expect(await refusal(order('wamid.o4', { qty: 10, max: 100_000_000 }))).toBe('ok');
    expect(await refusal(order('wamid.o5', { qty: 1, conversationId: conv2 }))).toBe('out_of_stock');
    expect(await refusal(order('wamid.o6', { conversationId: otherConv }))).toBe('contact_not_found');
    expect(await refusal(order('wamid.o7', { variantId: randomUUID() }))).not.toBe('ok');
    for (const inbound of ['wamid.o2', 'wamid.o3', 'wamid.o5', 'wamid.o6', 'wamid.o7']) expect(await ordersFor(inbound)).toBe(0);
    expect((await db.query('SELECT count(*)::int AS n FROM orders WHERE account_id=$1', [other])).rows[0].n).toBe(0);
    await db.query("UPDATE orders SET status='cancelled' WHERE id=$1", [aiOrderId(account, 'wamid.o4')]);
    await db.query('UPDATE inventory_levels SET reserved=0 WHERE account_id=$1', [account]);
  });

  it('makes the link once per customer message, queues one follow-up, and allows one live AI link per chat', async () => {
    const planned = await plan('wamid.p1');
    expect(planned).toMatchObject({ kind: 'link', text: expect.stringMatching(/^Your order is ready\nhttps:\/\/rzp\.io\/l\/t\d+$/), visible: 'Your order is ready\n[Payment link]' });
    const orderId = aiOrderId(account, 'wamid.p1');
    const link = (await db.query('SELECT status, amount_minor::int AS amount, order_id::text AS order_id, conversation_id::text AS conv, created_by FROM payment_links WHERE reference_id=$1',
      [aiPaymentReference(account, 'wamid.p1')])).rows;
    expect(link).toEqual([{ status: 'created', amount: 129900, order_id: orderId, conv, created_by: null }]);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.create.mock.calls[0][0]).toMatchObject({ amountMinor: 129900, referenceId: aiPaymentReference(account, 'wamid.p1') });
    expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE type='ai.sales_followup' AND dedupe_key=$1", [`ai-fu:${orderId}`])).rows[0].n).toBe(1);
    // A retry of the same turn: the same order and link, Razorpay not called again.
    expect(await plan('wamid.p1')).toEqual(planned);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect((await db.query('SELECT count(*)::int AS n FROM orders WHERE account_id=$1 AND id=$2', [account, orderId])).rows[0].n).toBe(1);
    // A new message in the same chat while that link is open: no second order, the cart link instead.
    const second = await plan('wamid.p2');
    expect(second).toMatchObject({ kind: 'link', cart: expect.anything() });
    expect(await ordersFor('wamid.p2')).toBe(0);
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('the follow-up goes once, only after the reply was accepted and while the customer stayed quiet', async () => {
    const orderId = aiOrderId(account, 'wamid.p1');
    const payload = { orderId, inboundMessageId: 'wamid.p1', agentId };
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi','wamid.p1',now() - interval '1 minute')", [account, conv]);
    expect(await handleSalesFollowupJob(account, payload)).toBe('reply_not_sent');
    await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')", [account, `${account}:ai-reply:wamid.p1`]);
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', '');
    expect(await handleSalesFollowupJob(account, payload)).toBe('switch_off');
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true');
    expect(await handleSalesFollowupJob(account, payload)).toBe('sent');
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText.mock.calls[0][0]).toMatchObject({ accountId: account, conversationId: conv, contactId: buyer, text: expect.stringMatching(/^Still want it\?\nhttps:\/\/rzp\.io\/l\/t\d+$/) });
    expect((await db.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${account}:${aiFollowupIntentKey(orderId)}`])).rows[0].status).toBe('accepted');
    expect(await handleSalesFollowupJob(account, payload)).toBe('already_sent');
    expect(h.sendText).toHaveBeenCalledTimes(1);
    // Another workspace never reads this order.
    expect(await handleSalesFollowupJob(other, payload)).toBe('not_ai_order');
  });

  it('a customer who wrote again, or a paid order, gets no follow-up', async () => {
    const third = await plan('wamid.p3', conv2);
    expect(third).toMatchObject({ kind: 'link' });
    const orderId = aiOrderId(account, 'wamid.p3');
    await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')", [account, `${account}:ai-reply:wamid.p3`]);
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','later','wamid.p3b',now() + interval '1 minute')", [account, conv2]);
    const payload = { orderId, inboundMessageId: 'wamid.p3', agentId };
    expect(await handleSalesFollowupJob(account, payload)).toBe('customer_replied');
    await db.query("UPDATE orders SET status='paid' WHERE id=$1", [orderId]);
    expect(await handleSalesFollowupJob(account, payload)).toBe('order_not_awaiting');
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('names the branches that hold an item only with the switch on and more than one active branch', async () => {
    const read = async () => (await loadCustomerContextForReply(account, buyer, conv, 'face oil', '', { photos: false, items: true }))?.block ?? '';
    expect(await read()).not.toContain('at:');
    await db.query("INSERT INTO stock_locations(account_id,name,is_default) VALUES($1,'Main store',true),($1,'Koramangala',false),($1,'Closed shop',false)", [account]);
    await db.query("UPDATE stock_locations SET active=false WHERE account_id=$1 AND name='Closed shop'", [account]);
    await db.query(`INSERT INTO stock_location_levels(account_id,location_id,variant_id,quantity)
      SELECT $1, id, $2, 3 FROM stock_locations WHERE account_id=$1 AND name IN ('Koramangala','Closed shop')`, [account, variant]);
    expect(await read()).toMatch(/Face oil.*, at: Main store, Koramangala$/m);
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', '');
    expect(await read()).not.toContain('at:');
  });

  it('the new checks hold and are validated', async () => {
    await expect(db.query('UPDATE ai_agents SET order_max_minor=0 WHERE id=$1', [agentId])).rejects.toThrow(/ai_agents_order_max_minor_check/);
    await expect(db.query("UPDATE ai_agents SET sales_followup_text='' WHERE id=$1", [agentId])).rejects.toThrow(/ai_agents_sales_followup_text_check/);
    await expect(db.query("UPDATE orders SET source='bogus' WHERE id=$1", [aiOrderId(account, 'wamid.p1')])).rejects.toThrow(/orders_source_check/);
    const checks = (await db.query(`SELECT conname, convalidated FROM pg_constraint WHERE conname = ANY($1) ORDER BY conname`,
      [['ai_agents_order_max_minor_check', 'ai_agents_sales_followup_text_check', 'orders_source_check']])).rows;
    expect(checks).toEqual([
      { conname: 'ai_agents_order_max_minor_check', convalidated: true },
      { conname: 'ai_agents_sales_followup_text_check', convalidated: true },
      { conname: 'orders_source_check', convalidated: true },
    ]);
  });
});
