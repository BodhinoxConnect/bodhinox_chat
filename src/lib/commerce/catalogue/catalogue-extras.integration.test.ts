import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { loadShopProduct } from '@/lib/commerce/public-shop';
import { listReviews, replyReview } from '@/lib/commerce/review-data';
import { bulkEditProducts } from './bulk-edit';
import { upsertCollection } from './collections';
import { catalogueMediaIds, reorderListings } from './listing-art';
import { CatalogueError, createCategory, duplicateProduct, getShopProduct, listCategories, publishProduct, upsertProduct, upsertVariant } from './products';

// Catalogue extras on PostgreSQL: listing order, product video, related products, picture words, cost and barcode,
// changes to many products at once and review replies. Tenancy, roles, validation, and no cost on the public page.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, ownerB];
const handleA = `cx-${accountA.slice(0, 8)}`;
const asAdmin: TenantContext = { accountId: accountA, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: accountA, userId: agentA, role: 'agent' };
const asOwnerB: TenantContext = { accountId: accountB, userId: ownerB, role: 'owner' };
let db: pg.Client;

const app = <T,>(ctx: TenantContext, fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx, fn);
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e instanceof CatalogueError ? `${e.code}:${e.field ?? ''}` : String(e?.code ?? 'error')));

async function product(ctx: TenantContext, name: string, sku: string, price: number) {
  const p = await app(ctx, (tx) => upsertProduct(tx, ctx.accountId, ctx.userId!, null, { name }));
  await app(ctx, (tx) => upsertVariant(tx, ctx.accountId, ctx.userId!, p.id, null, { sku, price_minor: price, cost_minor: 1234, barcode: '8901234567890' }));
  await app(ctx, (tx) => publishProduct(tx, ctx.accountId, ctx.userId!, p.id));
  return p.id;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('catalogue extras on PostgreSQL', { timeout: 180_000 }, () => {
  let p1 = '', p2 = '', foreign = '', review = '';

  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Cat extras', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'CX A',$2),($3,'CX B',$4)", [accountA, ownerA, accountB, ownerB]);
    await db.query("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [accountA, accountB]);
    await db.query(`INSERT INTO account_memberships(account_id,user_id,role) VALUES ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner')`,
      [accountA, ownerA, adminA, agentA, accountB, ownerB]);
    await db.query(`INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps) VALUES($1,'INR',1800),($2,'INR',1800)`, [accountA, accountB]);
    await db.query(`INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')`, [accountA, handleA]);
    p1 = await product(asAdmin, 'Neem oil', 'CX-1', 10000);
    p2 = await product(asAdmin, 'Neem soap', 'CX-2', 20000);
    foreign = await product(asOwnerB, 'B oil', 'CX-B', 10000);
    const contact = randomUUID();
    await db.query("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'Buyer','+14150000001')", [contact, accountA, ownerA]);
    const order = (await db.query(`INSERT INTO orders(account_id,source,external_id,contact_id,currency,subtotal_minor,total_minor,status)
      VALUES($1,'manual',$2,$3,'INR',100,100,'fulfilled') RETURNING id`, [accountA, `CX-${randomUUID().slice(0, 8)}`, contact])).rows[0].id;
    review = (await db.query("INSERT INTO shop_reviews(account_id,product_id,order_id,rating,body,status) VALUES($1,$2,$3,4,'Good oil','published') RETURNING id",
      [accountA, p1, order])).rows[0].id;
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await db.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('saves video, related products, picture words, cost and barcode, and keeps them on a copy', async () => {
    await app(asAdmin, (tx) => upsertProduct(tx, accountA, adminA, p1, { video_url: 'https://cdn.example.com/a.mp4', related_ids: [p2],
      images: [{ url: 'https://img.example.com/a.png', alt: 'A brown bottle' }] }));
    const stored = await app(asAgent, (tx) => getShopProduct(tx, accountA, p1));
    expect(stored).toMatchObject({ video_url: 'https://cdn.example.com/a.mp4', related_ids: [p2], related: [{ id: p2, name: 'Neem soap' }] });
    expect(stored.images[0].alt).toBe('A brown bottle');
    expect(stored.variants[0]).toMatchObject({ cost_minor: 1234, barcode: '8901234567890' });
    // Only the words change: the picture keeps its row, so its address on the shop stays.
    const again = await app(asAdmin, (tx) => upsertProduct(tx, accountA, adminA, p1, { images: [{ url: 'https://img.example.com/a.png', alt: 'Bottle' }] }));
    expect(again.images[0]).toMatchObject({ id: stored.images[0].id, alt: 'Bottle' });
    // Left out, the words stay.
    const kept = await app(asAdmin, (tx) => upsertProduct(tx, accountA, adminA, p1, { images: [{ url: 'https://img.example.com/a.png' }] }));
    expect(kept.images[0].alt).toBe('Bottle');
    const copy = await app(asAdmin, (tx) => duplicateProduct(tx, accountA, adminA, p1));
    expect(copy).toMatchObject({ video_url: 'https://cdn.example.com/a.mp4', related_ids: [p2] });
    expect(copy.variants[0].cost_minor).toBe(1234);
  });

  it('refuses another workspace, an agent and bad values', async () => {
    expect(await codeOf(app(asAdmin, (tx) => upsertProduct(tx, accountA, adminA, p1, { related_ids: [foreign] })))).toBe('invalid:related_ids');
    expect(await codeOf(app(asAdmin, (tx) => upsertProduct(tx, accountA, adminA, p1, { video_url: 'https://example.com/page' })))).toBe('invalid:video_url');
    await expect(app(asAgent, (tx) => upsertProduct(tx, accountA, agentA, p1, { video_url: null }))).rejects.toThrow();
    expect(await codeOf(app(asOwnerB, (tx) => getShopProduct(tx, accountB, p1)))).toBe('not_found:');
  });

  it('never puts the cost on the public page', async () => {
    const page = await loadShopProduct(handleA, p1);
    expect(page?.related.map((p) => p.id)).toContain(p2);
    expect(page?.picked).toBe(1);
    expect(page?.video?.kind).toBe('file');
    expect(page?.seo.gtin).toBe('8901234567890');
    expect(JSON.stringify(page)).not.toMatch(/cost_?minor|1234[,}]/i);
  });

  it('previews without writing, then saves a change to many products for its own workspace only', async () => {
    const body = { ids: [p1, p2, foreign], price: { mode: 'percent', value: 1000 }, compare_at: { mode: 'old' }, tags_add: ['Sale'] };
    const preview = await app(asAdmin, (tx) => bulkEditProducts(tx, accountA, adminA, { ...body, preview: true }));
    expect(preview).toMatchObject({ products: 2, variants: 2, skipped: 1 });
    expect((await app(asAdmin, (tx) => getShopProduct(tx, accountA, p2))).variants[0].price_minor).toBe(20000);
    // An agent's change reaches nothing.
    await app(asAgent, (tx) => bulkEditProducts(tx, accountA, agentA, { ...body, check: preview.check })).catch(() => null);
    expect((await app(asAdmin, (tx) => getShopProduct(tx, accountA, p2))).variants[0].price_minor).toBe(20000);
    await app(asAdmin, (tx) => bulkEditProducts(tx, accountA, adminA, { ...body, check: preview.check }));
    const saved = await app(asAdmin, (tx) => getShopProduct(tx, accountA, p2));
    expect(saved.variants[0]).toMatchObject({ price_minor: 22000, compare_at_minor: 20000, cost_minor: 1234 });
    expect(saved.tags).toContain('sale');
    expect((await app(asOwnerB, (tx) => getShopProduct(tx, accountB, foreign))).variants[0].price_minor).toBe(10000);
  });

  it('refuses a save whose prices changed since the preview, and records each old and new price', async () => {
    const priceOf = async () => (await app(asAdmin, (tx) => getShopProduct(tx, accountA, p2))).variants[0];
    const { id, price_minor: start } = await priceOf();
    const body = { ids: [p2], price: { mode: 'amount', value: 500 } };
    const see = () => app(asAdmin, (tx) => bulkEditProducts(tx, accountA, adminA, { ...body, preview: true }));
    const save = (check?: string | null) => app(asAdmin, (tx) => bulkEditProducts(tx, accountA, adminA, { ...body, check }));
    const old = await see();
    await db.query('UPDATE shop_variants SET price_minor=price_minor+100 WHERE id=$1', [id]);
    expect(await codeOf(save(old.check))).toBe('conflict:price');
    expect(await codeOf(save())).toBe('conflict:price');
    expect((await priceOf()).price_minor).toBe(start! + 100);
    await save((await see()).check);
    expect((await priceOf()).price_minor).toBe(start! + 600);
    // A second press of the same save does not raise it again.
    expect(await codeOf(save(old.check))).toBe('conflict:price');
    const { rows } = await db.query("SELECT user_id::text AS by, metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.variant_updated' AND resource_id=$2 AND metadata->>'price_to'=$3", [accountA, id, String(start! + 600)]);
    expect(rows).toEqual([{ by: adminA, metadata: { product_id: p2, bulk: true, price_from: start! + 100, price_to: start! + 600 } }]);
  });

  it('orders categories for admins of their own workspace only', async () => {
    const a = (await app(asAdmin, (tx) => createCategory(tx, accountA, adminA, { name: 'One' }))).id;
    const b = (await app(asAdmin, (tx) => createCategory(tx, accountA, adminA, { name: 'Two' }))).id;
    await app(asAdmin, (tx) => reorderListings(tx, accountA, adminA, 'category', { ids: [b, a] }));
    expect((await app(asAdmin, (tx) => listCategories(tx, accountA))).map((c) => c.id)).toEqual([b, a]);
    expect(await codeOf(app(asOwnerB, (tx) => reorderListings(tx, accountB, ownerB, 'category', { ids: [a, b] })))).toBe('not_found:');
    await expect(app(asAgent, (tx) => reorderListings(tx, accountA, agentA, 'category', { ids: [a, b] }))).rejects.toThrow();
  });

  it('lets the public have a listing picture only while its category is live or its collection published', async () => {
    const media = randomUUID(), ref = `media:${media}`;
    const category = (await app(asAdmin, (tx) => createCategory(tx, accountA, adminA, { name: 'Pictured' }))).id;
    const served = () => app(asAdmin, (tx) => catalogueMediaIds(tx, accountA, media));
    expect(await served()).toEqual([]);
    await db.query('UPDATE shop_categories SET image=$2 WHERE id=$1', [category, ref]);
    expect(await served()).toEqual([media]);
    expect(await app(asOwnerB, (tx) => catalogueMediaIds(tx, accountB, media))).toEqual([]);
    await db.query('UPDATE shop_categories SET archived_at=now() WHERE id=$1', [category]);
    expect(await served()).toEqual([]);
    const made = await app(asAdmin, (tx) => upsertCollection(tx, accountA, adminA, null, { title: 'Pictured', kind: 'manual', published: false, product_ids: [p1] }));
    await db.query('UPDATE shop_collections SET image=$2 WHERE id=$1', [made.id, ref]);
    expect(await served()).toEqual([]);
    await db.query('UPDATE shop_collections SET published=true WHERE id=$1', [made.id]);
    expect(await served()).toEqual([media]);
  });

  it('answers a review, shows the answer on the shop and filters the list', async () => {
    await expect(replyReview({ ...asAgent, userId: agentA }, review, 'No')).rejects.toThrow();
    await expect(replyReview({ ...asOwnerB, userId: ownerB }, review, 'No')).rejects.toThrow();
    expect((await replyReview({ ...asAdmin, userId: adminA }, review, 'Thank you')).reply).toBe('Thank you');
    expect((await loadShopProduct(handleA, p1))?.reviews.latest[0].reply).toBe('Thank you');
    expect((await listReviews(asAdmin, { status: null, before: null, q: 'thank', rating: 4, productId: p1 })).reviews).toHaveLength(1);
    expect((await listReviews(asAdmin, { status: null, before: null, rating: 5 })).reviews).toHaveLength(0);
    expect((await listReviews(asOwnerB, { status: null, before: null })).reviews).toHaveLength(0);
    expect((await replyReview({ ...asAdmin, userId: adminA }, review, null)).reply).toBeUndefined();
  });
});
