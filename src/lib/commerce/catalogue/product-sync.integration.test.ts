import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { saveShopifyStore, stopShopifyStore } from '@/lib/integrations/shopify/store';
import { deleteWooStore } from '@/lib/integrations/woocommerce/stores';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { publishProduct, upsertProduct, upsertVariant } from './products';
import { handlePlatformImportJob, platformStatus, queuePlatformImport, type PlatformDeps, type PlatformResponse } from './platform-import-job';
import { productSyncStatus, saveProductSync, type ProductSyncInput } from './product-sync';
import { scheduleProductSyncs } from './product-sync-schedule';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';

// Backlog 333 on PostgreSQL with the network mocked: what the sync may change, what it may hide, one run at a time, when it pauses,
// where the WooCommerce key is, and that nothing crosses a workspace.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const seed = randomUUID().slice(0, 8);
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, ownerB];
type Ctx = TenantContext & { userId: string };
const asAdmin = { accountId: accountA, userId: adminA, role: 'admin' } as Ctx;
const asAgent = { accountId: accountA, userId: agentA, role: 'agent' } as Ctx;
const asOwnerB = { accountId: accountB, userId: ownerB, role: 'owner' } as Ctx;
const shopA = `sync-a-${seed}.myshopify.com`;
const wooA = `https://sync-woo-a-${seed}.example.test`, wooB = `https://sync-woo-b-${seed}.example.test`;
const KEY = `ck_${seed}abcdef`, SECRET = `cs_${seed}ghijkl`;
const attempt = { attempts: 1, maxAttempts: 5 };
let db: pg.Client;
let wooAId = '', wooBId = '';

const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
const ok = (body: unknown): PlatformResponse => ({ status: 200, body: JSON.stringify(body), retryAfter: null });

// ---------------------------------------------------------------- a fake Shopify

interface FakeVariant { id: number; sku: string; price: string; compareAt?: string | null; stock?: number }
interface FakeProduct { id: number; title: string; variants: FakeVariant[] }
/** Products are served two at a time; `edit` may change each answer. */
function shopify(products: FakeProduct[], edit: { page?: (body: Record<string, unknown>, after: string | null) => unknown; exists?: (nodes: unknown[]) => unknown[]; status?: number } = {}) {
  const queries: string[] = [];
  const asked: string[][] = [];
  const fetch = vi.fn(async (_url: string, init: { body?: string }) => {
    if (edit.status) return { status: edit.status, body: '', retryAfter: null };
    const { variables } = JSON.parse(init.body!);
    if (variables.ids) {
      asked.push(variables.ids);
      const nodes = variables.ids.map((gid: string) => (products.some((p) => gid.endsWith(`/${p.id}`)) ? { id: gid } : null));
      return ok({ data: { nodes: edit.exists ? edit.exists(nodes) : nodes } });
    }
    queries.push(variables.query);
    const from = variables.after ? Number(variables.after) : 0;
    const more = from + 2 < products.length;
    const body = { data: { products: { pageInfo: { hasNextPage: more, endCursor: more ? String(from + 2) : null }, nodes: products.slice(from, from + 2).map((p) => ({
      id: `gid://shopify/Product/${p.id}`, title: p.title, descriptionHtml: `<p>Text of ${p.title}</p>`, vendor: 'Store', productType: 'Oils', tags: [],
      images: { nodes: [{ url: `https://cdn.shopify.example/${p.id}.jpg` }] },
      variants: { pageInfo: { hasNextPage: false }, nodes: p.variants.map((v) => ({ id: `gid://shopify/ProductVariant/${v.id}`, sku: v.sku, price: v.price,
        compareAtPrice: v.compareAt ?? null, inventoryQuantity: v.stock ?? 5, selectedOptions: [{ name: 'Size', value: String(v.id) }], inventoryItem: { tracked: true } })) },
    })) } } };
    return ok(edit.page ? edit.page(body, variables.after) : body);
  });
  return { deps: { fetch, sleep: async () => {} } as unknown as PlatformDeps, fetch, queries, asked };
}
const sku = (n: number | string) => `SY-${seed}-${n}`;
const oil = (id: number, over: Partial<FakeVariant> = {}): FakeProduct => ({ id, title: `Store oil ${id}`, variants: [{ id: id * 10, sku: sku(id), price: '100.00', ...over }] });

// ---------------------------------------------------------------- helpers

const save = (input: ProductSyncInput, ctx: Ctx = asAdmin) => saveProductSync(ctx, input);
const on = (over: { mode?: 'prices' | 'everything'; stock?: boolean } = {}): ProductSyncInput => ({ platform: 'shopify', on: true, mode: 'prices', stock: false, key: null, ...over });
const wooOn = (over = {}): ProductSyncInput => ({ platform: 'woocommerce', storeId: wooAId, on: true, mode: 'prices', stock: true, key: { key: KEY, secret: SECRET }, ...over });
const syncRow = async () => (await q('SELECT * FROM shop_product_sync WHERE account_id=$1', [accountA]))[0];
const lastRun = async () => (await q("SELECT * FROM shop_platform_imports WHERE account_id=$1 AND trigger='automatic' ORDER BY created_at DESC LIMIT 1", [accountA]))[0];
const makeDue = (full = true) => q(`UPDATE shop_product_sync SET next_run_at=now()${full ? ', last_full_at=NULL' : ', last_full_at=now()'} WHERE account_id=$1`, [accountA]);
/** The scheduler starts the due run and the worker does it. `full`: as at night, else as in the hours between. */
async function run(deps: PlatformDeps, full = true) {
  await makeDue(full);
  expect(await scheduleProductSyncs(Date.now(), true)).toBe(1);
  const started = await lastRun();
  await handlePlatformImportJob(accountA, { importId: started.id }, attempt, () => {}, deps);
  return lastRun();
}
const here = async (n: number | string) => (await q(`SELECT p.id AS product_id, p.name, p.status, p.description, p.version, v.id AS variant_id, v.price_minor::int AS price, v.compare_at_minor::int AS compare_at,
    (SELECT l.on_hand FROM inventory_levels l WHERE l.variant_id=v.id) AS stock, (SELECT array_agg(i.url) FROM shop_product_images i WHERE i.product_id=p.id) AS photos
  FROM shop_variants v JOIN shop_products p ON p.id=v.product_id WHERE v.account_id=$1 AND v.sku=$2`, [accountA, sku(n)]))[0];
async function owned(n: number, price = 5000) {
  await withTenant(asAdmin, async (tx) => {
    const p = await upsertProduct(tx, accountA, adminA, null, { name: `My oil ${n}`, description: 'My words', images: [{ url: 'https://my.example/photo.jpg' }] });
    await upsertVariant(tx, accountA, adminA, p.id, null, { sku: sku(n), price_minor: price });
    await publishProduct(tx, accountA, adminA, p.id);
  });
}
const alerts = async () => Number((await q("SELECT count(DISTINCT dedupe_key) AS n FROM notifications WHERE account_id=$1 AND dedupe_key LIKE 'product-sync:%'", [accountA]))[0].n);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('backlog 333: products stay in sync on PostgreSQL', { timeout: 300_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Sync', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'SYNC A',$2),($3,'SYNC B',$4)", [accountA, ownerA, accountB, ownerB]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [accountA, accountB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')", [accountA, ownerA, adminA, agentA, accountB, ownerB]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps) VALUES($1,'INR',1800),($2,'INR',1800)", [accountA, accountB]);
  });

  beforeEach(async () => {
    process.env.PRODUCT_SYNC_ENABLED = 'true';
    for (const table of ['shop_platform_imports', 'shopify_stores', 'woocommerce_stores', 'notifications']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, [[accountA, accountB]]);
    await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[accountA, accountB]]);
    await q("UPDATE shop_products SET status='archived' WHERE account_id=$1", [accountA]);
    await q("UPDATE shop_variants SET sku='old-' || id::text WHERE account_id=$1", [accountA]);
    await q("UPDATE account_memberships SET role='admin' WHERE account_id=$1 AND user_id=$2", [accountA, adminA]);
    await q('INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,scopes) VALUES($1,$2,$3,$4)', [accountA, shopA, encrypt(`shpat_${seed}`), 'read_orders,read_products']);
    const woo = await q('INSERT INTO woocommerce_stores(account_id,store_url,webhook_secret_enc) VALUES($1,$2,$3),($4,$5,$3) RETURNING id, account_id', [accountA, wooA, encrypt('whsec'), accountB, wooB]);
    wooAId = woo.find((r) => r.account_id === accountA)!.id;
    wooBId = woo.find((r) => r.account_id === accountB)!.id;
  });

  afterAll(async () => {
    delete process.env.PRODUCT_SYNC_ENABLED;
    if (db) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('"Prices and stock" keeps the owner\'s name, text and photos; new products arrive as drafts', async () => {
    await owned(1);
    await save(on({ stock: true }));
    const done = await run(shopify([oil(1, { price: '120.00', compareAt: '150.00', stock: 7 }), oil(2)]).deps);
    expect(done).toMatchObject({ status: 'done', trigger: 'automatic', created_count: 1, updated_count: 1, error_count: 0 });
    expect(await here(1)).toMatchObject({ name: 'My oil 1', description: 'My words', photos: ['https://my.example/photo.jpg'], status: 'published', price: 12000, compare_at: 15000, stock: 7 });
    expect(await here(2)).toMatchObject({ name: 'Store oil 2', status: 'draft', price: 10000 });
    // The Shopify variant id of each variant here (backlog 340).
    expect(await q('SELECT source_product_id, source_variant_id FROM shop_variant_sources WHERE variant_id=$1', [(await here(1)).variant_id])).toEqual([{ source_product_id: '1', source_variant_id: '10' }]);
    // The sale ends in the store.
    await run(shopify([oil(1, { price: '150.00', stock: 7 }), oil(2)]).deps);
    expect(await here(1)).toMatchObject({ price: 15000, compare_at: null });
  });

  it('leaves the stock alone when it is not part of the sync', async () => {
    await owned(1);
    await save(on());
    await run(shopify([oil(1, { price: '120.00', stock: 7 })]).deps);
    expect(await here(1)).toMatchObject({ price: 12000, stock: null });
  });

  it('writes nothing for an unchanged product, keeps it visible night after night, and writes all again in "Everything"', async () => {
    await owned(1);
    await save(on({ stock: true }));
    const store = [oil(1), oil(2), oil(3)];
    await run(shopify(store).deps);
    const first = await here(1);
    // The owner changes the price here; the store did not change, so it stays.
    await withTenant(asAdmin, (tx) => upsertVariant(tx, accountA, adminA, first.product_id, first.variant_id, { price_minor: 9900 }));
    const mine = await here(1);
    expect(await run(shopify(store).deps)).toMatchObject({ status: 'done', products_seen: 3, created_count: 0, updated_count: 0 });
    expect(await run(shopify(store).deps)).toMatchObject({ updated_count: 0 });
    expect(await here(1)).toEqual(mine);
    expect(mine.status).toBe('published');
    // Same products, other choice.
    await save(on({ mode: 'everything', stock: true }));
    expect(await run(shopify(store).deps)).toMatchObject({ updated_count: 3 });
    expect(await here(1)).toMatchObject({ name: 'Store oil 1', description: 'Text of Store oil 1', photos: ['https://cdn.shopify.example/1.jpg'], status: 'published', price: 10000 });
  });

  it('reads only changes by the hour, from the start of the last good run minus a margin', async () => {
    await save(on());
    const full = shopify([oil(1)]);
    const first = await run(full.deps);
    expect(full.queries).toEqual(['status:active,draft,unlisted']);
    const hourly = shopify([oil(2)]);
    await run(hourly.deps, false);
    const since = new Date(first.created_at.getTime() - 15 * 60_000).toISOString().slice(0, 19);
    expect(hourly.queries).toEqual([`status:active,draft,unlisted updated_at:>'${since}Z'`]);
    // Product 1 was not in this answer: only a whole run says something about missing products.
    expect(hourly.asked).toEqual([]);
    expect(await q("SELECT count(*)::int AS n FROM shop_variant_sources WHERE account_id=$1 AND gone_at IS NOT NULL", [accountA])).toEqual([{ n: 0 }]);
  });

  it('keeps following a variant whose SKU changed in the store, without changing ours', async () => {
    await owned(1);
    await save(on());
    await run(shopify([oil(1)]).deps);
    const variantId = (await here(1)).variant_id;
    expect(await run(shopify([oil(1, { sku: sku('renamed'), price: '77.00' })]).deps)).toMatchObject({ created_count: 0, updated_count: 1, error_count: 0 });
    expect(await here(1)).toMatchObject({ variant_id: variantId, price: 7700 });
    expect(await here('renamed')).toBeUndefined();
  });

  it('a product gone from the store becomes a draft and is listed, never deleted; the owner may publish it again', async () => {
    await owned(1); await owned(2);
    await save(on());
    await run(shopify([oil(1), oil(2)]).deps);
    const without = shopify([oil(1)]);
    await run(without.deps);
    expect(without.asked).toEqual([['gid://shopify/Product/2', 'gid://shopify/Product/1']]);
    expect(await here(1)).toMatchObject({ status: 'published' });
    const gone = await here(2);
    expect(gone).toMatchObject({ status: 'draft', name: 'My oil 2' });
    const status = await withTenant(asAdmin, (tx) => productSyncStatus(tx, accountA));
    expect(status.stores[0].notes).toEqual([{ kind: 'gone', product_id: gone.product_id, name: 'My oil 2' }]);
    // Published again on purpose: the next night leaves it.
    await withTenant(asAdmin, (tx) => publishProduct(tx, accountA, adminA, gone.product_id));
    await run(shopify([oil(1)]).deps);
    expect(await here(2)).toMatchObject({ status: 'published' });
  });

  it('hides nothing after an empty, stopped or doubtful answer, or at the product limit', async () => {
    await owned(1); await owned(2); await owned(3);
    const store = [oil(1), oil(2), oil(3)];
    await save(on());
    await run(shopify(store).deps);
    const allThere = async () => { for (const n of [1, 2, 3]) expect((await here(n)).status).toBe('published'); };

    // The store answers with no products at all.
    expect(await run(shopify([]).deps)).toMatchObject({ status: 'done', products_seen: 0 });
    await allThere();
    // The second page is missing its content: the run fails instead of ending early.
    const cut = shopify(store, { page: (body, after) => (after ? { data: {} } : body) });
    expect(await run(cut.deps)).toMatchObject({ status: 'failed', error_code: 'bad_response' });
    await allThere();
    // The worker dies after the first page.
    await makeDue(); await scheduleProductSyncs(Date.now(), true);
    const dying = shopify(store, { page: (body, after) => { if (after) throw new Error('worker crashed'); return body; } });
    await expect(handlePlatformImportJob(accountA, { importId: (await lastRun()).id }, attempt, () => {}, dying.deps)).rejects.toThrow('worker crashed');
    await allThere();
    await q("UPDATE shop_platform_imports SET status='canceled', completed_at=now() WHERE account_id=$1 AND status='running'", [accountA]);
    // A page shifted and product 3 was not sent, but the store still has it.
    const shifted = shopify(store, { page: (body) => JSON.parse(JSON.stringify(body).replace('"hasNextPage":true', '"hasNextPage":false')) });
    expect(await run(shifted.deps)).toMatchObject({ status: 'done', products_seen: 2 });
    expect(shifted.asked).toEqual([['gid://shopify/Product/3', 'gid://shopify/Product/1']]);
    await allThere();
    // The store says that nothing exists, not even what it has just sent.
    expect(await run(shopify([oil(1), oil(2)], { exists: (nodes) => nodes.map(() => null) }).deps)).toMatchObject({ status: 'failed', error_code: 'bad_response' });
    await allThere();
    // The run stops at 5,000 products.
    await q('UPDATE shop_product_sync SET failure_count=0 WHERE account_id=$1', [accountA]);
    await makeDue(); await scheduleProductSyncs(Date.now(), true);
    await q("UPDATE shop_platform_imports SET products_seen=4999 WHERE account_id=$1 AND status='queued'", [accountA]);
    const many = shopify([oil(1), oil(2)]);
    await handlePlatformImportJob(accountA, { importId: (await lastRun()).id }, attempt, () => {}, many.deps);
    expect(await lastRun()).toMatchObject({ status: 'done', error_code: 'product_limit', products_seen: 5000 });
    expect(many.asked).toEqual([]);
    await allThere();
  });

  it('a full run that a crash cut in two still counts as one: nothing seen before the crash is hidden or asked about', async () => {
    await owned(1); await owned(3);
    const store = [oil(1), oil(2), oil(3)];
    await save(on());
    await run(shopify(store).deps);
    await makeDue(); await scheduleProductSyncs(Date.now(), true);
    const { id } = await lastRun();
    const dying = shopify(store, { page: (body, after) => { if (after) throw new Error('worker crashed'); return body; } });
    await expect(handlePlatformImportJob(accountA, { importId: id }, attempt, () => {}, dying.deps)).rejects.toThrow('worker crashed');
    const again = shopify(store);
    await handlePlatformImportJob(accountA, { importId: id }, attempt, () => {}, again.deps);
    expect(await lastRun()).toMatchObject({ id, status: 'done', products_seen: 3 });
    // Only the second page was read again.
    expect([again.queries.length, again.asked]).toEqual([1, []]);
    expect([(await here(1)).status, (await here(3)).status]).toEqual(['published', 'published']);
  });

  it('pauses when the person who turned it on was removed', async () => {
    await save(on());
    await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [accountA, adminA]);
    try {
      expect(await run(shopify([oil(1)]).deps)).toMatchObject({ status: 'failed', error_code: 'not_allowed' });
      expect(await syncRow()).toMatchObject({ status: 'paused', pause_code: 'not_allowed' });
    } finally {
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin')", [accountA, adminA]);
    }
  });

  it('the nightly clean-up deletes its old runs, never an import by hand, also with the switch off', async () => {
    await save(on());
    await run(shopify([oil(1)]).deps);
    await run(shopify([oil(1)]).deps);
    const recent = (await lastRun()).id;
    await q(`INSERT INTO shop_platform_imports(account_id,requested_by,platform,source_url,status) VALUES($1,$2,'shopify',$3,'done')`, [accountA, adminA, shopA]);
    await q("UPDATE shop_platform_imports SET created_at=now()-interval '15 days' WHERE account_id=$1 AND id<>$2", [accountA, recent]);
    delete process.env.PRODUCT_SYNC_ENABLED;
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    expect((await runDataRetentionSweep()).productSyncRuns).toBeGreaterThanOrEqual(1);
    expect(await q('SELECT trigger, id=$2 AS recent FROM shop_platform_imports WHERE account_id=$1 ORDER BY 1', [accountA, recent])).toEqual([{ trigger: 'automatic', recent: true }, { trigger: 'manual', recent: false }]);
  });

  it('a product the shop deleted and made again is followed on, not hidden', async () => {
    await owned(1); await owned(2);
    await save(on());
    await run(shopify([oil(1), oil(2)]).deps);
    const again: FakeProduct = { id: 99, title: 'Store oil 2 again', variants: [{ id: 990, sku: sku(2), price: '88.00' }] };
    expect(await run(shopify([oil(1), again]).deps)).toMatchObject({ created_count: 0, updated_count: 1, error_count: 0 });
    expect(await here(2)).toMatchObject({ status: 'published', name: 'My oil 2', price: 8800 });
    expect(await q('SELECT source_variant_id FROM shop_variant_sources WHERE variant_id=$1 AND gone_at IS NULL', [(await here(2)).variant_id])).toEqual([{ source_variant_id: '990' }]);
  });

  it('lists an option the shop does not have instead of putting it on sale', async () => {
    await owned(1);
    await save(on());
    const two: FakeProduct = { ...oil(1), variants: [...oil(1).variants, { id: 11, sku: sku('1b'), price: '130.00' }] };
    await run(shopify([two]).deps);
    expect(await here('1b')).toBeUndefined();
    const { product_id } = await here(1);
    expect((await withTenant(asAdmin, (tx) => productSyncStatus(tx, accountA))).stores[0].notes).toEqual([{ kind: 'options', product_id, name: 'My oil 1' }]);
    // The owner adds it by hand: the next read links it.
    await withTenant(asAdmin, (tx) => upsertVariant(tx, accountA, adminA, product_id, null, { sku: sku('1b'), price_minor: 100 }));
    await run(shopify([two]).deps);
    expect(await here('1b')).toMatchObject({ price: 13000 });
    expect((await withTenant(asAdmin, (tx) => productSyncStatus(tx, accountA))).stores[0].notes).toEqual([]);
  });

  it('two workers start one run, an import by hand waits its turn, and a dead run does not block the workspace', async () => {
    await save(on());
    const started = await Promise.all([scheduleProductSyncs(Date.now(), true), scheduleProductSyncs(Date.now(), true)]);
    expect(started.sort()).toEqual([0, 1]);
    const runs = await q("SELECT id FROM shop_platform_imports WHERE account_id=$1", [accountA]);
    expect(runs).toHaveLength(1);
    expect(await q("SELECT payload->>'importId' AS id FROM jobs WHERE tenant_id=$1 AND type='commerce.platform_import'", [accountA])).toEqual([{ id: runs[0].id }]);
    await expect(queuePlatformImport(asAdmin, { platform: 'shopify' })).rejects.toMatchObject({ code: 'import_running' });
    // The other way round: due while something else is being read.
    await makeDue();
    expect(await scheduleProductSyncs(Date.now(), true)).toBe(0);
    expect((await syncRow()).next_run_at.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    // Its job is gone.
    await q("UPDATE jobs SET status='failed' WHERE tenant_id=$1", [accountA]);
    await q("UPDATE shop_platform_imports SET created_at=now()-interval '20 minutes' WHERE account_id=$1", [accountA]);
    await q("UPDATE shop_product_sync SET settings_at=now()-interval '1 hour' WHERE account_id=$1", [accountA]);
    await scheduleProductSyncs(Date.now(), true);
    expect(await lastRun()).toMatchObject({ status: 'failed', error_code: 'import_failed' });
    expect(await syncRow()).toMatchObject({ failure_count: 1, status: 'on' });
    // Each store has its own second of the hour, between one and two hours from the full hour before.
    await makeDue(); await scheduleProductSyncs(Date.now(), true);
    const next = (await syncRow()).next_run_at.getTime() - Math.floor(Date.now() / 3_600_000) * 3_600_000;
    expect(next).toBeGreaterThanOrEqual(3_600_000);
    expect(next).toBeLessThan(7_200_000);
  });

  it('pauses and tells the admins after three failed runs, and a good run in between starts the count again', async () => {
    await save(on());
    const down = () => shopify([], { status: 503 }).deps;
    await run(down()); await run(down());
    expect(await syncRow()).toMatchObject({ status: 'on', failure_count: 2 });
    await run(shopify([oil(1)]).deps);
    expect(await syncRow()).toMatchObject({ status: 'on', failure_count: 0 });
    await run(down()); await run(down());
    expect(await alerts()).toBe(0);
    await run(down());
    expect(await syncRow()).toMatchObject({ status: 'paused', failure_count: 3, pause_code: 'unreachable' });
    expect(await alerts()).toBe(1);
    await makeDue();
    expect(await scheduleProductSyncs(Date.now(), true)).toBe(0);
  });

  it('pauses at once when the person who turned it on loses the shop role, and asks the store nothing', async () => {
    await save(on());
    await q("UPDATE account_memberships SET role='agent' WHERE account_id=$1 AND user_id=$2", [accountA, adminA]);
    const store = shopify([oil(1)]);
    expect(await run(store.deps)).toMatchObject({ status: 'failed', error_code: 'not_allowed' });
    expect(store.fetch).not.toHaveBeenCalled();
    expect(await syncRow()).toMatchObject({ status: 'paused', pause_code: 'not_allowed' });
    expect(await alerts()).toBe(1);
  });

  it('needs product access: refused without read_products, paused when Shopify denies it', async () => {
    await q("UPDATE shopify_stores SET scopes='read_orders' WHERE account_id=$1", [accountA]);
    await expect(save(on())).rejects.toMatchObject({ code: 'shopify_scope_missing' });
    await q("UPDATE shopify_stores SET scopes='read_orders,read_products' WHERE account_id=$1", [accountA]);
    await save(on());
    await run(shopify([], { status: 403 }).deps);
    expect(await syncRow()).toMatchObject({ status: 'paused', pause_code: 'scope_missing' });
  });

  it('stops in the middle of a run when it is turned off, and a changed choice counts for the next page', async () => {
    await owned(1); await owned(3);
    await save(on({ mode: 'everything' }));
    const store = shopify([oil(1), oil(2), oil(3)]);
    const inner = store.fetch.getMockImplementation()!;
    let calls = 0;
    store.fetch.mockImplementation(async (url, init) => { if (++calls === 2) await save(on()); return inner(url, init); });
    expect(await run(store.deps)).toMatchObject({ status: 'done' });
    expect((await here(1)).name).toBe('Store oil 1');
    expect(await here(3)).toMatchObject({ name: 'My oil 3', price: 10000 });
    // The run began before the change, so the next one reads everything.
    expect((await syncRow()).changes_read_until).toBeNull();

    await q('UPDATE shop_variants SET price_minor=1 WHERE account_id=$1 AND sku=$2', [accountA, sku(3)]);
    const off = shopify([oil(1), oil(2), oil(3, { price: '5.00' })]);
    const answer = off.fetch.getMockImplementation()!;
    calls = 0;
    off.fetch.mockImplementation(async (url, init) => { if (++calls === 2) await save({ platform: 'shopify', on: false }); return answer(url, init); });
    expect(await run(off.deps)).toMatchObject({ status: 'canceled', error_code: null });
    expect((await here(3)).price).toBe(1);
    expect(await syncRow()).toMatchObject({ status: 'off', failure_count: 0 });
  });

  it('goes off with the Shopify connection and does not come back with it', async () => {
    await save(on());
    await withTenant({ accountId: accountA, role: 'owner' }, (tx) => stopShopifyStore(tx, accountA), getWorkerPrisma());
    expect(await syncRow()).toMatchObject({ status: 'off' });
    await withTenant(asAdmin, (tx) => saveShopifyStore(tx, accountA, { shop: shopA, accessToken: 'test-only', scopes: ['read_products'] }));
    expect(await syncRow()).toMatchObject({ status: 'off' });
    // Another shop takes its place.
    await save(on());
    await withTenant(asAdmin, (tx) => saveShopifyStore(tx, accountA, { shop: `other-${seed}.myshopify.com`, accessToken: 'test-only', scopes: ['read_products'] }));
    expect(await q('SELECT status FROM shop_product_sync WHERE account_id=$1', [accountA])).toEqual([{ status: 'off' }]);
    // Shopify asks for a new connection: no run until then.
    await q('DELETE FROM shopify_stores WHERE account_id=$1', [accountA]);
    await q('INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,scopes) VALUES($1,$2,$3,$4)', [accountA, shopA, encrypt('test-only'), 'read_products']);
    await save(on());
    await q('UPDATE shopify_stores SET reconnect_required_at=now() WHERE account_id=$1', [accountA]);
    expect(await scheduleProductSyncs(Date.now(), true)).toBe(0);
  });

  it('new products that do not fit the plan do not hold up the prices of the others', async () => {
    await owned(1);
    await save(on());
    const [plan] = await q('SELECT plan_id FROM account_subscriptions WHERE account_id=$1', [accountA]);
    const spy = vi.spyOn(await import('@/lib/billing/limits'), 'requireItemRoom').mockImplementation(async () => {
      const { PlanLimitError } = await import('@/lib/billing/entitlements');
      throw Object.assign(Object.create(PlanLimitError.prototype), { message: String(plan.plan_id) });
    });
    try {
      expect(await run(shopify([oil(1, { price: '66.00' }), oil(2)]).deps)).toMatchObject({ status: 'done', error_code: 'plan_limit', created_count: 0, updated_count: 1 });
    } finally { spy.mockRestore(); }
    expect((await here(1)).price).toBe(6600);
    expect(await here(2)).toBeUndefined();
    // With room again, the next night brings it.
    await run(shopify([oil(1, { price: '66.00' }), oil(2)]).deps);
    expect(await here(2)).toMatchObject({ status: 'draft' });
  });

  // ---------------------------------------------------------------- WooCommerce

  const wooProduct = (id: number, over = {}) => ({ id, type: 'simple', name: `Woo ${id}`, sku: sku(id), regular_price: '40', manage_stock: true, stock_quantity: 3, tags: [], categories: [], images: [], ...over });
  function woo(products: ReturnType<typeof wooProduct>[]) {
    const urls: string[] = [];
    const fetch = vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      expect(init.method).toBe('GET');
      expect(url.startsWith(wooA)).toBe(true);
      expect(init.headers.authorization).toBe(`Basic ${Buffer.from(`${KEY}:${SECRET}`).toString('base64')}`);
      urls.push(url);
      const at = new URL(url).searchParams;
      if (at.has('include')) return ok(products.filter((p) => at.get('include')!.split(',').includes(String(p.id))).map((p) => ({ id: p.id })));
      return ok(at.get('page') === '1' ? products : []);
    });
    return { deps: { fetch, sleep: async () => {} } as unknown as PlatformDeps, fetch, urls };
  }

  it('WooCommerce: keeps the key encrypted and out of reach, reads until an empty page, hides what is gone', async () => {
    await owned(1); await owned(2);
    await save(wooOn());
    const row = await syncRow();
    expect(row).toMatchObject({ status: 'on', has_key: true, key_agreed_by: adminA });
    expect(row.credentials_enc).not.toContain(KEY);
    expect(row.credentials_enc).not.toContain(SECRET);
    await expect(withTenant(asAdmin, (tx) => tx.$queryRaw`SELECT credentials_enc FROM shop_product_sync`)).rejects.toThrow(/permission denied/);
    const store = woo([wooProduct(1), wooProduct(2)]);
    expect(await run(store.deps)).toMatchObject({ status: 'done', credentials_enc: null, updated_count: 2 });
    // The page was short, and the sync still looked for another.
    expect(store.urls.map((u) => new URL(u).searchParams.get('page'))).toEqual(['1', '2']);
    expect(await here(1)).toMatchObject({ name: 'My oil 1', price: 4000, stock: 3 });
    const status = await withTenant(asAdmin, (tx) => platformStatus(tx, accountA));
    expect(status.sync?.stores[0]).toMatchObject({ platform: 'woocommerce', store: wooA, status: 'on', has_key: true, last_run: { status: 'done' } });
    expect(status.imports).toEqual([]);
    expect(JSON.stringify(status)).not.toContain(KEY);
    await run(woo([wooProduct(1)]).deps);
    expect([(await here(1)).status, (await here(2)).status]).toEqual(['published', 'draft']);
    const hourly = woo([]);
    await run(hourly.deps, false);
    expect(hourly.urls[0]).toMatch(/&modified_after=\d{4}-\d\d-\d\dT\d\d%3A\d\d%3A\d\d&dates_are_gmt=true$/);
    expect(JSON.stringify(await q('SELECT payload, last_error FROM jobs WHERE tenant_id=$1', [accountA]))).not.toContain(SECRET);
    expect(JSON.stringify(await q('SELECT metadata FROM audit_logs WHERE account_id=$1', [accountA]))).not.toContain(KEY);
  });

  it('WooCommerce: the key goes when the sync is turned off, the store is disconnected or the login is refused', async () => {
    await save(wooOn());
    await save({ platform: 'woocommerce', storeId: wooAId, on: false });
    expect(await syncRow()).toMatchObject({ status: 'off', credentials_enc: null, has_key: false });
    await expect(save(wooOn({ key: null }))).rejects.toMatchObject({ code: 'invalid', field: 'consumer_key' });

    await save(wooOn());
    await save(wooOn({ key: null, mode: 'everything' }));
    expect(await syncRow()).toMatchObject({ status: 'on', mode: 'everything', has_key: true });
    const refused = vi.fn(async () => ({ status: 401, body: '', retryAfter: null }));
    expect(await run({ fetch: refused, sleep: async () => {} } as unknown as PlatformDeps)).toMatchObject({ status: 'failed', error_code: 'unauthorized' });
    expect(refused).toHaveBeenCalledOnce();
    expect(await syncRow()).toMatchObject({ status: 'paused', pause_code: 'unauthorized', credentials_enc: null });

    // Disconnected while a run waits: the sync, its key and the run go together.
    await save(wooOn());
    await scheduleProductSyncs(Date.now(), true);
    const { id } = await lastRun();
    await withTenant(asAdmin, (tx) => deleteWooStore(tx, accountA, wooAId));
    expect(await syncRow()).toBeUndefined();
    expect(await lastRun()).toBeUndefined();
    const store = woo([]);
    await handlePlatformImportJob(accountA, { importId: id }, attempt, () => {}, store.deps);
    expect(store.fetch).not.toHaveBeenCalled();
  });

  it('the database refuses a key without agreement, a key while off, and WooCommerce on without a key', async () => {
    const insert = (columns: string, values: string) => q(`INSERT INTO shop_product_sync(account_id, woo_store_id, turned_on_by, ${columns}) VALUES($1,$2,$3,${values})`, [accountA, wooAId, adminA]);
    await expect(insert('credentials_enc', "'x'")).rejects.toThrow(/shop_product_sync_key_check/);
    await expect(insert('status, credentials_enc, key_agreed_at, key_agreed_by', "'off','x',now(),$3")).rejects.toThrow(/shop_product_sync_key_check/);
    await expect(insert('status', "'on'")).rejects.toThrow(/shop_product_sync_woo_key_check/);
  });

  it('[TEN-01] agents change nothing, and another workspace neither sees, links nor uses anything', async () => {
    await expect(save(on(), asAgent)).rejects.toThrow();
    await expect(save(wooOn({ storeId: wooBId }))).rejects.toMatchObject({ code: 'platform_not_connected' });
    expect(await syncRow()).toBeUndefined();
    await owned(1);
    await save(on());
    await run(shopify([oil(1)]).deps);
    const { id } = await syncRow();
    const read = (ctx: Ctx, table: string) => withTenant(ctx, (tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT account_id FROM ${table}`));
    for (const table of ['shop_product_sync', 'shop_variant_sources']) {
      expect(await read(asOwnerB, table)).toEqual([]);
      expect((await read(asAdmin, table)).length).toBeGreaterThan(0);
    }
    expect(await read(asAgent, 'shop_product_sync')).toEqual([]);
    expect((await withTenant(asOwnerB, (tx) => productSyncStatus(tx, accountB))).stores).toEqual([]);
    await expect(withTenant(asOwnerB, (tx) => tx.$executeRaw`INSERT INTO shop_product_sync(account_id, woo_store_id, turned_on_by) VALUES(${accountA}::uuid, ${wooAId}::uuid, ${ownerB}::uuid)`)).rejects.toThrow(/row-level security/);
    // A link cannot point into another workspace, whoever writes it.
    const [other] = await q("INSERT INTO shop_products(account_id,name,created_by,slug) VALUES($1,'B',$2,$3) RETURNING id", [accountB, ownerB, `b-${seed}`]);
    const [variant] = await q('INSERT INTO shop_variants(account_id,product_id,sku) VALUES($1,$2,$3) RETURNING id', [accountB, other.id, sku(1)]);
    await expect(q('INSERT INTO shop_variant_sources(account_id,sync_id,source_product_id,source_variant_id,variant_id) VALUES($1,$2,$3,$4,$5)', [accountA, id, '5', '50', variant.id])).rejects.toThrow(/variant_fkey/);
    await expect(withTenant(asAgent, (tx) => tx.$executeRaw`UPDATE shop_variant_sources SET gone_at=now()`)).resolves.toBe(0);
    // The definer lists are for the worker alone.
    await expect(getPrisma().$queryRaw`SELECT * FROM product_syncs_due()`).rejects.toThrow(/permission denied/);
    await expect(getPrisma().$queryRaw`SELECT * FROM product_sync_stale_runs()`).rejects.toThrow(/permission denied/);
  });

  it('does nothing while the switch is off: no runs, a waiting run ends, the status is as before', async () => {
    await save(on());
    await scheduleProductSyncs(Date.now(), true);
    delete process.env.PRODUCT_SYNC_ENABLED;
    const store = shopify([oil(1)]);
    await handlePlatformImportJob(accountA, { importId: (await lastRun()).id }, attempt, () => {}, store.deps);
    expect(store.fetch).not.toHaveBeenCalled();
    expect(await lastRun()).toMatchObject({ status: 'canceled' });
    await makeDue();
    expect(await scheduleProductSyncs(Date.now(), true)).toBe(0);
    expect(Object.keys(await withTenant(asAdmin, (tx) => platformStatus(tx, accountA)))).toEqual(['shopify', 'woocommerce', 'imports']);
  });
});
