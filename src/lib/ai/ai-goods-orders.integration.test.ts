import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// left-d on PostgreSQL as the worker: the AI's order for goods that ship. The summary uses checkout's own total for the
// customer's own address, only the confirm button places the order, once, and every refusal ends in the cart link. Razorpay
// and Meta are never called: placing only queues the checkout link job.
vi.mock('@/lib/billing/entitlements', async (original) => ({
  ...(await original<typeof import('@/lib/billing/entitlements')>()), requireFeature: vi.fn(async () => {}),
}));

import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { expireReservation } from '@/lib/commerce/checkout';
import { StoreError } from '@/lib/commerce/store-settings';
import { savePaymentProvider } from '@/lib/payments/providers';
import { encrypt } from '@/lib/whatsapp/encryption';
import { loadRichContext, type AiGoodsOrder, type RichContext, type RichPlan } from './agent-assets';
import type { SellItem } from './customer-context';
import { goodsOrderSessionId, loadDeliveryAddressTx, openAiGoodsOrder, parseGoodsOrderTapId, planGoodsOrderTap } from './goods-order';
import { extractAction } from './reply-actions';
import { closeAiOrderOfPlan, planCommerceReply } from './reply-commerce';
import { readAiSettings, writeAiSettings } from './settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), number = randomUUID();
const product = randomUUID(), variant = randomUUID(), agentId = randomUUID();
const PRICE = 50_000, FEE = 6_000;
let db: pg.Client;
let n = 0;

type Chat = { contactId: string; conversationId: string };
const ctx = { accountId: account, role: 'owner' as const };
const inboundId = () => `wamid.goods.${++n}`;
/** A customer with one WhatsApp chat. */
async function chat(accountId = account): Promise<Chat> {
  const contactId = randomUUID(), conversationId = randomUUID();
  await db.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer',$4)", [contactId, accountId, owner, `9198001${String(++n).padStart(5, '0')}`]);
  await db.query('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5)',
    [conversationId, accountId, owner, contactId, accountId === account ? number : null]);
  return { contactId, conversationId };
}
const saveAddress = (contactId: string, over: { name?: string; line1?: string; pin?: string; age?: string; accountId?: string; country?: string } = {}) =>
  db.query(`INSERT INTO shop_customer_addresses(account_id,contact_id,name,phone,line1,city,state,postal_code,country,created_at,updated_at)
    VALUES($1,$2,$3,'+919800000201',$4,'Bengaluru','Karnataka',$5,$6,now() - $7::interval,now() - $7::interval)`,
  [over.accountId ?? account, contactId, over.name ?? 'Asha Rao', over.line1 ?? '12 Secret Street', over.pin ?? '560001', over.country ?? 'IN', over.age ?? '1 day']);
const shareAddress = (conversationId: string, name: string, age = '1 hour', street = 'Chat Road') =>
  db.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,interactive_payload,created_at)
    VALUES($1,$2,'customer','interactive','address',$3,$4::jsonb,now() - $5::interval)`,
  [account, conversationId, inboundId(), JSON.stringify({ address: { name, phone_number: '9800000299', in_pin_code: '560002', house_number: '7', address: street, city: 'Mysuru', state: 'Karnataka' } }), age]);

const item: SellItem = { id: 'S1', productId: product, variantId: variant, name: 'Kurta', sku: 'KUR-1', retailerId: null, productUrl: 'https://app.example.test/s/x/p/1' };
const taking = (over: Partial<NonNullable<RichContext['orderTaking']>> = {}) => ({ maxMinor: 1_000_000, followupText: 'Still want it?', agentId, goods: true, ...over });
const plan = (c: Chat, over: { inbound?: string; qty?: number; orderTaking?: RichContext['orderTaking'] } = {}) => planCommerceReply(ctx, {
  action: { type: 'payment_link', items: [{ id: 'S1', qty: over.qty ?? 1 }] },
  context: { channel: 'whatsapp', agentId, assets: [], selling: true, items: [item], orderTaking: over.orderTaking ?? taking() },
  text: 'Here you go', allow: { urls: [], origins: [] }, healthWorkspace: false, reply: { ...c, inboundMessageId: over.inbound ?? inboundId() },
}, getWorkerPrisma());
type Summary = Extract<RichPlan, { kind: 'interactive' }> & { goodsOrder: AiGoodsOrder };
/** Step 1 as the sender runs it: the summary is planned and its session opened. */
async function confirmable(c: Chat, over: Parameters<typeof plan>[1] = {}): Promise<Summary> {
  const planned = await plan(c, over);
  expect(planned).toMatchObject({ kind: 'interactive', goodsOrder: expect.anything() });
  await openAiGoodsOrder(account, (planned as Summary).goodsOrder);
  return planned as Summary;
}
const yesId = (p: Summary) => (p.payload.kind === 'buttons' ? p.payload.buttons[0].id : '');
const tap = (c: Chat, id: string, over: { inbound?: string; maxMinor?: number } = {}) => planGoodsOrderTap(ctx, {
  tap: parseGoodsOrderTapId(id)!, orderTaking: taking(over.maxMinor ? { maxMinor: over.maxMinor } : {}), reply: { ...c, inboundMessageId: over.inbound ?? inboundId() },
});
const ordersOf = async (c: Chat) => (await db.query(`SELECT id::text AS id, source, status, shipping_minor::int AS shipping, total_minor::int AS total, shipping_address AS address,
  storefront_session_id::text AS session, conversation_id::text AS conv FROM orders WHERE contact_id=$1 ORDER BY created_at`, [c.contactId])).rows;
const sessionsOf = async (c: Chat) => (await db.query('SELECT id::text AS id, cart, address, order_id::text AS order_id, revoked_at FROM storefront_sessions WHERE contact_id=$1', [c.contactId])).rows;
const reserved = async () => (await db.query('SELECT reserved FROM inventory_levels WHERE account_id=$1 AND variant_id=$2', [account, variant])).rows[0].reserved as number;
/** A refusal at plan time: the cart link, and nothing written. */
async function expectCartLink(c: Chat, over: Parameters<typeof plan>[1] = {}) {
  const planned = await plan(c, over);
  expect(planned).toMatchObject({ kind: 'link', cart: expect.anything() });
  expect(planned?.text).toContain('Here you go\n');
  expect(await sessionsOf(c)).toEqual([]);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('AI orders for goods that ship on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'AIGOODS','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'AIGOODS shop',$3),($2,'AIGOODS other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q(`INSERT INTO commerce_settings(account_id,currency,prices_include_tax,default_tax_rate_bps,checkout_enabled,reservation_minutes)
      VALUES($1,'INR',true,0,true,30),($2,'INR',true,0,true,30)`, [account, other]);
    await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [account, `aigoods-${account.slice(0, 8)}`]);
    await q("INSERT INTO shipping_rates(account_id,name,country,fee_minor,tax_rate_bps) VALUES($1,'India','IN',$2,0)", [account, FEE]);
    await q("INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at) VALUES($1,$2,'Kurta','published',now())", [product, account]);
    await q("INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,weight_grams) VALUES($1,$2,$3,'KUR-1',$4,500)", [variant, account, product, PRICE]);
    await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,50)', [account, variant]);
    await q(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aigoods',$5,'connected',true)`, [number, account, owner, `pn-${account.slice(0, 8)}`, encrypt('token-test')]);
    await q("INSERT INTO ai_agents(id,account_id,name,role,instructions,channels,order_max_minor) VALUES($1,$2,'Shop','sales','Sell.',ARRAY['whatsapp'],1000000)", [agentId, account]);
    await withTenant({ accountId: account, userId: owner, role: 'owner' }, (tx) => savePaymentProvider(tx, account, { keyId: 'rzp_test_AbCdEf123456', keySecret: 'test-only-secret' }));
  });
  beforeEach(() => {
    for (const name of ['AI_RICH_REPLIES_ENABLED', 'AI_SELLING_ENABLED', 'AI_ORDER_TAKING_ENABLED']) vi.stubEnv(name, 'true');
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[account, other]]).catch(() => undefined);
      await db.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[account, other]]).catch(() => undefined);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]).catch(() => undefined);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('no known address: the cart link, no summary session and no order', async () => {
    const c = await chat();
    const inbound = inboundId();
    await expectCartLink(c, { inbound });
    expect((await db.query('SELECT 1 FROM storefront_sessions WHERE id=$1', [await goodsOrderSessionId(account, inbound)])).rowCount).toBe(0);
    expect(await ordersOf(c)).toEqual([]);
  });

  it("adds the shipping, shows the full total and only a short address, and the tap places checkout's own order", async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    const inbound = inboundId();
    const before = await reserved();
    vi.stubEnv('CLICK_DETAILS_ENABLED', 'true'); // backlog 313 c: the link's source is stored
    const summary = await confirmable(c, { inbound, qty: 2 });
    const total = 2 * PRICE + FEE, session = await goodsOrderSessionId(account, inbound);
    expect((await db.query('SELECT source FROM storefront_sessions WHERE id=$1', [session])).rows).toEqual([{ source: 'ai' }]);
    expect(yesId(summary)).toBe(`ai:order:${session}:${total}`);
    expect(summary.text).toContain('2 × Kurta');
    expect(summary.text).toContain('₹60.00');
    expect(summary.text).toContain('₹1,060.00');
    expect(summary.text).toContain('Asha Rao, Bengaluru 560001');
    expect(summary.text).not.toMatch(/Secret Street|9800000201|Here you go/);
    // The AI activity log keeps no name, city or PIN.
    expect(summary.visible).toContain('[Delivery address]');
    expect(summary.visible).not.toMatch(/Asha|560001/);
    // Until the tap: no order, no stock held, no reminder or cart job, and nothing to pay.
    expect(await ordersOf(c)).toEqual([]);
    expect(await reserved()).toBe(before);
    expect((await db.query("SELECT count(*)::int AS n FROM jobs WHERE tenant_id=$1 AND payload::text LIKE '%' || $2 || '%'", [account, session])).rows[0].n).toBe(0);

    const answer = await tap(c, yesId(summary));
    const [order, ...more] = await ordersOf(c);
    expect(more).toEqual([]);
    expect(order).toMatchObject({ source: 'ai', status: 'awaiting_payment', shipping: FEE, total, session, conv: c.conversationId,
      address: { name: 'Asha Rao', line1: '12 Secret Street', city: 'Bengaluru', postal_code: '560001', country: 'IN' } });
    expect(answer).toMatchObject({ kind: 'link', aiOrderId: order.id });
    expect(answer.text).toMatch(/\nhttps?:\/\/\S+$/);
    expect(answer.visible).toMatch(/\n\[Payment link\]$/);
    expect(await reserved()).toBe(before + 2);
    expect((await db.query('SELECT type FROM jobs WHERE dedupe_key = ANY($1) ORDER BY type', [[`resv-exp:${order.id}:1`, `colink:${order.id}:1`]])).rows.map((r) => r.type))
      .toEqual(['commerce.create_checkout_link', 'commerce.reservation_expiry']);
    expect((await db.query("SELECT count(*)::int AS n FROM order_events WHERE order_id=$1 AND kind='ai_created'", [order.id])).rows[0].n).toBe(1);
    // One live AI order per chat: a new request gets the cart link while this one awaits payment.
    expect(await plan(c)).toMatchObject({ kind: 'link', cart: expect.anything() });
    expect(await ordersOf(c)).toHaveLength(1);
  });

  it('uses the newer of the saved address and the one shared in this chat, and never another chat or customer', async () => {
    const newer = await chat();
    await saveAddress(newer.contactId, { age: '1 day' });
    await shareAddress(newer.conversationId, 'Chat Name', '1 hour');
    expect((await plan(newer) as Summary).goodsOrder.address).toMatchObject({ name: 'Chat Name', line1: '7, Chat Road', city: 'Mysuru', postal_code: '560002', phone: '9800000299' });

    const older = await chat();
    await saveAddress(older.contactId, { age: '1 hour' });
    await shareAddress(older.conversationId, 'Chat Name', '1 day');
    expect((await plan(older) as Summary).goodsOrder.address).toMatchObject({ name: 'Asha Rao', postal_code: '560001' });

    // The newer one cannot be used whole: never the older one instead, and never a cut street.
    const long = await chat();
    await saveAddress(long.contactId, { age: '1 day' });
    await shareAddress(long.conversationId, 'Chat Name', '1 hour', 'x'.repeat(256));
    await expectCartLink(long);

    // Shared more than 30 days ago, or by someone else: not used.
    const stale = await chat();
    await shareAddress(stale.conversationId, 'Chat Name', '31 days');
    await expectCartLink(stale);
    await expectCartLink(await chat());
    // A chat id that is not this contact's.
    await expectCartLink({ contactId: stale.contactId, conversationId: newer.conversationId });
  });

  it('two addresses that would read the same in the summary: the customer picks on the page', async () => {
    const c = await chat();
    await saveAddress(c.contactId, { line1: '12 Secret Street' });
    await saveAddress(c.contactId, { line1: '12, secret street', age: '2 days' });
    await saveAddress(c.contactId, { line1: '9 Office Road', pin: '560009', age: '3 days' });
    expect(await plan(c)).toMatchObject({ kind: 'interactive' });
    await saveAddress(c.contactId, { line1: '40 Other Street', age: '4 days' });
    await expectCartLink(c);
  });

  it('two summaries of one chat tapped at the same moment leave one live order', async () => {
    for (let round = 0; round < 3; round++) {
      const c = await chat();
      await saveAddress(c.contactId);
      const before = await reserved();
      const first = yesId(await confirmable(c)), second = yesId(await confirmable(c, { qty: 2 }));
      expect(first).not.toBe(second);
      const answers = await Promise.all([tap(c, first), tap(c, second)]);
      const live = (await ordersOf(c)).filter((o) => o.status === 'awaiting_payment');
      expect(live).toHaveLength(1);
      expect(answers.filter((p) => p.kind === 'link' && p.aiOrderId === live[0].id)).toHaveLength(1);
      expect(answers.filter((p) => p.text.includes('already have an order waiting'))).toHaveLength(1);
      expect(await reserved()).toBe(before + (live[0].total === PRICE + FEE ? 1 : 2));
    }
  });

  it('a repeated tap, also at the same moment, makes one order and holds the stock once', async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    const before = await reserved();
    const id = yesId(await confirmable(c));
    const both = await Promise.all([tap(c, id), tap(c, id)]);
    const again = await tap(c, id);
    const orders = await ordersOf(c);
    expect(orders).toHaveLength(1);
    expect(await reserved()).toBe(before + 1);
    expect(both.filter((p) => p.kind === 'link' && p.aiOrderId === orders[0].id)).toHaveLength(1);
    for (const p of [...both, again]) expect(p).toMatchObject({ kind: 'link', visible: expect.stringContaining('[Payment link]') });
    // The later answer never closes the order the first one offered.
    expect(again).not.toHaveProperty('aiOrderId');
    expect(again.text).toContain('already waiting for payment');
    await db.query("UPDATE orders SET status='paid' WHERE id=$1", [orders[0].id]);
    const done = await tap(c, id);
    expect(done.text).toContain('already placed');
    expect(done.text).not.toContain('http');
  });

  it('a price from the model or an edited button never counts: the customer finishes on the page', async () => {
    for (const extra of ['"price":1', '"amount":1', '"total":1'])
      expect(extractAction(`Ok [[ACTION {"type":"payment_link","items":[{"id":"S1","qty":1}],${extra}}]]`).action ?? null).toBeNull();
    const c = await chat();
    await saveAddress(c.contactId);
    const summary = await confirmable(c);
    const { sessionId, totalMinor } = summary.goodsOrder;
    const [stored] = await sessionsOf(c);
    const forged = await tap(c, `ai:order:${sessionId}:${totalMinor - 1}`);
    expect(forged).toMatchObject({ kind: 'link', visible: expect.stringContaining('[Cart link]'), cart: { sessionId, lines: [{ variantId: variant, qty: 1 }] } });
    // The price changed after the summary: the old total is not taken either.
    await db.query('UPDATE shop_variants SET price_minor=$2 WHERE id=$1', [variant, PRICE + 100]);
    try {
      expect(await tap(c, yesId(summary))).toMatchObject({ kind: 'link', cart: { sessionId } });
    } finally {
      await db.query('UPDATE shop_variants SET price_minor=$2 WHERE id=$1', [variant, PRICE]);
    }
    // A limit lowered meanwhile, and cash on delivery chosen on the page.
    expect(await tap(c, yesId(summary), { maxMinor: totalMinor - 1 })).toMatchObject({ kind: 'link', cart: { sessionId } });
    await db.query("UPDATE storefront_sessions SET payment_method='cod' WHERE id=$1", [sessionId]);
    expect(await tap(c, yesId(summary))).toMatchObject({ kind: 'link', cart: { sessionId } });
    await db.query("UPDATE storefront_sessions SET payment_method='online' WHERE id=$1", [sessionId]);
    expect(await ordersOf(c)).toEqual([]);
    expect(await sessionsOf(c)).toEqual([stored]);
  });

  it('anything checkout could not take as shown gets the cart link and writes nothing', async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    // The items alone are under the limit; with shipping they are not.
    await expectCartLink(c, { orderTaking: taking({ maxMinor: PRICE + FEE - 1 }) });
    expect(await plan(c, { orderTaking: taking({ maxMinor: PRICE + FEE }) })).toMatchObject({ kind: 'interactive' });
    await db.query('UPDATE inventory_levels SET on_hand=reserved+1 WHERE account_id=$1 AND variant_id=$2', [account, variant]);
    await expectCartLink(c, { qty: 2 });
    await db.query('UPDATE inventory_levels SET on_hand=50 WHERE account_id=$1 AND variant_id=$2', [account, variant]);
    // No shipping rate for the address.
    const abroad = await chat();
    await saveAddress(abroad.contactId, { country: 'SG', pin: '018956' });
    await expectCartLink(abroad);
    // A buyer detail checkout requires.
    await db.query('INSERT INTO shop_buyer_settings(account_id,custom_fields) VALUES($1,$2::jsonb)',
      [account, JSON.stringify([{ id: 'f1', label: 'Gate code', type: 'text', required: true, options: [] }])]);
    try { await expectCartLink(c); } finally { await db.query('DELETE FROM shop_buyer_settings WHERE account_id=$1', [account]); }
    // A delivery date the shop asks for: only a cart that ships needs one.
    await db.query('INSERT INTO shop_buyer_settings(account_id,delivery_date_enabled,lead_days,window_days) VALUES($1,true,1,7)', [account]);
    try { await expectCartLink(c); } finally { await db.query('DELETE FROM shop_buyer_settings WHERE account_id=$1', [account]); }
    // Razorpay not connected.
    await db.query('UPDATE payment_providers SET account_id=$2 WHERE account_id=$1', [account, other]);
    try { await expectCartLink(c); } finally { await db.query('UPDATE payment_providers SET account_id=$2 WHERE account_id=$1', [other, account]); }
    expect(await ordersOf(c)).toEqual([]);
  });

  it("a confirm id works only in its own workspace, for its own contact and chat, and another workspace's address is never read", async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    const id = yesId(await confirmable(c));
    const stranger = await chat();
    // The same customer's chat with the shop's other number.
    const secondNumber = randomUUID(), secondChat = randomUUID();
    await db.query(`INSERT INTO whatsapp_config(id,account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,'waba-aigoods',$5,'connected',false)`, [secondNumber, account, owner, `pn2-${account.slice(0, 8)}`, encrypt('token-test')]);
    await db.query('INSERT INTO conversations(id,account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4,$5)', [secondChat, account, owner, c.contactId, secondNumber]);
    const foreign = await chat(other);
    const refused = [
      await tap(stranger, id),
      await tap({ contactId: c.contactId, conversationId: secondChat }, id),
      await planGoodsOrderTap({ accountId: other, role: 'owner' }, { tap: parseGoodsOrderTapId(id)!, orderTaking: taking(), reply: { ...c, inboundMessageId: inboundId() } }),
      await planGoodsOrderTap({ accountId: other, role: 'owner' }, { tap: parseGoodsOrderTapId(id)!, orderTaking: taking(), reply: { ...foreign, inboundMessageId: inboundId() } }),
    ];
    for (const p of refused) {
      expect(p.text).toContain('no longer valid');
      expect(p.text).not.toContain('http');
    }
    expect((await db.query('SELECT count(*)::int AS n FROM orders WHERE contact_id = ANY($1::uuid[])', [[c.contactId, stranger.contactId, foreign.contactId]])).rows[0].n).toBe(0);
    // The other workspace's contact id and address, used from this one: not found.
    await saveAddress(foreign.contactId, { accountId: other, name: 'Other Shop' });
    await expectCartLink(stranger);
    await expectCartLink({ contactId: foreign.contactId, conversationId: stranger.conversationId });
    expect(await withTenant(ctx, (tx) => loadDeliveryAddressTx(tx, account, foreign.contactId, foreign.conversationId), getWorkerPrisma())).toBeNull();
    expect(await withTenant({ accountId: other, role: 'owner' }, (tx) => loadDeliveryAddressTx(tx, other, foreign.contactId, foreign.conversationId), getWorkerPrisma()))
      .toMatchObject({ name: 'Other Shop' });
  });

  it('is off by default: the reply context says goods false, and without the switch the setting is not read', async () => {
    const agent = { id: agentId, rich_replies: true, selling: true, order_max_minor: 1_000_000, sales_followup_text: null };
    const read = async () => (await loadRichContext(ctx, agent, 'whatsapp', getWorkerPrisma()))?.orderTaking;
    expect(await read()).toEqual({ maxMinor: 1_000_000, followupText: null, agentId, goods: false });
    const c = await chat();
    await saveAddress(c.contactId);
    await expectCartLink(c, { orderTaking: await read() });
    await db.query('INSERT INTO ai_workspace_settings(account_id,goods_orders_enabled) VALUES($1,true)', [account]);
    try {
      expect((await read())?.goods).toBe(true);
      vi.stubEnv('AI_ORDER_TAKING_ENABLED', '');
      expect(await read()).toBeUndefined();
    } finally {
      await db.query('DELETE FROM ai_workspace_settings WHERE account_id=$1', [account]);
    }
  });

  it('an answer that did not go closes its order; an unpaid one ends with its hold; both leave room for a new summary', async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    const before = await reserved();
    const id = yesId(await confirmable(c));
    const answer = await tap(c, id);
    const [first] = await ordersOf(c);
    await db.query(`INSERT INTO payment_links(account_id,contact_id,order_id,provider,reference_id,amount_minor,currency,status,provider_link_id,short_url)
      VALUES($1,$2,$3,'razorpay',$4,$5,'INR','created',$6,'https://rzp.io/l/x')`, [account, c.contactId, first.id, `co_${first.id.slice(0, 18)}`, first.total, `plink_${first.id.slice(0, 8)}`]);
    await closeAiOrderOfPlan(account, answer);
    expect((await ordersOf(c))[0].status).toBe('expired');
    expect(await reserved()).toBe(before);
    expect((await db.query(`SELECT count(*)::int AS n FROM jobs j JOIN payment_links l ON l.id::text=j.payload->>'linkId'
      WHERE j.type='payments.cancel_link' AND l.order_id=$1`, [first.id])).rows[0].n).toBe(1);
    expect((await tap(c, id)).text).toContain('no longer valid');
    expect(await ordersOf(c)).toHaveLength(1);

    const second = await tap(c, yesId(await confirmable(c)));
    const orderId = (second as { aiOrderId?: string }).aiOrderId!;
    await db.query("UPDATE orders SET reservation_expires_at=now() - interval '1 minute' WHERE id=$1", [orderId]);
    await expireReservation(account, { orderId, attempt: 1 });
    expect((await ordersOf(c)).map((o) => o.status)).toEqual(['expired', 'expired']);
    expect(await reserved()).toBe(before);
    expect(await tap(c, yesId(await confirmable(c)))).toMatchObject({ aiOrderId: expect.any(String) });
  });

  it('a tap on an older summary places nothing once a newer one led to an order, by its button or on its page', async () => {
    for (const how of ['tap', 'page'] as const) {
      const c = await chat();
      await saveAddress(c.contactId);
      const old = yesId(await confirmable(c, { qty: 2 }));
      const inbound = inboundId();
      await db.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','make it 1',$3)",
        [account, c.conversationId, inbound]);
      const newer = yesId(await confirmable(c, { inbound }));
      expect(await tap(c, newer)).toMatchObject({ aiOrderId: expect.any(String) });
      if (how === 'page') await db.query("UPDATE orders SET source='storefront' WHERE contact_id=$1", [c.contactId]);
      for (const status of ['paid', 'expired']) {
        await db.query('UPDATE orders SET status=$2 WHERE contact_id=$1', [c.contactId, status]);
        const answer = await tap(c, old);
        expect(answer.text, `${how} ${status}`).toContain('no longer valid');
        expect(answer.text).not.toContain('http');
      }
      expect(await ordersOf(c)).toHaveLength(1);
    }
    // An order from another, newer shop link is not a newer summary, and an older summary's order does not stop a newer one.
    const c = await chat();
    await saveAddress(c.contactId);
    const first = yesId(await confirmable(c));
    const link = await confirmable(c);
    expect(await tap(c, yesId(link))).toMatchObject({ aiOrderId: expect.any(String) });
    await db.query("UPDATE orders SET status='paid', source='storefront' WHERE contact_id=$1", [c.contactId]);
    expect(await tap(c, first)).toMatchObject({ aiOrderId: expect.any(String) });
    await db.query("UPDATE orders SET status='paid' WHERE contact_id=$1", [c.contactId]);
    expect(await tap(c, yesId(await confirmable(c)))).toMatchObject({ aiOrderId: expect.any(String) });
  });

  it('a replayed summary leaves one session that matches the message being sent, and none after its order', async () => {
    const c = await chat();
    await saveAddress(c.contactId);
    const inbound = inboundId();
    const { goodsOrder } = await confirmable(c, { inbound });
    await openAiGoodsOrder(account, goodsOrder);
    expect(await sessionsOf(c)).toMatchObject([{ id: goodsOrder.sessionId, cart: [{ variant_id: variant, qty: 1 }], address: { name: 'Asha Rao' }, revoked_at: null }]);
    const replayed = await plan(c, { inbound, qty: 3 }) as Summary;
    await openAiGoodsOrder(account, { ...replayed.goodsOrder, address: { ...replayed.goodsOrder.address, name: 'New Name' } });
    expect(await sessionsOf(c)).toMatchObject([{ cart: [{ variant_id: variant, qty: 3 }], address: { name: 'New Name' } }]);
    expect(await tap(c, yesId(replayed))).toMatchObject({ aiOrderId: expect.any(String) });
    await expect(openAiGoodsOrder(account, replayed.goodsOrder)).rejects.toMatchObject({ code: 'conflict' } satisfies Partial<StoreError>);
  });

  it('the setting is off for every workspace, an admin turns it on with an audit row, and an agent cannot', async () => {
    const column = (await db.query(`SELECT is_nullable, column_default FROM information_schema.columns
      WHERE table_name='ai_workspace_settings' AND column_name='goods_orders_enabled'`)).rows;
    expect(column).toEqual([{ is_nullable: 'NO', column_default: 'false' }]);
    await db.query('INSERT INTO ai_workspace_settings(account_id) VALUES($1)', [other]);
    const as = <T>(role: 'admin' | 'agent', fn: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: other, userId: owner, role }, fn, getPrisma());
    expect((await as('admin', (tx) => readAiSettings(tx, other))).goods_orders_enabled).toBe(false);
    await expect(as('agent', (tx) => writeAiSettings(tx, { accountId: other, userId: owner }, { goods_orders_enabled: true }))).rejects.toThrow();
    expect((await as('admin', (tx) => writeAiSettings(tx, { accountId: other, userId: owner }, { goods_orders_enabled: true }))).goods_orders_enabled).toBe(true);
    expect((await db.query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='ai.settings_updated'", [other])).rows).toEqual([{ metadata: { goods_orders_enabled: true } }]);
  });
});
