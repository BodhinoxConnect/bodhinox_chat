import { describe, expect, it } from 'vitest';
import {
  contentMediaIds, contentOf, DESIGNED_PAGES, emptyContent, moduleOf, newSection, parseShopContent, parseShopDocument, reachesEdge, SHOP_PAGE_SLUGS,
} from './shop-sections';
import { parseThemeSettings } from './shop-templates';

describe('sections on the store pages and the order status page', () => {
  it('can be kept over and under each of them', () => {
    const pages = [...SHOP_PAGE_SLUGS, 'track'] as const;
    for (const page of pages) expect(DESIGNED_PAGES).toContain(page);
    const pageSections = Object.fromEntries(pages.map((page, i) => [page, [{ ...newSection('text', `txt00${i}`), above: true }]]));
    const content = parseShopContent({ ...emptyContent(), pageSections });
    expect(Object.keys(content.pageSections!)).toEqual([...pages]);
    expect(content.pageSections!.about![0].above).toBe(true);
  });

  it('leave an old shop as it was', () => {
    const old = parseShopDocument({ template: 'food', theme: {}, ...emptyContent(), pageSections: { cart: [newSection('text', 'txt001')] } });
    expect(parseShopDocument(structuredClone(old))).toEqual(old);
    expect(contentOf(old)).not.toHaveProperty('modules');
    expect(Object.keys(old.pageSections!)).toEqual(['cart']);
    expect(moduleOf(old.modules, 'missing_page').on).toBe(false);
    expect(moduleOf(old.modules, 'lock_screen').on).toBe(false);
  });
});

describe('a narrow section', () => {
  it('is stored, and its picture does not run to the screen edge', () => {
    const [section] = parseShopContent({ ...emptyContent(), sections: [{ ...newSection('banner', 'ban001'), style: { width: 'narrow' } }] }).sections;
    expect(section.style).toEqual({ width: 'narrow' });
    expect(reachesEdge(section.style)).toBe(false);
    expect([reachesEdge(undefined), reachesEdge({}), reachesEdge({ width: 'full' })]).toEqual([true, true, true]);
  });
});

describe('the words for "page not found" and the locked shop', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const content = (on: boolean) => parseShopContent({ ...emptyContent(), modules: { lock_screen: { on, settings: { heading: 'Back soon', image: `media:${id}`, nothing: 'x' } } } });

  it('keep only the fields there are, and serve the picture only while switched on', () => {
    expect(content(true).modules!.lock_screen!.settings).toEqual({ heading: 'Back soon', text: null, image: `media:${id}`, buttonLabel: null, buttonLink: null });
    expect(contentMediaIds(parseThemeSettings({}), content(true))).toContain(id);
    expect(contentMediaIds(parseThemeSettings({}), content(false))).not.toContain(id);
  });

  it('refuse a button that leads anywhere else than a shop page or an https address', () => {
    expect(() => parseShopContent({ ...emptyContent(), modules: { missing_page: { on: true, settings: { buttonLink: 'javascript:alert(1)' } } } })).toThrow();
  });
});
