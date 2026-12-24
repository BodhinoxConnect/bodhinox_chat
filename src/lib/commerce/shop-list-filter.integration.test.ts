import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { loadShopAll, loadShopCategory, loadShopCollection } from './public-shop';
import { facetKey } from './shop-list-filter';
import { searchShop, searchSuggestions } from './shop-search';

// The filters, the sold-out-last order and the wider search of the shop's lists on PostgreSQL: several values of several options
// match one variant, every choice stays inside the shop's own account, and paging keeps its place.
const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const account = randomUUID(), other = randomUUID(), owner = randomUUID(), category = randomUUID(), collection = randomUUID();
const shirt = randomUUID(), cap = randomUUID(), gone = randomUUID(), foreign = randomUUID();
const handle = `lf-${account.slice(0, 8)}`, otherHandle = `lf-${other.slice(0, 8)}`;
let db: pg.Client;

const names = (page: { products: Array<{ name: string }> } | null) => page?.products.map((p) => p.name);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('shop list filters on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const q = (sql: string, values: unknown[]) => db.query(sql, values);
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'LF owner','test-only-hash')", [owner, `${owner}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'LF shop',$3),($2,'LF other',$3)", [account, other, owner]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,'basic'),($2,'basic')", [account, other]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [account, other, owner]);
    await q("INSERT INTO commerce_settings(account_id,currency,default_tax_rate_bps,checkout_enabled,cod_enabled,cod_fee_minor) VALUES($1,'INR',0,true,false,0),($2,'INR',0,true,false,0)", [account, other]);
    await q(`INSERT INTO shop_storefronts(account_id,handle,published,template,document) VALUES($1,$2,true,'wellness',$5::jsonb),($3,$4,true,'wellness',$6::jsonb)`,
      [account, handle, other, otherHandle, JSON.stringify({ listPage: { all: true, soldOutLast: true }, searchWords: [['tee', 'shirt']] }), JSON.stringify({ listPage: { all: true } })]);
    await q("INSERT INTO shop_categories(id,account_id,name) VALUES($1,$2,'Clothes')", [category, account]);
    for (const [id, acc, name, brand, tags, cat] of [
      [shirt, account, 'Alpha shirt', 'Acme', ['summer'], category], [cap, account, 'Beta cap', 'Other', [], category],
      [gone, account, 'Aardvark gone', 'Acme', [], category], [foreign, other, 'Foreign shirt', 'Acme', ['summer'], null],
    ] as const) {
      await q(`INSERT INTO shop_products(id,account_id,name,status,content_reviewed_at,brand,tags,category_id) VALUES($1,$2,$3,'published',now(),$4,$5::text[],$6)`,
        [id, acc, name, brand, tags, cat]);
    }
    const variant = async (acc: string, product: string, options: Record<string, string>, price: number, stock: number, was: number | null = null) => {
      const id = randomUUID();
      await q(`INSERT INTO shop_variants(id,account_id,product_id,sku,price_minor,compare_at_minor,track_inventory,option_values) VALUES($1,$2,$3,$4,$5,$6,true,$7::jsonb)`,
        [id, acc, product, id.slice(0, 12), price, was, JSON.stringify(options)]);
      await q('INSERT INTO inventory_levels(account_id,variant_id,on_hand) VALUES($1,$2,$3)', [acc, id, stock]);
    };
    await variant(account, shirt, { Size: 'M', Color: 'Red' }, 50000, 5, 60000);
    await variant(account, shirt, { Size: 'L', Color: 'Blue' }, 50000, 0);
    await variant(account, cap, { Size: 'L', Color: 'Red' }, 20000, 3);
    await variant(account, gone, { Size: 'M', Color: 'Red' }, 10000, 0);
    await variant(other, foreign, { Size: 'M', Color: 'Red' }, 10000, 5);
    await q("INSERT INTO shop_collections(id,account_id,title,slug,kind,published) VALUES($1,$2,'Picks','picks','manual',true)", [collection, account]);
    await q('INSERT INTO shop_collection_products(account_id,collection_id,product_id,position) VALUES($1,$2,$3,0),($1,$2,$4,1),($1,$2,$5,2)', [account, collection, gone, cap, shirt]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[account, other]]);
      await db.query('DELETE FROM auth_users WHERE id=$1', [owner]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('matches every option named on one variant, with any of its values', async () => {
    expect(names(await loadShopAll(handle, { option: ['Size:M', 'Size:L', 'Color:Red'] }))).toEqual(['Alpha shirt', 'Beta cap', 'Aardvark gone']);
    // The shirt has Blue and it has M, but not on one variant.
    expect(names(await loadShopAll(handle, { option: ['Size:M', 'Color:Blue'] }))).toEqual([]);
    expect(names(await loadShopAll(handle, { option: ['Size:L', 'Color:Blue'], stock: '1' }))).toEqual([]);
    expect(names(await loadShopAll(handle, { sale: '1', brand: 'acme', tag: 'Summer', stock: '1' }))).toEqual(['Alpha shirt']);
    expect(names(await loadShopAll(handle, { rating: '1' }))).toEqual([]);
  });

  it('counts the choices of this shop only, and shows another shop nothing', async () => {
    const page = await loadShopCategory(handle, category);
    expect(page?.facets.brands).toEqual(['Acme', 'Other']);
    expect(page?.facets.counts[facetKey('brand', 'Acme')]).toBe(2);
    expect(page?.facets.counts[facetKey('option', 'Red', 'Color')]).toBe(3);
    expect(page?.facets.counts[facetKey('stock')]).toBe(2);
    expect(await loadShopCategory(otherHandle, category)).toBeNull();
    expect(names(await loadShopAll(otherHandle, { brand: 'Acme' }))).toEqual(['Foreign shirt']);
  });

  it('puts what is sold out last in every sort, also across pages of a collection', async () => {
    for (const sort of ['name', 'price_asc', 'price_desc', 'newest', 'featured']) {
      expect(names(await loadShopAll(handle, { sort }))?.at(-1), sort).toBe('Aardvark gone');
    }
    expect(names(await loadShopCollection(handle, 'picks'))).toEqual(['Beta cap', 'Alpha shirt', 'Aardvark gone']);
    expect(names(await loadShopCollection(handle, 'picks', { brand: 'Acme' }))).toEqual(['Alpha shirt', 'Aardvark gone']);
  });

  it('finds by brand and the owner\'s words, and falls back to any word', async () => {
    expect(names(await searchShop(handle, 'acme shirt'))).toEqual(['Alpha shirt']);
    expect(names(await searchShop(handle, 'tee'))).toEqual(['Alpha shirt']);
    const similar = await searchShop(handle, 'alpha umbrella');
    expect(similar).toMatchObject({ similar: true, total: 1 });
    expect((await searchShop(handle, 'alpha shirt'))?.similar).toBeUndefined();
    expect(await searchShop(handle, 'foreign')).toMatchObject({ total: 0 });
  });

  it('finds a product by its tag only where the shop shows tags', async () => {
    const [{ document }] = (await db.query('SELECT document FROM shop_storefronts WHERE account_id=$1', [account])).rows;
    expect((await searchShop(handle, 'summer'))?.total).toBe(0);
    expect((await searchSuggestions(handle, 'summer'))?.suggestions).toEqual([]);
    await db.query('UPDATE shop_storefronts SET document=$2 WHERE account_id=$1', [account, JSON.stringify({ ...document, listPage: { ...document.listPage, tags: true } })]);
    expect(names(await searchShop(handle, 'summer'))).toEqual(['Alpha shirt']);
    expect((await searchSuggestions(handle, 'summer'))?.suggestions).toHaveLength(1);
    await db.query('UPDATE shop_storefronts SET document=$2 WHERE account_id=$1', [account, JSON.stringify(document)]);
  });

  it('suggests products with their price, and categories and collections by name', async () => {
    expect(await searchSuggestions(handle, 'cap')).toMatchObject({ currency: 'INR', suggestions: [{ name: 'Beta cap', priceMinor: 20000, varied: false, image: null }] });
    expect((await searchSuggestions(handle, 'cloth'))?.categories).toMatchObject([{ name: 'Clothes' }]);
    expect((await searchSuggestions(handle, 'pick'))?.collections).toMatchObject([{ slug: 'picks' }]);
    expect((await searchSuggestions(otherHandle, 'pick'))?.collections).toEqual([]);
  });
});
