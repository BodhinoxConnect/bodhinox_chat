import { describe, expect, it } from 'vitest';
import { contentMediaIds, newSection, parseLink, parseShopContent, parseShopDocument, readShopContent, readShopDocument, SHOP_CONTENT_LIMITS } from './shop-sections';
import { ShopThemeError } from './shop-templates';

const M1 = 'media:11111111-1111-4111-8111-111111111111';
const M2 = 'media:22222222-2222-4222-8222-222222222222';
const fieldOf = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof ShopThemeError ? error.field : 'other'; }
  return null;
};
const blocks = (items: unknown[], settings: Record<string, unknown> = {}) => ({ sections: [{ id: 'blk001', type: 'blocks', settings, items }] });
const page = (over: Record<string, unknown> = {}) => ({ id: 'page01', slug: 'diwali-sale', title: 'Diwali sale', sections: [], ...over });

describe('the blank section', () => {
  it('keeps only the fields of a block\'s own kind, and drops markup keys', () => {
    const [s] = parseShopContent(blocks([
      { kind: 'heading', text: 'Hello', video: 'https://youtu.be/dQw4w9WgXcQ', html: '<script>' },
      { kind: 'button', buttonLabel: 'Shop', buttonLink: '/all', image: M1 },
    ])).sections;
    expect(s.items[0]).toMatchObject({ kind: 'heading', text: 'Hello' });
    expect(s.items[1]).toMatchObject({ kind: 'button', buttonLabel: 'Shop', buttonLink: '/all' });
    expect(JSON.stringify(s)).not.toMatch(/script|youtu|media:/);
  });

  it('refuses an unknown kind, a bad link and too many blocks', () => {
    expect(fieldOf(() => parseShopContent(blocks([{ kind: 'iframe' }])))).toBe('sections.0.items.0.kind');
    expect(fieldOf(() => parseShopContent(blocks([{ kind: 'button', buttonLink: 'javascript:1' }])))).toBe('sections.0.items.0.buttonLink');
    expect(fieldOf(() => parseShopContent(blocks(Array.from({ length: 31 }, () => ({ kind: 'line' })))))).toBe('sections.0.items');
  });

  it('starts with something to change', () => {
    expect(newSection('blocks', 'blk001').items.map((i) => i.kind)).toEqual(['heading', 'text', 'button']);
  });
});

describe('pages the shop builds itself', () => {
  it('keeps a page with its sections and search settings', () => {
    const content = parseShopContent({ customPages: [page({ sections: [{ id: 'txt001', type: 'text' }], seo: { title: 'Diwali', description: null, image: M1 } })] });
    expect(content.customPages).toHaveLength(1);
    expect(content.customPages![0]).toMatchObject({ slug: 'diwali-sale', title: 'Diwali sale', seo: { title: 'Diwali', image: M1 } });
  });

  it('refuses the address of a fixed page, a bad one and one used twice', () => {
    for (const slug of ['about', 'refund', '-a', 'A b', '../x']) expect(fieldOf(() => parseShopContent({ customPages: [page({ slug })] }))).toMatch(/^customPages/);
    expect(fieldOf(() => parseShopContent({ customPages: [page(), page({ id: 'page02' })] }))).toMatch(/^customPages/);
    const many = Array.from({ length: SHOP_CONTENT_LIMITS.customPages + 1 }, (_, i) => page({ id: `page${i}xx`, slug: `page-${i}` }));
    expect(fieldOf(() => parseShopContent({ customPages: many }))).toBe('customPages');
  });

  it('can be linked to, and shows the pictures of shown pages only', () => {
    expect(parseLink('/pages/diwali-sale', 'l')).toBe('/pages/diwali-sale');
    const picture = (id: string, image: string) => [{ id, type: 'image_text', settings: { image } }];
    const ids = contentMediaIds({ logo: null, banner: null } as never, parseShopContent({
      sections: [], customPages: [page({ sections: picture('img001', M1) }), page({ id: 'page02', slug: 'secret', hidden: true, sections: picture('img002', M2) })],
    }));
    expect(ids).toEqual([M1.slice(6)]);
  });

  it('drops only the broken page when a stored draft is read', () => {
    const stored = readShopContent({ sections: [], customPages: [page(), page({ id: 'page02', slug: 'about' })] });
    expect(stored.customPages?.map((p) => p.slug)).toEqual(['diwali-sale']);
  });
});

describe('saved sections', () => {
  it('are kept to their limit', () => {
    const saved = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `save${i}xx`, name: `Saved ${i}`, section: { id: `sec${i}xxx`, type: 'text' } }));
    expect(parseShopContent({ saved: saved(2) }).saved).toHaveLength(2);
    expect(fieldOf(() => parseShopContent({ saved: saved(SHOP_CONTENT_LIMITS.saved + 1) }))).toBe('saved');
  });
});

it('takes out half an emoji, which the database refuses', () => {
  const [section] = parseShopContent({ sections: [{ id: 'txt001', type: 'text', settings: { heading: 'Gift \ud83c', text: 'Whole \u{1f381} and half \udf81' } }] }).sections;
  expect(section.settings).toMatchObject({ heading: 'Gift', text: 'Whole \u{1f381} and half' });
});

it('still opens a draft from before the size limit, and refuses to save it', () => {
  const long = '\u0915'.repeat(4000);
  const draft = { template: 'beauty', theme: {}, sections: [], policies: { shipping: long, refund: long, privacy: long, terms: long },
    pages: { about: { body: '\u0915'.repeat(5000) }, contact: { body: '\u0915'.repeat(2000) }, faq: { items: Array.from({ length: 18 }, () => ({ question: 'Q', answer: '\u0915'.repeat(1000) })) } } };
  expect(() => parseShopDocument(draft)).toThrow(ShopThemeError);
  expect(readShopDocument(draft, { template: 'food', theme: {}, document: {} }).template).toBe('beauty');
});
