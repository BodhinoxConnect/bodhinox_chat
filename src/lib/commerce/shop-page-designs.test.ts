import { describe, expect, it } from 'vitest';
import { readSectionCode, sectionCode } from './shop-section-code';
import {
  allSections, contentMediaIds, contentOf, designFor, newSection, parseShopContent, partsInOrder, pickProducts, PRODUCT_PARTS, readShopContent, SHOP_CONTENT_LIMITS, showsAt,
  type ShopSection,
} from './shop-sections';
import { EMPTY_THEME, ShopThemeError } from './shop-templates';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333';
const fieldOf = (run: () => unknown) => { try { run(); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };
const text = (patch: Record<string, unknown> = {}) => ({ id: 'txt001', type: 'text', settings: {}, items: [], ...patch });
const design = (patch: Record<string, unknown> = {}) => ({ id: 'des001', name: 'Sarees', page: 'product', categories: [A], sections: [], ...patch });

describe('the product page put together by the owner', () => {
  it('is not stored while it is the usual one', () => {
    for (const productPage of [undefined, null, {}, { order: [], off: [], side: 'left' }, { order: [...PRODUCT_PARTS] }]) expect(parseShopContent({ productPage })).not.toHaveProperty('productPage');
  });
  it('keeps an order, and puts a part it does not name after the one it usually follows', () => {
    const order = [...PRODUCT_PARTS].filter((part) => part !== 'price').reverse();
    const parts = partsInOrder(parseShopContent({ productPage: { order } }).productPage);
    expect(parts).toHaveLength(PRODUCT_PARTS.length);
    expect(parts[parts.indexOf('title') + 1]).toBe('price');
  });
  it('refuses an unknown or double part, and leaving out what a buyer needs', () => {
    expect(fieldOf(() => parseShopContent({ productPage: { order: ['script'] } }))).toBe('productPage.order');
    expect(fieldOf(() => parseShopContent({ productPage: { off: ['notes', 'notes'] } }))).toBe('productPage.off');
    for (const part of ['title', 'options', 'buy', 'disclosure']) expect(fieldOf(() => parseShopContent({ productPage: { off: [part] } }))).toBe('productPage.off');
  });
});

describe('page designs', () => {
  it('are checked like every other page, and named in what is refused', () => {
    expect(fieldOf(() => parseShopContent({ designs: [design({ name: ' ' })] }))).toBe('designs.0.name');
    expect(fieldOf(() => parseShopContent({ designs: [design({ page: 'cart' })] }))).toBe('designs.0.page');
    expect(fieldOf(() => parseShopContent({ designs: [design({ categories: ['all'] })] }))).toBe('designs.0.categories');
    expect(fieldOf(() => parseShopContent({ designs: [design({ sections: [text({ type: 'iframe' })] })] }))).toBe('designs.0.sections.0.type');
    expect(fieldOf(() => parseShopContent({ designs: [design(), design()] }))).toBe('designs.1.id');
    expect(fieldOf(() => parseShopContent({ designs: Array.from({ length: SHOP_CONTENT_LIMITS.designs + 1 }, (_, i) => design({ id: `des0${i}x` })) }))).toBe('designs');
  });
  it('leave out the good ones never, when a stored one is broken', () => {
    expect(readShopContent({ designs: [design({ page: 'x' }), design({ id: 'des002' })] }).designs?.map((d) => d.id)).toEqual(['des002']);
  });
  it('count in the sections and pictures of the shop', () => {
    const content = parseShopContent({ designs: [design({ sections: [{ id: 'img001', type: 'image_text', settings: { image: `media:${C}` }, items: [] }] })] });
    expect(allSections(content).map((s) => s.id)).toContain('img001');
    expect(contentMediaIds(EMPTY_THEME, content)).toContain(C);
    // A design that is for nothing is on no page, so its pictures are not public.
    expect(contentMediaIds(EMPTY_THEME, { ...content, designs: [{ ...content.designs![0], categories: [] }] })).not.toContain(C);
    expect(contentOf({ ...content, template: 'wellness', theme: EMPTY_THEME } as never).designs).toEqual(content.designs);
  });
  it('are found by the product first, then its category, then the one over it', () => {
    const { designs } = parseShopContent({ designs: [design(), design({ id: 'des002', categories: [], products: [B] }), design({ id: 'lst001', page: 'catalogue', collections: [C] })] });
    expect(designFor(designs, 'product', { product: B, category: A })?.id).toBe('des002');
    expect(designFor(designs, 'product', { product: C, category: A })?.id).toBe('des001');
    expect(designFor(designs, 'product', { product: C, category: C, parent: A })?.id).toBe('des001');
    expect(designFor(designs, 'product', { product: C, category: C })).toBeUndefined();
    expect(designFor(designs, 'catalogue', { collection: C })?.id).toBe('lst001');
    expect(designFor(undefined, 'product', { product: A })).toBeUndefined();
  });
});

describe('where and when a section shows', () => {
  it('keeps "above" only on a page with a main part', () => {
    const content = parseShopContent({ sections: [text({ above: true })], pageSections: { cart: [text({ id: 'txt002', above: true })] }, designs: [design({ sections: [text({ id: 'txt003', above: true })] })] });
    expect(content.sections[0]).not.toHaveProperty('above');
    expect([content.pageSections!.cart![0].above, content.designs![0].sections[0].above]).toEqual([true, true]);
  });
  it('shows a section between its two moments only', () => {
    const section = parseShopContent({ sections: [text({ style: { from: '2026-10-01T00:00:00Z', until: '2026-10-21T00:00:00Z' } })] }).sections[0];
    const at = (iso: string) => showsAt(section, Date.parse(iso));
    expect([at('2026-09-30T23:59:59Z'), at('2026-10-01T00:00:00Z'), at('2026-10-20T23:59:59Z'), at('2026-10-21T00:00:00Z')]).toEqual([false, true, true, false]);
    expect(showsAt(newSection('text', 'txt009'), 0)).toBe(true);
  });
  it('does not share its dates or its place in a code', () => {
    const shared = readSectionCode(sectionCode('Diwali', parseShopContent({ pageSections: { cart: [text({ above: true, style: { from: '2026-10-01T00:00:00Z', scheme: 'dark' } })] } }).pageSections!.cart![0]));
    expect(JSON.stringify(shared)).not.toMatch(/2026|above/);
  });
});

describe('the newest products first', () => {
  const products = [A, B, C].map((id) => ({ id, name: id, categoryId: null, variants: [{ priceMinor: 1 }] })) as never[];
  it('follow the order they were added in, the ones without one last', () => {
    expect((pickProducts(products, { sort: 'newest', limit: 5 }, () => null, [C, A]) as { id: string }[]).map((p) => p.id)).toEqual([C, A, B]);
  });
  it('is an order a section can be saved with', () => {
    const content = parseShopContent({ sections: [{ id: 'grd001', type: 'product_grid', settings: { sort: 'newest' }, items: [] }] });
    expect((content.sections[0] as ShopSection).settings.sort).toBe('newest');
  });
});
