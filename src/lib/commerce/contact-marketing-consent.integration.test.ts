import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { mapShopifyEvent } from '@/lib/integrations/shopify/webhooks';
import { buildWooCommerceInputs, parseWooOrder, type WooTopic } from '@/lib/integrations/woocommerce/mapping';
import { contactMarketingRefusalTx, newestMarketingAnswerTx } from './contact-marketing-consent';
import { recordCommerceEvent, type RecordCommerceEventInput } from './event-rules';

// Which marketing answer of a buyer is the newest, on PostgreSQL. Store events go through the real webhook mapping and
// recordCommerceEvent; only the moment they arrived is set by hand. Days count back from now: D(10) is ten days ago.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const D = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const account = randomUUID(), other = randomUUID(), owner = randomUUID(), store = randomUUID(), secondStore = randomUUID();
const SHOP = 'consent-test.myshopify.com';
const NO = 'no_marketing_consent';
let db: pg.Client;
let n = 0;
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows as T[];
const worker = <T,>(fn: (tx: TenantTransaction) => Promise<T>, accountId: string = account) => withTenant({ accountId, role: 'owner' }, fn, getWorkerPrisma());

interface Buyer { id: string; phone: string; accountId: string }
async function buyer(accountId: string = account): Promise<Buyer> {
  const id = randomUUID(), phone = `+9198765${String(++n).padStart(5, '0')}`;
  await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Asha',$4)", [id, accountId, owner, phone]);
  return { id, phone, accountId };
}
/** An order of the Bodhinox shop with the offers box ticked or not. */
const shop = (b: Buyer, yes: boolean, days: number) => q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,marketing_opt_in,
    marketing_opt_in_at,created_at) VALUES($1,'storefront',$2,'INR',100,'new',$3,$4,$4)`, [b.accountId, b.id, yes, D(days)]);
async function arrive(b: Buyer, input: Omit<RecordCommerceEventInput, 'accountId'>, days: number) {
  const result = await worker((tx) => recordCommerceEvent(tx, { ...input, accountId: b.accountId }), b.accountId);
  expect(result.contactId).toBe(b.id);
  if (!result.duplicate) await q('UPDATE commerce_events SET created_at=$2 WHERE id=$1', [result.eventId, D(days)]);
  return result;
}
/** A WooCommerce order delivery. `placed` null: the payload has no date. */
async function woo(b: Buyer, o: { id: number; yes: boolean; placed: number | null; arrived: number; status?: string; topic?: WooTopic; storeId?: string }) {
  const order = parseWooOrder({
    id: o.id, number: String(o.id), status: o.status ?? 'completed', currency: 'INR', total: '250.00', line_items: [{ quantity: 1 }],
    // WooCommerce's *_gmt fields carry no time zone.
    date_created_gmt: o.placed === null ? null : D(o.placed).slice(0, 19), billing: { phone: b.phone, country: 'IN' },
    meta_data: [{ key: 'optin', value: o.yes ? 'yes' : 'no' }],
  })!;
  const storeId = o.storeId ?? store;
  for (const input of buildWooCommerceInputs({ accountId: b.accountId, storeId, storeUrl: `https://${storeId}.example`, consentMetaKey: 'optin',
    topic: o.topic ?? 'order.updated', order })) await arrive(b, input, o.arrived);
}
const created = { status: 'pending', topic: 'order.created' as const };
const shopify = (b: Buyer, topic: string, body: Record<string, unknown>, arrived: number) =>
  arrive(b, mapShopifyEvent(topic, { phone: b.phone, currency: 'INR', total_price: '10.00', ...body }, SHOP, { marketingOptInOnly: true })!, arrived);
const sms = (state: string, at?: string) => ({ customer: { sms_marketing_consent: { state, ...(at ? { consent_updated_at: at } : {}) } } });

const refusal = (b: Buyer, options?: Parameters<typeof contactMarketingRefusalTx>[3]) => worker(async (tx) => {
  const [contact] = await tx.$queryRaw<{ id: string; blocked_at: Date | null; opted_out_at: Date | null }[]>`
    SELECT id::text AS id, blocked_at, opted_out_at FROM contacts WHERE account_id=${b.accountId}::uuid AND id=${b.id}::uuid`;
  return contactMarketingRefusalTx(tx, b.accountId, contact, options);
}, b.accountId);

describe.skipIf(!ownerUrl || !workerUrl)('the newest marketing answer of a buyer on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q<{ name: string }>('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$1::text || '@example.invalid','Consent','test-only-hash')", [owner]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Consent',$3),($2,'Consent other',$3)", [account, other, owner]);
  });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await q('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('tells a no from no answer at all', async () => {
    const b = await buyer(), answer = (accountId = account) => worker((tx) => newestMarketingAnswerTx(tx, accountId, b.id), accountId);
    expect(await answer()).toBeNull();
    await shop(b, false, 10);
    expect(await answer()).toBe(false);
    expect(await answer(other)).toBeNull();
    await shop(b, true, 5);
    expect(await answer()).toBe(true);
  });

  it('an older yes order that completes later does not beat a newer no of the shop or the store', async () => {
    const shopNo = await buyer(), storeNo = await buyer(), shopifyNo = await buyer();
    await woo(shopNo, { id: 1, yes: true, placed: 20, arrived: 20, ...created });
    await shop(shopNo, false, 10);
    await woo(shopNo, { id: 1, yes: true, placed: 20, arrived: 1 });

    await woo(storeNo, { id: 2, yes: true, placed: 20, arrived: 20, ...created });
    await woo(storeNo, { id: 3, yes: false, placed: 10, arrived: 10, ...created });
    await woo(storeNo, { id: 2, yes: true, placed: 20, arrived: 1 });

    await shopify(shopifyNo, 'orders/create', { id: 4, created_at: D(20), buyer_accepts_marketing: true }, 20);
    await shop(shopifyNo, false, 10);
    await shopify(shopifyNo, 'orders/fulfilled', { id: 4, created_at: D(20), buyer_accepts_marketing: true }, 1);
    for (const b of [shopNo, storeNo, shopifyNo]) expect(await refusal(b)).toBe(NO);
  });

  it('a newer yes wins, also when the older no order completes later', async () => {
    const byStore = await buyer(), byShop = await buyer(), byShopify = await buyer();
    await woo(byStore, { id: 10, yes: false, placed: 20, arrived: 20, ...created });
    await woo(byStore, { id: 11, yes: true, placed: 10, arrived: 10, ...created });
    await woo(byStore, { id: 10, yes: false, placed: 20, arrived: 1 });
    await woo(byShop, { id: 12, yes: false, placed: 20, arrived: 1 });
    await shop(byShop, true, 10);
    await shopify(byShopify, 'orders/create', { id: 13, created_at: D(20), buyer_accepts_marketing: false }, 20);
    await shopify(byShopify, 'orders/create', { id: 14, created_at: D(10), buyer_accepts_marketing: true }, 10);
    await shopify(byShopify, 'orders/cancelled', { id: 13, created_at: D(20), buyer_accepts_marketing: false }, 1);
    for (const b of [byStore, byShop, byShopify]) expect(await refusal(b)).toBeNull();
  });

  it('an old order first seen now (late delivery, import, store connected later) keeps its own date', async () => {
    const late = await buyer(), imported = await buyer();
    for (const b of [late, imported]) await shop(b, false, 10);
    await woo(late, { id: 20, yes: true, placed: 20, arrived: 0 });
    await shopify(imported, 'orders/create', { id: 21, created_at: D(0), processed_at: D(300), buyer_accepts_marketing: true }, 0);
    for (const b of [late, imported]) expect(await refusal(b)).toBe(NO);
  });

  it('a changed answer on one order: the no counts from when it came, a later yes does not move the date', async () => {
    const laterNo = await buyer(), laterYes = await buyer(), yesNoYes = await buyer(), over = await buyer();
    // Yes on day 20, the order says no from day 5: newer than the shop's yes of day 10.
    await woo(laterNo, { id: 30, yes: true, placed: 20, arrived: 20, ...created });
    await shop(laterNo, true, 10);
    await woo(laterNo, { id: 30, yes: false, placed: 20, arrived: 5 });
    expect(await refusal(laterNo)).toBe(NO);

    await woo(laterYes, { id: 31, yes: false, placed: 20, arrived: 20, ...created });
    await woo(laterYes, { id: 31, yes: true, placed: 20, arrived: 5 });
    expect(await refusal(laterYes)).toBe(NO);

    await woo(yesNoYes, { id: 32, yes: true, placed: 20, arrived: 20, ...created });
    await woo(yesNoYes, { id: 32, yes: false, placed: 20, arrived: 15, status: 'cancelled' });
    await woo(yesNoYes, { id: 32, yes: true, placed: 20, arrived: 5 });
    expect(await refusal(yesNoYes)).toBe(NO);

    // The no of day 15 is only repeated on day 1, so the shop's yes of day 10 is newer.
    await shopify(over, 'orders/create', { id: 33, created_at: D(20), buyer_accepts_marketing: true }, 20);
    await shopify(over, 'orders/paid', { id: 33, created_at: D(20), buyer_accepts_marketing: false }, 15);
    await shop(over, true, 10);
    await shopify(over, 'orders/fulfilled', { id: 33, created_at: D(20), buyer_accepts_marketing: false }, 1);
    expect(await refusal(over)).toBeNull();
  });

  it('the same event sent again with a no ends its yes; with a yes it changes nothing', async () => {
    const order = await buyer(), checkout = await buyer(), yesAfter = await buyer();
    await woo(order, { id: 40, yes: true, placed: 5, arrived: 4 });
    expect(await refusal(order)).toBeNull();
    await woo(order, { id: 40, yes: false, placed: 5, arrived: 0 });
    expect(await refusal(order)).toBe(NO);
    await woo(order, { id: 40, yes: true, placed: 5, arrived: 0 });
    expect(await refusal(order)).toBe(NO);

    const token = `ck-${randomUUID()}`;
    await shopify(checkout, 'checkouts/create', { token, created_at: D(5), updated_at: D(5), buyer_accepts_marketing: true }, 5);
    expect(await refusal(checkout)).toBeNull();
    await shopify(checkout, 'checkouts/update', { token, created_at: D(5), updated_at: D(4), buyer_accepts_marketing: false }, 4);
    expect(await refusal(checkout)).toBe(NO);
    // The order of that checkout was placed with the box ticked after all.
    await shopify(checkout, 'orders/create', { id: 41, created_at: D(3), buyer_accepts_marketing: true }, 3);
    expect(await refusal(checkout)).toBeNull();

    // A no on a checkout opened on day 20 was given on day 5, after the shop's yes.
    await shop(yesAfter, true, 10);
    await shopify(yesAfter, 'checkouts/update', { token: `ck-${randomUUID()}`, created_at: D(20), updated_at: D(5), buyer_accepts_marketing: false }, 5);
    expect(await refusal(yesAfter)).toBe(NO);
  });

  it('uses Shopify\'s own date of the consent when the payload has it', async () => {
    const oldYes = await buyer(), newNo = await buyer(), oldNo = await buyer();
    await shop(oldYes, false, 10);
    await shopify(oldYes, 'orders/create', { id: 50, created_at: D(2), ...sms('subscribed', D(30)) }, 2);
    await shop(newNo, true, 10);
    await shopify(newNo, 'orders/fulfilled', { id: 51, created_at: D(20), ...sms('unsubscribed', D(5)) }, 1);
    for (const b of [oldYes, newNo]) expect(await refusal(b)).toBe(NO);
    await shop(oldNo, true, 10);
    await shopify(oldNo, 'orders/create', { id: 52, created_at: D(2), ...sms('unsubscribed', D(30)) }, 2);
    expect(await refusal(oldNo)).toBeNull();
  });

  it('takes the stricter answer when a date is unknown or the same', async () => {
    const yes = await buyer(), no = await buyer(), alone = await buyer(), tie = await buyer();
    await shop(yes, false, 10);
    await woo(yes, { id: 60, yes: true, placed: null, arrived: 1 });
    await shop(no, true, 10);
    await woo(no, { id: 61, yes: false, placed: null, arrived: 1 });
    const at = Math.floor(Date.now() / 1000) * 1000 - 5 * 86_400_000, days = () => (Date.now() - at) / 86_400_000;
    await woo(tie, { id: 62, yes: true, placed: days(), arrived: 1 });
    await q(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,status,marketing_opt_in,created_at)
      VALUES($1,'storefront',$2,'INR',100,'new',false,$3)`, [account, tie.id, (await q<{ at: string }>(
      "SELECT payload->>'order_created_at' AS at FROM commerce_events WHERE contact_id=$1", [tie.id]))[0].at]);
    for (const b of [yes, no, tie]) expect(await refusal(b)).toBe(NO);
    await woo(alone, { id: 63, yes: true, placed: null, arrived: 1 });
    expect(await refusal(alone)).toBeNull();
  });

  it('a STOP or a block beats any yes', async () => {
    const stop = await buyer(), blocked = await buyer();
    for (const [i, b] of [stop, blocked].entries()) await woo(b, { id: 70 + i, yes: true, placed: 1, arrived: 1 });
    await q('UPDATE contacts SET opted_out_at=$2 WHERE id=$1', [stop.id, D(30)]);
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked.id]);
    expect([await refusal(stop), await refusal(blocked)]).toEqual(['opted_out', 'contact_blocked']);
  });

  it('keeps apart two stores with the same order number, and two workspaces', async () => {
    const b = await buyer(), theirs = await buyer(other);
    await woo(b, { id: 80, yes: false, placed: 20, arrived: 20, ...created });
    await woo(b, { id: 80, yes: true, placed: 5, arrived: 5, storeId: secondStore });
    expect(await refusal(b)).toBeNull();
    await woo(theirs, { id: 80, yes: true, placed: 1, arrived: 1 });
    expect(await refusal({ ...theirs, accountId: other })).toBeNull();
    // Another workspace's id finds no answer at all.
    expect(await worker((tx) => contactMarketingRefusalTx(tx, account, { id: theirs.id, blocked_at: null, opted_out_at: null }))).toBe(NO);
  });

  it('with storeYes off, only a WhatsApp opt-in or a shop order is a yes, and a store no still ends it', async () => {
    const b = await buyer();
    await woo(b, { id: 90, yes: true, placed: 5, arrived: 5, ...created });
    expect([await refusal(b), await refusal(b, { storeYes: false })]).toEqual([null, NO]);
    await shop(b, true, 4);
    expect(await refusal(b, { storeYes: false })).toBeNull();
    await woo(b, { id: 91, yes: false, placed: 3, arrived: 3, ...created });
    expect(await refusal(b, { storeYes: false })).toBe(NO);
  });
});
