import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureFetch, loadProviderFixture } from '@/test/fixtures/providers';
import { fixtureDatabaseUrls } from '@/test/tenancy/fixtures';

// Shopify refunds on store orders (fix-g) on PostgreSQL: the webhook queues a job, the job saves the total fetched from the
// shop, reports and best customers subtract it, nobody is messaged, and stores connected earlier get the topic once.
const db = fixtureDatabaseUrls();
if (db) {
  process.env.DATABASE_URL = db.app;
  process.env.WORKER_DATABASE_URL = db.worker;
}

import { commerceStats } from '@/lib/analytics/commerce';
import { runRfmRefresh } from '@/lib/commerce/rfm';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { applyExternalRefundTx } from '../external-orders';
import { runShopifyRefundSync } from './refunds';
import { resetShopifyResubscribeForTests, runShopifyResubscribe, scheduleShopifyResubscribe } from './resubscribe';
import { saveShopifyStore, setMarketingOptInOnly, stopShopifyStore } from './store';
import { processShopifyWebhook } from './webhooks';

const accountA = randomUUID(), accountB = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const asA: TenantContext = { accountId: accountA, userId: ownerA, role: 'owner' };
const asB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-8);
const shopA = `ref-a-${seed}.myshopify.com`, shopB = `ref-b-${seed}.myshopify.com`;
const PAID_AT = '2026-11-02T10:00:00.000Z';
let owner: pg.Client;
let hook = 0, lastId = Number(`${seed}000`);
const nextId = () => ++lastId;

const deliver = (topic: string, body: Record<string, unknown>, shop = shopA, webhookId = `ref-${seed}-${++hook}`) =>
  processShopifyWebhook({ topic, shop, webhookId, body });
/** A saved, paid order of 500.00. */
async function paidOrder(over: Record<string, unknown> = {}, shop = shopA): Promise<string> {
  const id = nextId();
  expect(await deliver('orders/paid', {
    id, name: `#${id}`, currency: 'INR', total_price: '500.00', subtotal_price: '500.00', financial_status: 'paid', phone: `+9198${String(id).slice(-8)}`,
    customer: { id: id * 10, first_name: 'Asha' }, line_items: [{ title: 'Neem soap', quantity: 2, price: '250.00' }],
    created_at: PAID_AT, processed_at: PAID_AT, updated_at: PAID_AT, ...over,
  }, shop)).toBe('recorded');
  return String(id);
}
/** The refunds/create body: its amounts are made up and must never be used. */
const refundBody = (orderId: string) => ({ ...(loadProviderFixture('shopify', 'webhook-refunds-create').request!.body as object), id: nextId(), order_id: Number(orderId) });
const total = (amount: string, status = 'PARTIALLY_REFUNDED', currency = 'INR') => {
  const f = loadProviderFixture('shopify', 'admin-graphql-order-refund-partial');
  f.response.body = { data: { order: { id: 'gid', currencyCode: currency, displayFinancialStatus: status, totalRefundedSet: { shopMoney: { amount, currencyCode: currency } } } } };
  return fixtureFetch([f]);
};
const sync = (orderId: string, f: ReturnType<typeof fixtureFetch>, accountId = accountA, shop = shopA) =>
  runShopifyRefundSync(accountId, { shop, orderId }, { fetchImpl: f as unknown as typeof fetch });

const one = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows[0];
const count = async (sql: string, args: unknown[]) => Number((await one(`SELECT count(*)::int AS n ${sql}`, args)).n);
const refundOf = async (orderId: string) => one(
  'SELECT amount_refunded_minor::int AS amount, refund_state AS state, status FROM orders WHERE account_id=$1 AND external_id=$2', [accountA, orderId]);
const jobsFor = async (orderId: string) => (await owner.query(
  "SELECT tenant_id::text AS tenant, payload FROM jobs WHERE type='shopify.refund_sync' AND payload->>'orderId'=$1", [orderId])).rows;
/** Runs a queued job the way the worker does, with `f` answering for Shopify. */
const work = async (where: string, args: unknown[], f: ReturnType<typeof fixtureFetch>) => {
  const { rows } = await owner.query(`SELECT id::text, type, tenant_id::text, payload, 1 AS attempts, max_attempts FROM jobs WHERE ${where}`, args);
  expect(rows).toHaveLength(1);
  vi.stubGlobal('fetch', f);
  try { await handleJob({ ...rows[0], lease_token: randomUUID() } as Job); } finally { vi.unstubAllGlobals(); }
};
const storeOf = (accountId: string) => one('SELECT id::text AS id, webhook_topics_version AS version FROM shopify_stores WHERE account_id=$1 AND uninstalled_at IS NULL', [accountId]);

describe.skipIf(!db)('Shopify refunds on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: db!.owner });
    await owner.connect();
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Ref', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Ref A',$2),($3,'Ref B',$4)", [accountA, ownerA, accountB, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, ownerA, accountB, ownerB]);
    await withTenant(asA, (tx) => saveShopifyStore(tx, accountA, { shop: shopA, accessToken: 'test-only-a', scopes: ['read_orders'] }));
    await withTenant(asB, (tx) => saveShopifyStore(tx, accountB, { shop: shopB, accessToken: 'test-only-b', scopes: ['read_orders'] }));
  });
  beforeEach(() => {
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    vi.stubEnv('SHOPIFY_API_KEY', 'fixture-key');
    vi.stubEnv('SHOPIFY_API_SECRET', 'test-only-secret');
    vi.stubEnv('APP_URL', 'https://app.example.test');
    resetShopifyResubscribeForTests();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:ref-${seed}-%`]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a partial refund: the webhook queues one job with ids only, and the fetched amount is saved', async () => {
    const id = await paidOrder();
    expect(await deliver('refunds/create', refundBody(id))).toBe('queued');
    expect(await jobsFor(id)).toEqual([{ tenant: accountA, payload: { shop: shopA, orderId: id } }]);
    expect(await refundOf(id)).toEqual({ amount: 0, state: 'none', status: 'paid' });
    const f = total('120.5');
    expect(await sync(id, f)).toBe('updated');
    expect(f.calls[0]).toMatchObject({ url: `https://${shopA}/admin/api/2026-10/graphql.json`, headers: { 'x-shopify-access-token': 'test-only-a' } });
    expect(await refundOf(id)).toEqual({ amount: 12050, state: 'partial', status: 'paid' });
  });

  it('the worker runs the queued job by its type', async () => {
    const id = await paidOrder();
    await deliver('refunds/create', refundBody(id));
    await work("type='shopify.refund_sync' AND payload->>'orderId'=$1", [id], total('120.50'));
    expect(await refundOf(id)).toMatchObject({ amount: 12050, state: 'partial' });
  });

  it('a refund that arrives before its order is looked for once more, hours later', async () => {
    const id = String(nextId()), f = total('120.50');
    await deliver('refunds/create', refundBody(id));
    expect(await sync(id, f)).toBe('order_not_saved');
    const recheck = "type='shopify.refund_sync' AND payload->>'orderId'=$1 AND payload->>'recheck'='true'";
    expect(await count(`FROM jobs WHERE ${recheck} AND tenant_id=$2 AND run_at > now() + interval '5 hours'`, [id, accountA])).toBe(1);
    // Still missing then: it ends there.
    expect(await runShopifyRefundSync(accountA, { shop: shopA, orderId: id, recheck: true }, { fetchImpl: f as unknown as typeof fetch })).toBe('order_not_saved');
    expect(await count(`FROM jobs WHERE ${recheck}`, [id])).toBe(1);
    expect(f.calls).toEqual([]);
    await paidOrder({ id: Number(id) });
    await work(recheck, [id], f);
    expect(await refundOf(id)).toMatchObject({ amount: 12050, state: 'partial' });
  });

  it('a full refund, by amount or by the store saying so, never above the total, leaves the status alone', async () => {
    const byAmount = await paidOrder(), byWord = await paidOrder(), above = await paidOrder();
    await sync(byAmount, total('500.00'));
    expect(await refundOf(byAmount)).toEqual({ amount: 50000, state: 'full', status: 'paid' });
    await sync(byWord, total('450.00', 'REFUNDED'));
    expect(await refundOf(byWord)).toEqual({ amount: 45000, state: 'full', status: 'paid' });
    await sync(above, total('900.00'));
    expect(await refundOf(above)).toEqual({ amount: 50000, state: 'full', status: 'paid' });
  });

  it('counts a refund once: a redelivery, a second webhook and a repeated job change nothing', async () => {
    const id = await paidOrder(), body = refundBody(id), webhookId = `ref-${seed}-${++hook}`;
    expect(await deliver('refunds/create', body, shopA, webhookId)).toBe('queued');
    expect(await deliver('refunds/create', body, shopA, webhookId)).toBe('duplicate');
    expect(await jobsFor(id)).toHaveLength(1);
    expect(await sync(id, total('120.50'))).toBe('updated');
    expect(await sync(id, total('120.50'))).toBe('unchanged');
    expect(await deliver('refunds/create', body)).toBe('queued');
    expect(await sync(id, total('120.50'))).toBe('unchanged');
    expect(await refundOf(id)).toMatchObject({ amount: 12050, state: 'partial' });
  });

  it('a late, older answer never lowers the amount', async () => {
    const id = await paidOrder();
    await sync(id, total('30.00'));
    expect(await sync(id, total('10.00'))).toBe('unchanged');
    expect(await refundOf(id)).toMatchObject({ amount: 3000, state: 'partial' });
    await sync(id, total('500.00', 'REFUNDED'));
    expect(await sync(id, total('30.00'))).toBe('unchanged');
    expect(await refundOf(id)).toMatchObject({ amount: 50000, state: 'full' });
  });

  it('refuses a refund for another shop', async () => {
    const id = await paidOrder(), f = total('120.50');
    // Shop B names shop A's order: the job belongs to B, which has no such order.
    expect(await deliver('refunds/create', refundBody(id), shopB)).toBe('queued');
    expect(await jobsFor(id)).toEqual([{ tenant: accountB, payload: { shop: shopB, orderId: id } }]);
    expect(await sync(id, f, accountB, shopB)).toBe('order_not_saved');
    expect(await sync(id, f, accountA, shopB)).toBe('store_gone');
    expect(f.calls).toEqual([]);
    expect(await sync(id, fixtureFetch([loadProviderFixture('shopify', 'admin-graphql-order-null')]))).toBe('not_found');
    expect(await refundOf(id)).toEqual({ amount: 0, state: 'none', status: 'paid' });
  });

  it('keeps workspaces apart', async () => {
    const id = await paidOrder();
    const input = { source: 'shopify' as const, externalId: id, storeId: shopA, refundedMinor: 100, full: false, monotonic: true };
    expect(await withTenant({ accountId: accountB, role: 'owner' }, (tx) => applyExternalRefundTx(tx, accountB, input), getWorkerPrisma())).toBe('order_not_saved');
    // Row security, not only our own filter.
    expect(await withTenant({ accountId: accountB, role: 'owner' }, (tx) => applyExternalRefundTx(tx, accountA, input), getWorkerPrisma())).toBe('order_not_saved');
    await sync(id, total('120.50'));
    expect(await withTenant(asB, (tx) => tx.$queryRaw`SELECT id FROM orders WHERE external_id=${id}`)).toEqual([]);
    expect(await refundOf(id)).toMatchObject({ amount: 12050 });
  });

  it('switch off: the delivery is ignored without a trace and a queued job does nothing', async () => {
    const id = await paidOrder(), webhookId = `ref-${seed}-${++hook}`;
    vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
    expect(await deliver('refunds/create', refundBody(id), shopA, webhookId)).toBe('ignored');
    expect(await count('FROM webhook_receipts WHERE dedupe_key LIKE $1', [`shopify:${webhookId}%`])).toBe(0);
    expect(await jobsFor(id)).toEqual([]);
    const f = total('120.50');
    expect(await sync(id, f)).toBe('off');
    expect(f.calls).toEqual([]);
  });

  it('tells nobody: no commerce event, domain event, outbound intent or other job', async () => {
    const id = await paidOrder();
    const snapshot = async () => [
      await count('FROM commerce_events WHERE account_id=$1', [accountA]), await count('FROM domain_events WHERE account_id=$1', [accountA]),
      await count('FROM outbound_intents WHERE account_id=$1', [accountA]),
      await count("FROM jobs WHERE tenant_id=$1 AND type NOT IN ('shopify.refund_sync','commerce.rfm_refresh_contact')", [accountA]),
    ];
    const before = await snapshot();
    await deliver('refunds/create', refundBody(id));
    await sync(id, total('500.00', 'REFUNDED'));
    expect((await refundOf(id)).state).toBe('full');
    expect(await snapshot()).toEqual(before);
  });

  it('writes nothing when the currency differs or Shopify must be asked again', async () => {
    const id = await paidOrder();
    expect(await sync(id, total('5.00', 'PARTIALLY_REFUNDED', 'USD'))).toBe('currency_mismatch');
    await expect(sync(id, fixtureFetch([loadProviderFixture('shopify', 'admin-graphql-throttled')]))).rejects.toThrow('must be retried');
    expect(await refundOf(id)).toMatchObject({ amount: 0, state: 'none' });
  });

  it('reports and best customers subtract the refund, and only a change scores the buyer again', async () => {
    const day = '2026-10-05T10:00:00.000Z';
    const id = await paidOrder({ created_at: day, processed_at: day, updated_at: day });
    const { contact_id: contactId } = await one('SELECT contact_id FROM orders WHERE account_id=$1 AND external_id=$2', [accountA, id]);
    expect(contactId).toBeTruthy();
    const range = { preset: 'custom' as const, from: new Date('2026-10-05T00:00:00Z'), to: new Date('2026-10-06T00:00:00Z'),
      startDay: '2026-10-05', endDay: '2026-10-05', days: 1, timezone: 'UTC' };
    const revenue = async () => (await withTenant(asA, (tx) => commerceStats(tx, accountA, range as never))).currencies.find((c) => c.currency === 'INR');
    const net = async () => {
      await runRfmRefresh(accountA);
      return Number((await one('SELECT net_minor FROM contact_purchase_stats WHERE account_id=$1 AND contact_id=$2', [accountA, contactId])).net_minor);
    };
    const scoring = () => count("FROM jobs WHERE type='commerce.rfm_refresh_contact' AND payload->>'contactId'=$1", [contactId]);
    expect(await revenue()).toMatchObject({ paidOrders: 1, grossMerchandiseMinor: 50000, merchandiseRefundsMinor: 0, netMerchandiseMinor: 50000 });
    expect(await net()).toBe(50000);
    const before = await scoring();

    await sync(id, total('120.50'));
    expect(await revenue()).toMatchObject({ paidOrders: 1, grossMerchandiseMinor: 50000, merchandiseRefundsMinor: 12050, netMerchandiseMinor: 37950 });
    expect(await net()).toBe(37950);
    expect(await scoring()).toBe(before + 1);
    expect(await sync(id, total('120.50'))).toBe('unchanged');
    expect(await scoring()).toBe(before + 1);

    await sync(id, total('500.00', 'REFUNDED'));
    expect(await revenue()).toMatchObject({ merchandiseRefundsMinor: 50000, netMerchandiseMinor: 0 });
    expect(await net()).toBe(0);
  });

  describe('stores connected earlier', () => {
    const listed = async () => (await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text AS account_id FROM crm_shopify_stores_for_resubscribe(2)`).map((r) => r.account_id);
    const resubJobs = () => count("FROM jobs WHERE type='shopify.resubscribe' AND tenant_id = ANY($1::uuid[])", [[accountA, accountB]]);
    const ok = () => fixtureFetch(['admin-webhook-list-empty', 'admin-webhook-create'].map((name) => loadProviderFixture('shopify', name)));
    const run = (accountId: string, storeId: string, f: unknown) => runShopifyResubscribe(accountId, { storeId }, { fetchImpl: f as typeof fetch });

    it('start at version 1, and only the worker can list them or read the version', async () => {
      expect((await storeOf(accountA)).version).toBe(1);
      expect(await listed()).toEqual(expect.arrayContaining([accountA, accountB]));
      await expect(withTenant(asA, (tx) => tx.$queryRaw`SELECT * FROM crm_shopify_stores_for_resubscribe(2)`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(asA, (tx) => tx.$queryRaw`SELECT webhook_topics_version FROM shopify_stores`)).rejects.toThrow(/permission denied/);
      await expect(withTenant(asA, (tx) => tx.$executeRaw`UPDATE shopify_stores SET webhook_topics_version=2`)).rejects.toThrow(/permission denied/);
    });

    it('get one job each, and none while the switch is off', async () => {
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', '');
      expect(await scheduleShopifyResubscribe(Date.now(), true)).toBe(0);
      expect(await resubJobs()).toBe(0);
      vi.stubEnv('EXTERNAL_ORDERS_ENABLED', 'true');
      // On, but the worker has no Shopify secret: one line with a count, no store name, no job.
      const secret = process.env.SHOPIFY_API_SECRET, warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('SHOPIFY_API_SECRET', '');
      expect(await scheduleShopifyResubscribe(Date.now(), true)).toBe(0);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^\[shopify\] \d+ connected store\(s\) get no refund notices: the worker is missing SHOPIFY_API_SECRET$/)]]);
      warn.mockRestore();
      vi.stubEnv('SHOPIFY_API_SECRET', secret);
      expect(await resubJobs()).toBe(0);
      await scheduleShopifyResubscribe(Date.now(), true);
      expect(await resubJobs()).toBe(2);
      await scheduleShopifyResubscribe(Date.now(), true);
      expect(await resubJobs()).toBe(2);
    });

    it('are marked only once the refund topic is registered, the only one asked for, one workspace at a time', async () => {
      const a = await storeOf(accountA), b = await storeOf(accountB);
      await expect(run(accountA, a.id, fixtureFetch([loadProviderFixture('shopify', 'admin-unauthorized')]))).rejects.toThrow('incomplete');
      expect((await storeOf(accountA)).version).toBe(1);
      // Another workspace's store id is not found.
      const f = ok();
      expect(await run(accountA, b.id, f)).toBe('skipped');
      expect(f.calls).toEqual([]);
      expect(await run(accountA, a.id, f)).toBe('subscribed');
      expect(f.calls.map((c) => (c.body as { variables: { topic?: string } }).variables.topic)).toEqual([undefined, 'REFUNDS_CREATE']);
      expect([(await storeOf(accountA)).version, (await storeOf(accountB)).version]).toEqual([2, 1]);
      expect(await listed()).not.toContain(accountA);
      expect(await listed()).toContain(accountB);
      expect(await run(accountA, a.id, f)).toBe('skipped');
    });

    it('are subscribed again after an uninstall and a reinstall, and after a reinstall whose uninstall never reached us', async () => {
      const reinstall = () => withTenant(asA, (tx) => saveShopifyStore(tx, accountA, { shop: shopA, accessToken: 'test-only-a', scopes: ['read_orders'] }));
      const { id } = await storeOf(accountA);
      const version = async () => (await one('SELECT webhook_topics_version AS v FROM shopify_stores WHERE id=$1', [id])).v;
      const newest = `id = (SELECT id FROM jobs WHERE type='shopify.resubscribe' AND tenant_id=$1 ORDER BY split_part(dedupe_key, ':', 4)::bigint DESC LIMIT 1)`;
      expect(await version()).toBe(2);
      // An ordinary settings change keeps it.
      await withTenant(asA, (tx) => setMarketingOptInOnly(tx, accountA, true));
      expect(await version()).toBe(2);

      await withTenant({ accountId: accountA, role: 'owner' }, (tx) => stopShopifyStore(tx, accountA), getWorkerPrisma());
      expect(await version()).toBe(1);
      for (const uninstallSeen of [true, false]) {
        await reinstall();
        expect(await storeOf(accountA), String(uninstallSeen)).toEqual({ id, version: 1 });
        expect(await listed()).toContain(accountA);
        const before = await count("FROM jobs WHERE type='shopify.resubscribe' AND tenant_id=$1", [accountA]);
        await scheduleShopifyResubscribe(Date.now(), true);
        expect(await count("FROM jobs WHERE type='shopify.resubscribe' AND tenant_id=$1", [accountA])).toBe(before + 1);
        const f = ok();
        await work(newest, [accountA], f);
        expect(f.calls).toHaveLength(2);
        expect(await version()).toBe(2);
        expect(await listed()).not.toContain(accountA);
      }
    });
  });

  it('a store removed between the webhook and the job is not asked, and is no longer listed', async () => {
    const id = await paidOrder({}, shopB), f = total('120.50');
    const store = await storeOf(accountB);
    expect(await deliver('refunds/create', refundBody(id), shopB)).toBe('queued');
    await withTenant({ accountId: accountB, role: 'owner' }, (tx) => stopShopifyStore(tx, accountB), getWorkerPrisma());
    expect(await sync(id, f, accountB, shopB)).toBe('store_gone');
    expect(await runShopifyResubscribe(accountB, { storeId: store.id }, { fetchImpl: f as unknown as typeof fetch })).toBe('skipped');
    expect(f.calls).toEqual([]);
    expect(await getWorkerPrisma().$queryRaw`SELECT 1 FROM crm_shopify_stores_for_resubscribe(2) WHERE account_id=${accountB}::uuid`).toEqual([]);
    expect(await deliver('refunds/create', refundBody(id), shopB)).toBe('ignored');
  });
});
