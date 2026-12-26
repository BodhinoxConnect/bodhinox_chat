import { describe, expect, it } from 'vitest';
import {
  parseShopifyExists, parseShopifyPage, shopifyRequestBody, shopifySyncQuery, toImportRows, wooExistsUrl, wooProductsUrl,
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
  variantId, productId: 'product-here', sku: `SKU-${variantId}`, archived: false, priceMinor: 5000, compareAtMinor: null, track: true, ...over,
});
const nothing: KnownHere = { bySource: new Map(), bySku: new Map(), followed: new Map(), home: new Map() };
const plan = (products: SourceProduct[], here: Partial<KnownHere>, choice: SyncChoice, allowNew = true) =>
  planSync('shopify', products.map((p, i) => ({ product: p, rows: toImportRows(p, i + 1, 'INR').rows, row: i + 1 })), { ...nothing, ...here }, choice, allowNew);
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
    const here = { bySource: new Map([['1', target('1', { sku: 'OLD-SKU' })]]), followed: new Map([['1', '1']]), home: new Map([['9', 'product-here']]) };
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
    expect(plan([product('9', [variant('1')])], {}, PRICES, false)).toEqual({ planned: [], stock: [], links: [], errors: [] });
  });

  it('lists a new option of a known product in "prices" and adds it in "everything"', () => {
    const here = { bySource: new Map([['1', target('1')]]), followed: new Map([['1', '1']]), home: new Map([['9', 'product-here']]) };
    const listed = plan([product('9', [variant('1'), variant('2')])], here, PRICES);
    expect(listed.planned.map((p) => p.kind)).toEqual(['update']);
    expect(listed.links).toContainEqual({ sourceProductId: '9', sourceVariantId: '2', variantId: null, newSku: null });
    expect(plan([product('9', [variant('1'), variant('2')])], here, ALL).planned.map((p) => p.kind)).toEqual(['update', 'create']);
  });

  it('leaves alone what the owner archived', () => {
    const here = { bySource: new Map([['1', target('1', { archived: true })]]), followed: new Map([['1', '1']]), home: new Map([['9', 'product-here']]) };
    for (const choice of [PRICES, ALL]) expect(plan([product('9', [variant('1'), variant('2')])], here, choice)).toMatchObject({ planned: [], stock: [], errors: [] });
  });

  it('does not guess when a SKU moved to another variant of the store', () => {
    // Variant 1 was renamed in the store; its old SKU now belongs to variant 2 of another product.
    const mine = target('1', { sku: 'SKU-2' });
    const here = { bySource: new Map([['1', mine]]), bySku: new Map([['SKU-2', mine]]), followed: new Map([['1', '1']]), home: new Map([['9', 'product-here']]) };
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
});

describe('what the sync asks and believes', () => {
  const since = new Date('2026-12-26T10:00:00.123Z');
  it('asks for changes only when it has read everything before; an import by hand sends the same request as before', () => {
    expect(JSON.parse(shopifyRequestBody(null)).variables).toEqual({ first: 10, after: null, variants: 30 });
    expect(shopifySyncQuery(null)).toBe('status:active,draft,unlisted');
    expect(shopifySyncQuery(since)).toBe("status:active,draft,unlisted updated_at:>'2026-12-26T10:00:00Z'");
    expect(wooProductsUrl('https://s.example/', 2)).toBe('https://s.example/wp-json/wc/v3/products?per_page=25&page=2&orderby=id&order=asc&status=any');
    expect(wooProductsUrl('https://s.example', 1, since)).toContain('&modified_after=2026-12-26T10%3A00%3A00&dates_are_gmt=true');
    expect(wooExistsUrl('https://s.example', ['1', '2'])).toContain('include=1,2');
  });

  it('refuses a Shopify page that does not say for certain what it holds', () => {
    const page = (products: unknown) => JSON.stringify({ data: { products } });
    const good = { pageInfo: { hasNextPage: false }, nodes: [] };
    expect(parseShopifyPage(page(good), true)).toEqual({ products: [], next: null, throttled: false });
    for (const bad of [null, { nodes: [] }, { pageInfo: { hasNextPage: false } }, { ...good, nodes: [null] }, { ...good, pageInfo: { hasNextPage: true, endCursor: null } }]) {
      expect(() => parseShopifyPage(page(bad), true)).toThrow('bad_response');
      expect(parseShopifyPage(page(bad)).next).toBeNull();
    }
  });

  it('reads who is still there, one entry per id', () => {
    expect(parseShopifyExists(JSON.stringify({ data: { nodes: [{ id: 'gid://shopify/Product/7' }, null] } }), 2)).toEqual(new Set(['7']));
    expect(() => parseShopifyExists(JSON.stringify({ data: { nodes: [] } }), 2)).toThrow('bad_response');
    expect(parseShopifyExists(JSON.stringify({ errors: [{ extensions: { code: 'THROTTLED' } }] }), 2)).toBeNull();
  });
});

describe('fullRunDue', () => {
  const at = (iso: string) => new Date(iso);
  it('is once a night in the workspace time zone', () => {
    // 01:30 in India.
    expect(fullRunDue(at('2026-12-25T20:00:00Z'), at('2026-12-26T20:00:00Z'), 'Asia/Kolkata')).toBe(true);
    expect(fullRunDue(at('2026-12-26T20:00:00Z'), at('2026-12-26T21:00:00Z'), 'Asia/Kolkata')).toBe(false);
    expect(fullRunDue(at('2026-12-25T20:00:00Z'), at('2026-12-26T12:00:00Z'), 'Asia/Kolkata')).toBe(false);
    expect(fullRunDue(null, at('2026-12-26T12:00:00Z'), 'Asia/Kolkata')).toBe(true);
    // The nights were missed.
    expect(fullRunDue(at('2026-12-24T20:00:00Z'), at('2026-12-26T12:00:00Z'), 'Asia/Kolkata')).toBe(true);
  });
});
