import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readSectionCode, sectionCode } from './shop-section-code';
import {
  BLOCK_DESIGN_GROUPS, BLOCK_KINDS, BLOCK_SPLITS, contentMediaIds, drawnContent, emptyContent, fieldsOf, newSection, parseLink, parseSection, parseShopContent,
  SECTION_DESIGN_FIELDS, SECTION_SPECS, SECTION_STYLE_OPTIONS, SHOP_SECTION_TYPES, shopHref, shownLinks, type ShopField,
} from './shop-sections';
import { EMPTY_THEME, safeHttpsUrl, SHOP_STYLE_OPTIONS, ShopThemeError } from './shop-templates';

const ID = '11111111-1111-4111-8111-111111111111';
const blocks = (item: Record<string, unknown>) => ({ id: 'blk001', type: 'blocks', settings: {}, items: [item] });
const styled = (style: Record<string, unknown>) => ({ id: 'txt001', type: 'text', settings: {}, items: [], style });
const fieldOf = (run: () => unknown) => { try { run(); } catch (error) { if (error instanceof ShopThemeError) return error.field; throw error; } return null; };

describe('a section saved before the design options', () => {
  it('is stored without any of them', () => {
    for (const type of SHOP_SECTION_TYPES) {
      const section = newSection(type, 'abcd1');
      const added = SECTION_SPECS[type].fields.filter((f) => f.extra).map((f) => f.key);
      expect(Object.keys(section.settings).filter((key) => added.includes(key))).toEqual([]);
      expect(section).not.toHaveProperty('style');
      expect(section).not.toHaveProperty('name');
    }
  });
  it('keeps only what differs from the default', () => {
    expect(parseSection(styled({ top: 0, overlay: 40, back: 'scheme', corners: 'theme', backColor: null }), 's')).not.toHaveProperty('style');
    expect(parseSection(styled({ top: 24, back: 'color', backColor: '#AABBCC' }), 's').style).toEqual({ top: 24, back: 'color', backColor: '#aabbcc' });
    expect(parseSection(blocks({ kind: 'heading', text: 'Hi', px: 0, weight: 'auto', above: 0, width: 100 }), 's').items).toEqual([{ kind: 'heading', text: 'Hi' }]);
  });
});

describe('design values', () => {
  it.each([
    ['backColor', 'red'], ['backColor', '#fff'], ['backColor', '#ffffff;background:url(x)'], ['angle', 361], ['top', -1], ['top', 1.5], ['top', '10'], ['border', 13],
    ['anchor', 'Has Space'], ['anchor', '"><script>'], ['backImage', 'http://x.example/a.png'], ['backImage', 'javascript:alert(1)'], ['corners', 'url(x)'], ['textColor', {}],
  ])('a section refuses %s = %s', (key, value) => expect(fieldOf(() => parseSection(styled({ [key]: value }), 's'))).toContain(key));
  it.each([['textColor', 'red'], ['fill', 'expression(1)'], ['px', 161], ['pad', 81], ['above', -1], ['corners', 'x'], ['hover', 'spin']])('a block refuses %s = %s', (key, value) =>
    expect(fieldOf(() => parseSection(blocks({ kind: 'heading', [key]: value }), 's'))).toContain(key));
});

describe('product lists', () => {
  const page = (lists: number) => ({ sections: Array.from({ length: lists }, (_, i) => ({ ...blocks({ kind: 'products' }), id: `blk${100 + i}` })) });
  it('a page has twelve at most', () => {
    expect(parseShopContent(page(12)).sections).toHaveLength(12);
    expect(fieldOf(() => parseShopContent(page(13)))).toBe('sections.12.items');
  });
});

describe('names, links and pictures', () => {
  it('links to a named section, on the home page or a page of the shop', () => {
    expect(shopHref(parseLink('/#offers', 'l'), '/s/shop')).toEqual({ href: '/s/shop#s-offers', external: false });
    expect(shopHref(parseLink('/pages/sale#top', 'l'), '/s/shop')).toEqual({ href: '/s/shop/pages/sale#s-top', external: false });
    for (const link of ['/all#x', '/#A b', '/#x/../y', '//evil.example']) expect(fieldOf(() => parseLink(link, 'l'))).toBe('l');
  });
  it('hides links to a hidden page, also under a menu link and with a section in them', () => {
    const links = [{ label: 'a', link: '/pages/sale#top' }, { label: 'b', link: '/all', under: [{ label: 'c', link: '/pages/sale' }, { label: 'd', link: '/cart' }] }];
    expect(shownLinks(links, [{ slug: 'sale', hidden: true }])).toEqual([{ label: 'b', link: '/all', under: [{ label: 'd', link: '/cart' }] }]);
  });
  it('keeps links under a menu link, but not under those', () => {
    const menu = parseShopContent({ menu: [{ label: 'Shop', link: '/all', under: [{ label: 'New', link: '/cart', under: [{ label: 'x', link: '/' }] }] }] }).menu;
    expect(menu).toEqual([{ label: 'Shop', link: '/all', under: [{ label: 'New', link: '/cart' }] }]);
    expect(fieldOf(() => parseShopContent({ menu: [{ label: 'a', link: '/', under: Array.from({ length: 9 }, () => ({ label: 'x', link: '/' })) }] }))).toBe('menu.0.under');
  });
  it('makes a background picture public only while it is shown', () => {
    const ids = (back: string, hidden = false) => contentMediaIds(EMPTY_THEME, { ...emptyContent(), sections: [{ ...parseSection(styled({ back, backImage: `media:${ID}` }), 's'), hidden }] });
    expect(ids('picture')).toEqual([ID]);
    expect(ids('color')).toEqual([]);
    expect(ids('picture', true)).toEqual([]);
  });
  it('refuses an address that only fits before its letters are written out', () => {
    expect(safeHttpsUrl(`https://a.example/${'क'.repeat(60)}`)).toBeNull();
    expect(safeHttpsUrl(`https://a.example/${'क'.repeat(40)}`)).toContain('%E0');
  });
});

describe('a section code', () => {
  const full = {
    ...blocks({ kind: 'products', collection: ID, category: ID }), name: 'My own name', style: { back: 'picture', backImage: `media:${ID}`, anchor: 'offers', top: 24 },
  };
  it('leaves the look\'s picture, the names and the collection behind', () => {
    const read = readSectionCode(sectionCode('Share', parseSection(full, 's')))!.section;
    expect(JSON.stringify(read)).not.toMatch(/1111|My own name|offers/);
    expect(read.style).toEqual({ back: 'color', backColor: '#1f2937', top: 24 });
  });
  it('also when the code was changed by hand', () => {
    const code = `[bodhinox-section:1:${Buffer.from(JSON.stringify({ name: 'n', section: full })).toString('base64')}]`;
    expect(JSON.stringify(readSectionCode(code)!.section)).not.toMatch(/1111|My own name|offers/);
  });
});

describe('the words of the design options', () => {
  type Words = { [key: string]: Words | string };
  const at = (words: Words, path: string) => path.split('.').reduce<Words | string | undefined>((w, key) => (typeof w === 'object' ? w[key] : undefined), words);
  it.each(['en', 'es', 'pt', 'ko'])('are all there in %s', (locale) => {
    const words = (JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')) as { Commerce: { storeEditor: Words } }).Commerce.storeEditor;
    const missing: string[] = [];
    const need = (path: string) => { if (typeof at(words, path) !== 'string') missing.push(path); };
    const field = (f: ShopField) => {
      if (f.key === 'kind' || f.key === 'col') return;
      need(`fields.${f.key}`);
      if (f.kind === 'choice') for (const option of f.options) need(`choices.${f.key}.${option}`);
    };
    for (const type of SHOP_SECTION_TYPES) { SECTION_SPECS[type].fields.forEach(field); if (type !== 'blocks') SECTION_SPECS[type].items?.fields.forEach(field); }
    for (const kind of BLOCK_KINDS) { need(`choices.kind.${kind}`); fieldsOf(SECTION_SPECS.blocks.items, { kind }).forEach(field); }
    for (const split of Object.keys(BLOCK_SPLITS)) need(`choices.split.${split}`);
    for (const [key, options] of Object.entries(SECTION_STYLE_OPTIONS)) { need(`sectionStyle.${key}.label`); for (const option of options) need(`sectionStyle.${key}.${option}`); }
    for (const f of SECTION_DESIGN_FIELDS) need(`fields.${f.key}`);
    for (const [key, options] of Object.entries(SHOP_STYLE_OPTIONS)) { need(`look.${key}.label`); for (const option of options) need(`look.${key}.${option}`); }
    expect(missing).toEqual([]);
  });
  it('every design key belongs to a kind of block', () => {
    const keys = new Set(BLOCK_KINDS.flatMap((kind) => fieldsOf(SECTION_SPECS.blocks.items, { kind }).map((f) => f.key)));
    for (const key of Object.values(BLOCK_DESIGN_GROUPS).flat()) expect(keys).toContain(key);
  });
});

describe('colors that follow the palette', () => {
  const palette = { primary: '#112233', accent: '#ffcc00', background: '#ffffff', surface: '#f4f4f4', text: '#111111' };
  const section = { ...blocks({ kind: 'heading', text: '@primary', textColor: '@accent', fill: '#00000080' }), style: { back: 'color', backColor: '@primary80' } };

  it('are drawn on every page with the palette of now, and words stay words', () => {
    const content = parseShopContent({
      sections: [section], pageSections: { cart: [section] }, customPages: [{ id: 'page01', slug: 'sale', title: 'Sale', sections: [section] }],
      designs: [{ id: 'des001', name: 'One', page: 'product', categories: [ID], sections: [section] }],
    });
    expect(content.sections[0].items[0].textColor).toBe('@accent');
    const drawn = drawnContent(content, palette);
    for (const [s] of [drawn.sections, drawn.pageSections!.cart!, drawn.customPages![0].sections, drawn.designs![0].sections]) {
      expect(s.items[0]).toMatchObject({ text: '@primary', textColor: '#ffcc00', fill: '#00000080' });
      expect(s.style).toEqual({ back: 'color', backColor: '#11223380' });
    }
  });
  it('change nothing where there are none', () => {
    const content = parseShopContent({ sections: [styled({ back: 'color', backColor: '#123456' })], customPages: [{ id: 'page01', slug: 'sale', title: 'Sale', sections: [] }] });
    expect(JSON.stringify(drawnContent(content, palette))).toBe(JSON.stringify(content));
  });
  it('go with a section to another shop', () =>
    expect(readSectionCode(sectionCode('One', parseSection(section, 's')))?.section.style).toEqual({ back: 'color', backColor: '@primary80' }));
  it('are not for the circles of product colors', () => {
    const circles = (color: string) => ({ modules: { color_circles: { on: true, settings: {}, items: [{ name: 'Maroon', color }] } } });
    expect(parseShopContent(circles('#800000')).modules?.color_circles?.items[0].color).toBe('#800000');
    for (const color of ['@primary', '#80000080']) expect(fieldOf(() => parseShopContent(circles(color)))).toBe('modules.color_circles.items.0.color');
  });
});
