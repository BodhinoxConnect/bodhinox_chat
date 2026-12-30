import { describe, expect, it } from 'vitest';
import {
  parseShopifyExists, parseShopifyPage, parseWooCurrency, shopifyRequestBody, shopifySyncQuery, toImportRows, wooExistsUrl, wooProductsUrl,
  type SourceProduct, type SourceVariant,
} from './platform-import';
import { planSync, syncHash, type KnownHere, type SyncChoice, type SyncTarget } from './product-sync-plan';
import { fullRunDue } from './product-sync-schedule';

// Backlog 333, the pure part: what a page changes in each mode, and which answers of a store are not believed.
const variant = (id: string, over: Partial<SourceVariant> = {}): SourceVariant => ({
  sourceId: id, sku: `SKU-${id}`, fallbackSku: `SHOPIFY-${id}`, options: { Size: id }, price: '100.00', compareAt: null, stock: 5, tracked: true, ...over,
});
const product = (id: string, variants: SourceVariant[], over: Partial<SourceProduct> = {}): SourceProduct => ({
  sourceId: id, name: `Store name ${id}`, description: 'Store text', brand: 'Store brand', productType: null, tags: ['store'],
  imageUrls: ['https://cdn.example/1.jpg'], variants, variantsTruncated: false, ...over,
});
const target = (variantId: string, over: Partial<SyncTarget> = {}): SyncTarget => ({
  variantId, productId: 'product-here', sku: `SKU-${variantId}`, archived: false, productArchived: false, priceMinor: 5000, compareAtMinor: null, track: true, ...over,
});
const nothing: KnownHere = { bySource: new Map(), bySku: new Map(), followed: new Map(), home: new Map() };
const plan = (products: SourceProduct[], here: Partial<KnownHere>, choice: SyncChoice, allowNew = true) =>
  planSync('shopify', products.map((p, i) => ({ product: p, rows: toImportRows(p, i + 1, 'INR').rows, row: i + 1 })), { ...nothing, ...here }, choice, allowNew);
const AT_HOME = new Map([['9', { productId: 'product-here', archived: false }]]);
const PRICES: SyncChoice = { mode: 'prices', stock: false };
const ALL: SyncChoice = { mode: 'everything', stock: true };

describe('planSync', () => {
  it('writes price and nothing else in "prices", and the stock only when it is wanted', () => {
    const here = { bySku: new Map([['SKU-1', target('1')]]) };
    const [row] = plan([product('9', [variant('1')])], here, PRICES).planned;
    expect(row).toMatchObject({ kind: 'update', key: 'p:product-here', first: false, patch: {} });
    expect(row.row).toEqual({ rowNumber: 1, sku: 'SKU-1', priceMinor: 10000, compareAtMinor: null });
    expect(plan([product('9', [variant('1')])], here, { mode: 'prices', stock: true }).planned[0].row).toMatchObject({ trackInventory: true, stock: 5 });
  });

  it('writes no row when the price is right already, only the count', () => {
    const here = { bySku: new Map([['SKU-1', target('1', { priceMinor: 10000 })]]) };
    expect(plan([product('9', [variant('1')])], here, PRICES)).toMatchObject({ planned: [], stock: [], links: [{ variantId: '1' }] });
    expect(plan([product('9', [variant('1')])], here, { mode: 'prices', stock: true })).toMatchObject({ planned: [], stock: [{ row: 1, variantId: '1', stock: 5 }] });
  });

  it('ends a sale: a compare-at price the store dropped is cleared', () => {
    const here = { bySku: new Map([['SKU-1', target('1', { priceMinor: 10000, compareAtMinor: 15000 })]]) };
    expect(plan([product('9', [variant('1')])], here, PRICES).planned[0].row.compareAtMinor).toBeNull();
  });

  it('replaces texts and photos in "everything", but never our SKU', () => {
    const here = { bySource: new Map([['1', target('1', { sku: 'OLD-SKU' })]]), followed: new Map([['1', '1']]), home: AT_HOME };
    const [row] = plan([product('9', [variant('1')])], here, ALL).planned;
    expect(row).toMatchObject({ first: true, key: 'p:product-here', row: { sku: 'OLD-SKU', options: { Size: '1' }, stock: 5 },
      patch: { name: 'Store name 9', description: 'Store text', imageUrls: ['https://cdn.example/1.jpg'] } });
  });

  it('creates a new product whole, and not at all without room in the plan', () => {
    const made = plan([product('9', [variant('1'), variant('2')])], {}, PRICES);
    expect(made.planned.map((p) => [p.kind, p.key, p.first])).toEqual([['create', 'n:shopify:9', true], ['create', 'n:shopify:9', false]]);
    expect(made.planned[0].patch.name).toBe('Store name 9');
    // Without stock the count stays empty: tracked and none on hand, so nothing can be sold by accident.
    expect(made.planned[0].row).toMatchObject({ trackInventory: true, stock: undefined });
    expect(made.links.map((l) => l.newSku)).toEqual(['SKU-1', 'SKU-2']);
    expect(plan([product('9', [variant('1')])], {}, PRICES, false)).toEqual({ planned: [], stock: [], links: [], resting: [], errors: [] });
  });

  it('lists a new option of a known product in "prices" and adds it in "everything"', () => {
    const here = { bySource: new Map([['1', target('1')]]), followed: new Map([['1', '1']]), home: AT_HOME };
    const listed = plan([product('9', [variant('1'), variant('2')])], here, PRICES);
    expect(listed.planned.map((p) => p.kind)).toEqual(['update']);
    expect(listed.links).toContainEqual({ sourceProductId: '9', sourceVariantId: '2', variantId: null, newSku: null });
    expect(plan([product('9', [variant('1'), variant('2')])], here, ALL).planned.map((p) => p.kind)).toEqual(['update', 'create']);
  });

  it('leaves alone what the owner archived', () => {
    const here = { bySource: new Map([['1', target('1', { archived: true, productArchived: true })]]), followed: new Map([['1', '1']]), home: new Map([['9', { productId: 'product-here', archived: true }]]) };
    // It is named, so that it does not count as up to date once it is restored.
    for (const choice of [PRICES, ALL]) expect(plan([product('9', [variant('1'), variant('2')])], here, choice)).toMatchObject({ planned: [], stock: [], resting: ['1'], errors: [] });
  });

  it('goes on with a product whose options were all replaced in the store: added in "everything", listed in "prices"', () => {
    const replaced = [product('9', [variant('7'), variant('8')])];
    expect(plan(replaced, { home: AT_HOME }, ALL).planned.map((p) => [p.kind, p.key])).toEqual([['create', 'p:product-here'], ['create', 'p:product-here']]);
    expect(plan(replaced, { home: AT_HOME }, PRICES)).toMatchObject({ planned: [], links: [{ sourceVariantId: '7', variantId: null, newSku: null }, { sourceVariantId: '8', variantId: null, newSku: null }] });
  });

  it('does not guess when a SKU moved to another variant of the store', () => {
    // Variant 1 was renamed in the store; its old SKU now belongs to variant 2 of another product.
    const mine = target('1', { sku: 'SKU-2' });
    const here = { bySource: new Map([['1', mine]]), bySku: new Map([['SKU-2', mine]]), followed: new Map([['1', '1']]), home: AT_HOME };
    const out = plan([product('9', [variant('1', { price: '70.00' })]), product('8', [variant('2', { price: '999.00' })])], here, PRICES);
    expect(out.planned.map((p) => [p.row.sku, p.row.priceMinor])).toEqual([['SKU-2', 7000]]);
    expect(out.errors).toEqual([{ row: 2, field: 'sku', code: 'sku_conflict' }]);
  });
});

describe('syncHash', () => {
  it('ignores texts in "prices", and changes with the mode, the stock choice and the currency', () => {
    const p = product('9', [variant('1')]), renamed = { ...p, name: 'Other' };
    expect(syncHash(p, PRICES, 'INR')).toBe(syncHash(renamed, PRICES, 'INR'));
    expect(syncHash(p, ALL, 'INR')).not.toBe(syncHash(renamed, ALL, 'INR'));
    expect(new Set([syncHash(p, PRICES, 'INR'), syncHash(p, { ...PRICES, stock: true }, 'INR'), syncHash(p, ALL, 'INR'), syncHash(p, PRICES, 'USD')]).size).toBe(4);
  });
  it('sees a sale in the store as a change only when the stock is part of the sync', () => {
    const p = product('9', [variant('1')]), sold = product('9', [variant('1', { stock: 4 })]), dearer = product('9', [variant('1', { price: '101.00' })]);
    for (const mode of ['prices', 'everything'] as const) {
      expect(syncHash(p, { mode, stock: false }, 'INR')).toBe(syncHash(sold, { mode, stock: false }, 'INR'));
      expect(syncHash(p, { mode, stock: true }, 'INR')).not.toBe(syncHash(sold, { mode, stock: true }, 'INR'));
      expect(syncHash(p, { mode, stock: false }, 'INR')).not.toBe(syncHash(dearer, { mode, stock: false }, 'INR'));
    }
  });
});

describe('what the sync asks and believes', () => {
  const since = new Date('2026-12-26T10:00:00.123Z');
  it('asks for changes only when it has read everything before, and for the currency always', () => {
    expect(JSON.parse(shopifyRequestBody(null)).variables).toEqual({ first: 10, after: null, variants: 30 });
    for (const filter of [undefined, 'x']) expect(JSON.parse(shopifyRequestBody(null, filter)).query).toContain('shop { currencyCode }');
    expect(shopifySyncQuery(null)).toBe('status:active,unlisted');
    expect(shopifySyncQuery(since)).toBe("status:active,unlisted updated_at:>'2026-12-26T10:00:00Z'");
    expect(wooProductsUrl('https://s.example/', 2)).toBe('https://s.example/wp-json/wc/v3/products?per_page=25&page=2&orderby=id&order=asc&status=any');
    expect(wooProductsUrl('https://s.example', 1, since)).toContain('&modified_after=2026-12-26T10%3A00%3A00&dates_are_gmt=true');
    // The sync reads what is for sale, and asks about missing products whatever their status is.
    expect(wooProductsUrl('https://s.example', 1, null)).toMatch(/&status=publish$/);
    expect(wooProductsUrl('https://s.example', 1, since)).toContain('&status=publish&');
    expect(wooExistsUrl('https://s.example', ['1', '2'])).toMatch(/&status=any&_fields=id,status&include=1,2$/);
  });

  it('refuses a Shopify page that does not say for certain what it holds', () => {
    const page = (products: unknown, shop: unknown = { currencyCode: 'INR' }) => JSON.stringify({ data: { shop, products } });
    const good = { pageInfo: { hasNextPage: false }, nodes: [] };
    expect(parseShopifyPage(page(good), true)).toEqual({ products: [], next: null, throttled: false, currency: 'INR' });
    for (const shop of [null, {}, { currencyCode: '' }]) expect(() => parseShopifyPage(page(good, shop), true)).toThrow('currency_unreadable');
    expect(() => parseShopifyPage(page(good, null))).toThrow('currency_unreadable');
    for (const bad of [null, { nodes: [] }, { pageInfo: { hasNextPage: false } }, { ...good, nodes: [null] }, { ...good, pageInfo: { hasNextPage: true, endCursor: null } }]) {
      expect(() => parseShopifyPage(page(bad), true)).toThrow('bad_response');
      expect(parseShopifyPage(page(bad)).next).toBeNull();
    }
  });

  it('reads the WooCommerce currency from its code and nothing else', () => {
    expect(parseWooCurrency('{"code":"INR","name":"Indian rupee","symbol":"&#8377;"}')).toBe('INR');
    for (const bad of ['', '[]', '{}', '{"code":""}', '<html>']) expect(() => parseWooCurrency(bad)).toThrow('currency_unreadable');
  });

  it('reads who is still for sale, one entry per id; an archived product and a draft are found, not for sale', () => {
    const nodes = (list: unknown[]) => JSON.stringify({ data: { nodes: list } });
    const node = (id: number, status: string) => ({ id: `gid://shopify/Product/${id}`, status });
    expect(parseShopifyExists(nodes([node(5, 'ACTIVE'), node(6, 'UNLISTED'), node(7, 'ARCHIVED'), node(8, 'DRAFT'), null]), 5))
      .toEqual({ found: new Set(['5', '6', '7', '8']), forSale: new Set(['5', '6']) });
    // A status we do not know says nothing.
    expect(() => parseShopifyExists(nodes([node(5, 'SOMETHING')]), 1)).toThrow('bad_response');
    expect(() => parseShopifyExists(nodes([{ id: 'gid://shopify/Product/5' }]), 1)).toThrow('bad_response');
    expect(() => parseShopifyExists(JSON.stringify({ data: { nodes: [] } }), 2)).toThrow('bad_response');
    expect(parseShopifyExists(JSON.stringify({ errors: [{ extensions: { code: 'THROTTLED' } }] }), 2)).toBeNull();
  });
});

describe('fullRunDue', () => {
  const at = (iso: string) => new Date(iso);
  // The first hour comes from the id: 01, 02, 03 and 04 o'clock.
  const ids = ['00000000', '00000001', '00000002', '00000003'].map((x) => `${x}-0000-4000-8000-000000000000`);
  it('is once a night in the workspace time zone', () => {
    const due = (last: string | null, now: string) => fullRunDue(last ? at(last) : null, at(now), 'Asia/Kolkata', ids[0]);
    // 01:30 in India.
    expect(due('2026-12-25T20:00:00Z', '2026-12-26T20:00:00Z')).toBe(true);
    expect(due('2026-12-26T20:00:00Z', '2026-12-26T21:00:00Z')).toBe(false);
    expect(due('2026-12-25T20:00:00Z', '2026-12-26T12:00:00Z')).toBe(false);
    expect(due(null, '2026-12-26T12:00:00Z')).toBe(true);
    // The nights were missed.
    expect(due('2026-12-24T20:00:00Z', '2026-12-26T12:00:00Z')).toBe(true);
  });
  it('spreads the stores over the hours from 01:00 to 05:00', () => {
    // 00:30 to 05:30 in India.
    const hours = [19, 20, 21, 22, 23, 24].map((h) => new Date(Date.UTC(2026, 11, 26, h)));
    expect(ids.map((id) => hours.map((h) => fullRunDue(at('2026-12-26T06:00:00Z'), h, 'Asia/Kolkata', id)))).toEqual([
      [false, true, true, true, true, false], [false, false, true, true, true, false], [false, false, false, true, true, false], [false, false, false, false, true, false]]);
  });
});
