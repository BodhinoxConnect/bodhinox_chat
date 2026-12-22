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
  type Link = { id: string; shortUrl: string; status: string; amountMinor: number; amountPaidMinor: number; currency: string; referenceId: string;
    expireBy: null; payments: { paymentId: string; amountMinor: number; status: string }[] };
  const links = new Map<string, Link>();
  const payments = new Map<string, Record<string, unknown>>();
  return {
    links,
    payments,
    next: () => ++n,
    create: vi.fn(async (args: { referenceId: string; amountMinor: number }) => {
      const link: Link = { id: `plink_A${++n}x${Date.now() % 100000}`, shortUrl: `https://rzp.io/l/t${n}`, status: 'created', amountMinor: args.amountMinor,
        amountPaidMinor: 0, currency: 'INR', referenceId: args.referenceId, expireBy: null, payments: [] };
      links.set(link.id, link);
      return { outcome: 'created' as const, link } as unknown;
    }),
    fetch: vi.fn(async (args: { id: string }) => { const link = links.get(args.id); if (!link) throw new Error('not found'); return link; }),
    fetchPayment: vi.fn(async (args: { id: string }) => { const p = payments.get(args.id); if (!p) throw new Error('not found'); return p; }),
    fetchByReference: vi.fn(async () => null as unknown),
    sendText: vi.fn<(args: Record<string, unknown>) => Promise<{ whatsapp_message_id: string }>>(async () => ({ whatsapp_message_id: `wamid.fu.${++n}` })),
    /** The real automations sender, for the tests that run the whole send path (Meta's HTTP call stubbed). */
    realSendText: null as null | ((args: Record<string, unknown>) => Promise<{ whatsapp_message_id: string }>),
  };
});
vi.mock('@/lib/payments/razorpay', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/razorpay')>()), createPaymentLink: h.create, fetchPaymentLinkByReference: h.fetchByReference,
  fetchPaymentLink: h.fetch, fetchPayment: h.fetchPayment,
}));
vi.mock('@/lib/automations/meta-send', async (orig) => {
  const actual = await orig<typeof import('@/lib/automations/meta-send')>();
  h.realSendText = actual.engineSendText as unknown as typeof h.realSendText;
  return { ...actual, engineSendText: h.sendText };
});

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { aiOrderId, AiOrderRefusal, createAiOrderTx } from '@/lib/commerce/manual-orders';
import { savePaymentProvider } from '@/lib/payments/providers';
import { aiPaymentReference } from '@/lib/payments/links';
import { verifyAndSettle } from '@/lib/payments/settle';
import { closeAiOrder, expireReservation } from '@/lib/commerce/checkout';
import { StoreError } from '@/lib/commerce/store-settings';
import { NotDispatchedError } from '@/lib/jobs/dispatch';
import type { RichContext } from './agent-assets';
import type { SellItem } from './customer-context';
import { loadCustomerContextForReply } from './customer-context';
import { closeAiOrderOfPlan, planCommerceReply } from './reply-commerce';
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
const buyer3 = randomUUID(), buyer4 = randomUUID(), buyer5 = randomUUID(), conv3 = randomUUID(), conv4 = randomUUID(), conv5 = randomUUID();
const buyer6 = randomUUID(), buyer7 = randomUUID(), conv6 = randomUUID(), conv7 = randomUUID();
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
    // A download: an AI order is only taken for a cart checkout would take with no address, shipping or buyer details.
    await q(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at,is_digital,digital_url)
      VALUES($1,$2,'Face oil','published',now(),true,'https://files.example.test/oil.pdf')`, [product, account]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor) VALUES($1,$2,$3,'OIL-15',129900)", [variant, account, product]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,10)', [account, variant]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aiorder',$5,'connected',true)`, [number, account, owner, `pn-${account.slice(0, 8)}`, encrypt('token-test')]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer','919800000201'),($4,$5,$3,'Other','919800000202'),($6,$2,$3,'Buyer two','919800000203')",
      [buyer, account, owner, otherBuyer, other, buyer2]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$4,$5,'Buyer three','919800000204'),($2,$4,$5,'Buyer four','919800000205'),($3,$4,$5,'Buyer five','919800000206')",
      [buyer3, buyer4, buyer5, account, owner]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5),($6,$2,$3,$7,$5)',
      [conv, account, owner, buyer, number, conv2, buyer2]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id) VALUES($1,$2,$3,$4)', [otherConv, other, owner, otherBuyer]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5),($6,$2,$3,$7,$5),($8,$2,$3,$9,$5)',
      [conv3, account, owner, buyer3, number, conv4, buyer4, conv5, buyer5]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$3,$4,'Buyer six','919800000207'),($2,$3,$4,'Buyer seven','919800000208')",
      [buyer6, buyer7, account, owner]);
    await q('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5),($6,$2,$3,$7,$5)',
      [conv6, account, owner, buyer6, number, conv7, buyer7]);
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
    // (without the order id: a link found from an earlier attempt may be with the customer, so it is never closed).
    const { aiOrderId: _made, ...rest } = planned as Record<string, unknown>;
    expect(_made).toBe(orderId);
    expect(await plan('wamid.p1')).toEqual(rest);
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

  const orderState = async (orderId: string) => (await db.query(
    'SELECT status, (SELECT array_agg(DISTINCT status) FROM stock_reservations r WHERE r.order_id=o.id) AS holds FROM orders o WHERE id=$1', [orderId])).rows[0];
  const cancelJobs = async (orderId: string) => (await db.query(`SELECT count(*)::int AS n FROM jobs j JOIN payment_links l ON l.id::text = j.payload->>'linkId'
    WHERE j.type='payments.cancel_link' AND l.order_id=$1`, [orderId])).rows[0].n as number;
  const linkOf = async (inbound: string) => (await db.query('SELECT id::text AS id, status, provider_link_id FROM payment_links WHERE reference_id=$1',
    [aiPaymentReference(account, inbound)])).rows[0] as { id: string; status: string; provider_link_id: string | null } | undefined;

  it('a payment link reply that certainly did not go closes its order at once, so the next request in the chat gets a payment link', async () => {
    const before = await reserved();
    const planned = await plan('wamid.c1', conv3);
    const orderId = aiOrderId(account, 'wamid.c1');
    expect(planned).toMatchObject({ kind: 'link', aiOrderId: orderId });
    expect(await reserved()).toBe(before + 1);
    // What auto-reply.ts does when the slot is lost (and reply-send.ts when the chat changed hands or Meta refused it).
    await closeAiOrderOfPlan(account, planned);
    expect(await orderState(orderId)).toEqual({ status: 'expired', holds: ['released'] });
    expect(await reserved()).toBe(before);
    expect(await cancelJobs(orderId)).toBe(1);
    // Its own event, not a payment link failure, and nobody is told Razorpay refused anything.
    expect((await db.query('SELECT kind, detail FROM order_events WHERE order_id=$1 AND kind = ANY($2) ORDER BY kind', [orderId, ['ai_reply_not_sent', 'released', 'payment_link_failed']])).rows)
      .toEqual([{ kind: 'ai_reply_not_sent', detail: null }, { kind: 'released', detail: 'ai_reply_not_sent' }]);
    expect((await db.query('SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND link=$2', [account, `/commerce/orders/${orderId}`])).rows[0].n).toBe(0);
    await closeAiOrderOfPlan(account, planned);
    expect(await cancelJobs(orderId)).toBe(1);
    // The customer asks again: a new order and a payment link, not link_exists.
    h.create.mockClear();
    const again = await plan('wamid.c2', conv3);
    expect(again).toMatchObject({ kind: 'link', text: expect.stringMatching(/https:\/\/rzp\.io\/l\/t\d+$/), aiOrderId: aiOrderId(account, 'wamid.c2') });
    expect(h.create).toHaveBeenCalledTimes(1);
    // A replay of the closed turn offers the cart link, never a second order.
    expect(await plan('wamid.c1', conv3)).toMatchObject({ kind: 'link', cart: expect.anything() });
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('the follow-up stands down for a member who took the chat, a cleared text, and a change just before the send; an unclear send is never repeated', async () => {
    const orderId = aiOrderId(account, 'wamid.c2');
    const payload = { orderId, inboundMessageId: 'wamid.c2', agentId };
    await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','buy','wamid.c2',now() - interval '5 minutes')", [account, conv3]);
    await db.query("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'accepted')", [account, `${account}:ai-reply:wamid.c2`]);
    const intent = `${account}:${aiFollowupIntentKey(orderId)}`;
    for (const [set, reset] of [['bot_paused=true', 'bot_paused=false'], ['ai_autoreply_disabled=true', 'ai_autoreply_disabled=false'],
      ['assigned_agent_id=$2', 'assigned_agent_id=NULL']] as const) {
      await db.query(`UPDATE conversations SET ${set} WHERE id=$1`, set.includes('$2') ? [conv3, owner] : [conv3]);
      expect(await handleSalesFollowupJob(account, payload)).toBe('taken_over');
      await db.query(`UPDATE conversations SET ${reset} WHERE id=$1`, [conv3]);
    }
    await db.query('UPDATE ai_agents SET sales_followup_text=NULL WHERE id=$1', [agentId]);
    expect(await handleSalesFollowupJob(account, payload)).toBe('no_text');
    await db.query("UPDATE ai_agents SET sales_followup_text='Still want it?' WHERE id=$1", [agentId]);
    expect(h.sendText).not.toHaveBeenCalled();
    // The order is paid between the decision and the send: the real sender's last check (beforeSend, right before Meta's
    // call) stands the send down, and Meta is never called.
    const meta = vi.fn(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.never' }] }), { status: 200 }));
    vi.stubGlobal('fetch', meta);
    try {
      h.sendText.mockImplementationOnce(async (args) => {
        await db.query("UPDATE orders SET status='paid' WHERE id=$1", [orderId]);
        return h.realSendText!(args);
      });
      expect(await handleSalesFollowupJob(account, payload)).toBe('order_not_awaiting');
      expect(meta).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await db.query("UPDATE orders SET status='awaiting_payment' WHERE id=$1", [orderId]);
    }
    expect((await db.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [intent])).rows[0].status).toBe('failed');
    expect((await db.query("SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [conv3])).rows[0].n).toBe(0);
    // Refused before the provider: finished, not a failed job.
    await db.query('DELETE FROM outbound_intents WHERE idempotency_key=$1', [intent]);
    h.sendText.mockRejectedValueOnce(new NotDispatchedError('no number'));
    expect(await handleSalesFollowupJob(account, payload)).toBe('provider_rejected');
    // An unclear send: kept for review, and the job's next run sends nothing.
    await db.query('DELETE FROM outbound_intents WHERE idempotency_key=$1', [intent]);
    h.sendText.mockClear();
    h.sendText.mockRejectedValueOnce(new Error('socket hang up'));
    expect(await handleSalesFollowupJob(account, payload)).toBe('outcome_unknown');
    expect((await db.query('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [intent])).rows[0].status).toBe('unknown');
    expect(await handleSalesFollowupJob(account, payload)).toBe('outcome_unknown');
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });

  it('a paid Razorpay link settles the AI order and commits its stock', async () => {
    const orderId = aiOrderId(account, 'wamid.c2');
    const link = (await linkOf('wamid.c2'))!;
    const remote = h.links.get(link.provider_link_id!)!;
    const paymentId = `pay_A${h.next()}x${Date.now() % 100000}`;
    h.payments.set(paymentId, { id: paymentId, amountMinor: remote.amountMinor, currency: 'INR', status: 'captured', captured: true, method: 'upi',
      amountRefundedMinor: 0, createdAt: Math.floor(Date.now() / 1000) });
    remote.payments.push({ paymentId, amountMinor: remote.amountMinor, status: 'captured' });
    remote.status = 'paid';
    remote.amountPaidMinor = remote.amountMinor;
    await verifyAndSettle(account, link.id);
    expect(await orderState(orderId)).toEqual({ status: 'paid', holds: ['committed'] });
    expect((await linkOf('wamid.c2'))!.status).toBe('paid');
  });

  it('an AI order awaiting payment without a link still blocks a second one; the hold expiry releases it and cancels its link', async () => {
    const before = await reserved();
    // The link create threw before its row existed: only the order shows the chat already has one.
    expect(await order('wamid.d1', { conversationId: conv4, qty: 1 })).toMatchObject({ created: true });
    expect(await plan('wamid.d2', conv4)).toMatchObject({ kind: 'link', cart: expect.anything() });
    expect(await ordersFor('wamid.d2')).toBe(0);
    await db.query("UPDATE orders SET reservation_expires_at=now() - interval '1 minute' WHERE id=$1", [aiOrderId(account, 'wamid.d1')]);
    await expireReservation(account, { orderId: aiOrderId(account, 'wamid.d1'), attempt: 1 });
    expect(await orderState(aiOrderId(account, 'wamid.d1'))).toEqual({ status: 'expired', holds: ['released'] });
    expect(await reserved()).toBe(before);
    // Now the chat may take an order with a link; its expiry releases the stock and queues the link's cancel once.
    const planned = await plan('wamid.d3', conv4);
    const orderId = aiOrderId(account, 'wamid.d3');
    expect(planned).toMatchObject({ kind: 'link', aiOrderId: orderId });
    await db.query("UPDATE orders SET reservation_expires_at=now() - interval '1 minute' WHERE id=$1", [orderId]);
    await expireReservation(account, { orderId, attempt: 1 });
    expect(await orderState(orderId)).toEqual({ status: 'expired', holds: ['released'] });
    expect(await reserved()).toBe(before);
    expect(await cancelJobs(orderId)).toBe(1);
  });

  it('an unknown Razorpay create hands the chat over, keeps the hold, and a replay adopts the link Razorpay holds instead of creating again', async () => {
    const before = await reserved();
    h.create.mockClear();
    h.fetchByReference.mockClear();
    h.create.mockResolvedValueOnce({ outcome: 'unknown' });
    expect(await plan('wamid.u1', conv5)).toMatchObject({ kind: 'handoff', reason: 'payment_unclear' });
    expect((await linkOf('wamid.u1'))!.status).toBe('unknown');
    expect(await orderState(aiOrderId(account, 'wamid.u1'))).toEqual({ status: 'awaiting_payment', holds: ['held'] });
    expect(await reserved()).toBe(before + 1);
    expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE type='ai.sales_followup' AND dedupe_key=$1", [`ai-fu:${aiOrderId(account, 'wamid.u1')}`])).rows[0].n).toBe(0);
    // Still unclear while Razorpay cannot be asked: the hand-over again, no create.
    h.fetchByReference.mockRejectedValueOnce(new Error('timeout'));
    expect(await plan('wamid.u1', conv5)).toMatchObject({ kind: 'handoff' });
    // Razorpay did make it: the replay looks it up by reference and adopts it, no second create, nothing to close.
    h.fetchByReference.mockResolvedValueOnce({ id: `plink_U${h.next()}`, shortUrl: 'https://rzp.io/l/u1', status: 'created', amountMinor: 129900,
      amountPaidMinor: 0, currency: 'INR', referenceId: aiPaymentReference(account, 'wamid.u1'), expireBy: null, payments: [] });
    const adopted = await plan('wamid.u1', conv5);
    expect(adopted).toMatchObject({ kind: 'link', text: 'Your order is ready\nhttps://rzp.io/l/u1' });
    expect(adopted).not.toHaveProperty('aiOrderId');
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('Razorpay refusing the link closes the order and tells the owner in words for an AI order; another refusal leaves it to its hold', async () => {
    const before = await reserved();
    h.create.mockResolvedValueOnce({ outcome: 'rejected', reason: 'invalid_request', httpStatus: 400 });
    expect(await plan('wamid.r1', conv6)).toMatchObject({ kind: 'link', cart: expect.anything() });
    const orderId = aiOrderId(account, 'wamid.r1');
    expect(await orderState(orderId)).toEqual({ status: 'expired', holds: ['released'] });
    expect(await reserved()).toBe(before);
    expect((await db.query("SELECT detail FROM order_events WHERE order_id=$1 AND kind='payment_link_failed'", [orderId])).rows).toEqual([{ detail: 'provider_rejected' }]);
    const bodies = (await db.query('SELECT body FROM notifications WHERE account_id=$1 AND link=$2', [account, `/commerce/orders/${orderId}`])).rows.map((r) => r.body as string);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('taken by the AI agent');
    expect(bodies[0]).not.toContain('customer was told');
    // Not a Razorpay refusal (a reference conflict, a link that exists, a bad expiry, no target): left to its hold, nobody told.
    expect(await order('wamid.r2', { conversationId: conv6, qty: 1 })).toMatchObject({ created: true });
    for (const code of ['reference_conflict', 'link_exists', 'invalid_expiry', 'target_not_found'])
      expect(await closeAiOrder(account, aiOrderId(account, 'wamid.r2'), code)).toBe(false);
    expect(await orderState(aiOrderId(account, 'wamid.r2'))).toEqual({ status: 'awaiting_payment', holds: ['held'] });
    expect((await db.query('SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND link=$2', [account, `/commerce/orders/${aiOrderId(account, 'wamid.r2')}`])).rows[0].n).toBe(0);
    // A storefront order is never closed by the AI path.
    expect(await closeAiOrder(account, randomUUID(), 'reply_not_sent')).toBe(false);
    expect(await closeAiOrder(account, aiOrderId(account, 'wamid.r2'), 'reply_not_sent')).toBe(true);
    expect(await reserved()).toBe(before);
    // No connected provider takes the order's currency: closed at once, one time, and the owner is told why.
    expect(await order('wamid.r3', { conversationId: conv6, qty: 1 })).toMatchObject({ created: true });
    const refused = aiOrderId(account, 'wamid.r3');
    expect(await closeAiOrder(account, refused, 'currency_unsupported')).toBe(true);
    expect(await closeAiOrder(account, refused, 'currency_unsupported')).toBe(false);
    expect(await orderState(refused)).toEqual({ status: 'expired', holds: ['released'] });
    expect(await reserved()).toBe(before);
    expect((await db.query('SELECT body FROM notifications WHERE account_id=$1 AND link=$2', [account, `/commerce/orders/${refused}`])).rows)
      .toEqual([{ body: expect.stringContaining('no connected payment provider accepts this currency') }]);
  });

  it('a cart that needs shipping, an address or buyer details gets the cart link and no order', async () => {
    await db.query('UPDATE shop_products SET is_digital=false, digital_url=NULL WHERE id=$1', [product]);
    try {
      expect(await refusal(order('wamid.s1', { conversationId: conv7, qty: 1 }))).toBe('needs_checkout');
      h.create.mockClear();
      expect(await plan('wamid.s2', conv7)).toMatchObject({ kind: 'link', cart: expect.anything() });
      expect(h.create).not.toHaveBeenCalled();
    } finally {
      await db.query("UPDATE shop_products SET is_digital=true, digital_url='https://files.example.test/oil.pdf' WHERE id=$1", [product]);
    }
    await db.query(`INSERT INTO shop_buyer_settings(account_id,custom_fields) VALUES($1,$2::jsonb)`,
      [account, JSON.stringify([{ id: 'f1', label: 'Licence holder', type: 'text', required: true, options: [] }])]);
    try {
      expect(await refusal(order('wamid.s3', { conversationId: conv7, qty: 1 }))).toBe('needs_checkout');
    } finally {
      await db.query('DELETE FROM shop_buyer_settings WHERE account_id=$1', [account]);
    }
    for (const inbound of ['wamid.s1', 'wamid.s2', 'wamid.s3']) expect(await ordersFor(inbound)).toBe(0);
  });

  it("applies checkout's per-contact hold caps", async () => {
    const open = [randomUUID(), randomUUID(), randomUUID()];
    for (const id of open)
      await db.query(`INSERT INTO orders(id,account_id,source,contact_id,currency,subtotal_minor,shipping_minor,tax_minor,tax_inclusive,total_minor,status,priced_at,reservation_expires_at)
        VALUES($1,$2,'storefront',$3,'INR',100,0,0,true,100,'awaiting_payment',now(),now() + interval '20 minutes')`, [id, account, buyer7]);
    const code = await worker((tx) => createAiOrderTx(tx, { accountId: account, conversationId: conv7, inboundMessageId: 'wamid.h1',
      lines: [{ variantId: variant, qty: 1 }], maxMinor: 1_000_000, now: new Date() })).then(() => 'ok', (e: unknown) => (e instanceof StoreError ? e.code : String(e)));
    expect(code).toBe('too_many_open_orders');
    expect(await ordersFor('wamid.h1')).toBe(0);
    await db.query("UPDATE orders SET status='cancelled' WHERE id = ANY($1::uuid[])", [open]);
  });
});
