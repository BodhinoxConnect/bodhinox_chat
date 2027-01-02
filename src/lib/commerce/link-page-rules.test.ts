import { describe, expect, it } from 'vitest';
import { galleryKind } from './link-page-limits';
import { LINK_PAGE_LIMITS, parseLinkPage, readStoredGallery, readStoredLinks } from './link-page-rules';
import { StoreError } from './store-settings';

// v2.4-e1: the link cap per caller and the byte cap under the table's check, all pure.
const links = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Link ${i}`, url: `https://example.com/${i}` }));
const page = (extra: Record<string, unknown> = {}) => ({ enabled: true, bio: null, links: links(2), featured_product_ids: [], ...extra });
const PLUS = { maxLinks: LINK_PAGE_LIMITS.linksPlus };
const refusal = (fn: () => unknown) => {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(StoreError);
    const e = error as StoreError;
    return { code: e.code, field: e.detail?.field };
  }
  throw new Error('expected a refusal');
};

describe('parseLinkPage (v2.4-e1)', () => {
  it('caps the links at the given maximum, 12 by default', () => {
    expect(parseLinkPage(page({ links: links(12) })).links).toHaveLength(12);
    expect(refusal(() => parseLinkPage(page({ links: links(13) })))).toEqual({ code: 'invalid', field: 'links' });
    expect(parseLinkPage(page({ links: links(100) }), PLUS).links).toHaveLength(100);
    expect(refusal(() => parseLinkPage(page({ links: links(101) }), PLUS))).toEqual({ code: 'invalid', field: 'links' });
  });

  it('ignores a signup field (no sign-up form in e1)', () => {
    expect(parseLinkPage(page({ signup: { enabled: true } }), PLUS)).not.toHaveProperty('signup');
  });

  it('reads the address only with the handle option (fix-h)', () => {
    const HANDLE = { ...PLUS, handle: true };
    expect(parseLinkPage(page({ handle: 'veda' }))).not.toHaveProperty('handle');
    expect(parseLinkPage(page({ handle: 'NOT valid' }), PLUS)).not.toHaveProperty('handle');
    expect(parseLinkPage(page({ handle: ' Veda-Tea ' }), HANDLE).handle).toBe('veda-tea');
    for (const empty of [undefined, null, '']) expect(parseLinkPage(page({ handle: empty }), HANDLE)).not.toHaveProperty('handle');
    for (const bad of ['admin', 'ab', 'a--b', 'a b c', '../x', 7, {}]) {
      expect(refusal(() => parseLinkPage(page({ handle: bad }), HANDLE)), String(bad)).toEqual({ code: 'invalid_handle', field: 'handle' });
    }
  });

  it('takes only the search and sharing fields the body names (backlog 307)', () => {
    const MEDIA = 'media:0b6f8a3e-1d2c-4b5a-9e8f-7a6b5c4d3e2f';
    // An older open tab sends none of them: nothing is touched.
    expect(parseLinkPage(page())).not.toHaveProperty('listing');
    expect(parseLinkPage(page({ seo_title: undefined }))).not.toHaveProperty('listing');
    expect(parseLinkPage(page({ seo_title: '  Tea   and spices ' })).listing).toEqual({ seo_title: 'Tea and spices' });
    expect(parseLinkPage(page({ image: MEDIA, seo_title: '', seo_description: null })).listing).toEqual({ image: MEDIA, seo_title: null, seo_description: null });
    expect(parseLinkPage(page({ image: '' })).listing).toEqual({ image: null });
    expect(parseLinkPage(page({ image: 'https://cdn.example.com/a.png', seo_title: 'x'.repeat(70), seo_description: 'y'.repeat(160) })).listing?.image).toBe('https://cdn.example.com/a.png');
    for (const [field, bad] of [
      ['seo_title', 'x'.repeat(71)], ['seo_title', 'a\u0007b'], ['seo_title', 7], ['seo_description', 'y'.repeat(161)], ['seo_description', 'a\u0000b'], ['seo_description', {}],
      ['image', 'http://cdn.example.com/a.png'], ['image', 'https://user:pass@example.com/a.png'], ['image', 'javascript:alert(1)'], ['image', 'media:nope'], ['image', 7],
    ] as const) expect(refusal(() => parseLinkPage(page({ [field]: bad }))), `${field} ${String(bad).slice(0, 20)}`).toEqual({ code: 'invalid', field });
  });

  it('refuses 100 long non-Latin links as 400 links instead of tripping the database check', () => {
    // 60 Korean characters are 180 bytes; a path of them percent-encodes to nine bytes a character.
    const long = Array.from({ length: 100 }, (_, i) => ({ label: '한'.repeat(LINK_PAGE_LIMITS.label), url: `https://example.com/${i}/${'한'.repeat(150)}` }));
    expect(refusal(() => parseLinkPage(page({ links: long }), PLUS))).toEqual({ code: 'invalid', field: 'links' });
    // The same labels with short addresses fit.
    const short = long.map((l, i) => ({ ...l, url: `https://example.com/${i}` }));
    expect(parseLinkPage(page({ links: short }), PLUS).links).toHaveLength(100);
  });
});

describe('the gallery (backlog 302)', () => {
  const GALLERY = { ...PLUS, gallery: true };
  const id = (n: number) => `0b6f8a3e-1d2c-4b5a-9e8f-${String(n).padStart(12, '0')}`;
  const parse = (gallery: unknown) => parseLinkPage(page({ gallery }), GALLERY).gallery;

  it('is read only with its option and only when the body names it', () => {
    expect(parseLinkPage(page({ gallery: 'nonsense' }), PLUS)).not.toHaveProperty('gallery');
    expect(parseLinkPage(page(), GALLERY)).not.toHaveProperty('gallery');
    expect(parse([])).toEqual([]);
  });

  it('keeps the order, tidies captions and takes nothing else from an item', () => {
    expect(parse([{ id: id(2).toUpperCase(), alt: '  Red   tea ', url: 'https://evil.test', kind: 'video' }, { id: id(1), alt: '' }, { id: id(3) }]))
      .toEqual([{ id: id(2), alt: 'Red tea' }, { id: id(1), alt: null }, { id: id(3), alt: null }]);
    const full = Array.from({ length: 24 }, (_, i) => ({ id: id(i), alt: '"\\한'.repeat(40) }));
    expect(parse(full)).toHaveLength(24);
    // Under the table's 16 KiB, also with PostgreSQL's spaces.
    expect(Buffer.byteLength(JSON.stringify(parse(full))) + 24 * 4).toBeLessThan(16384);
  });

  it('refuses a bad list, id, repeated file or caption with its field', () => {
    for (const [bad, field] of [
      [null, 'gallery'], ['x', 'gallery'], [{}, 'gallery'], [Array.from({ length: 25 }, (_, i) => ({ id: id(i) })), 'gallery'],
      [[null], 'gallery.0.id'], [[id(1)], 'gallery.0.id'], [[{ id: `media:${id(1)}` }], 'gallery.0.id'], [[{ id: "' OR 1=1" }], 'gallery.0.id'],
      [[{ id: id(1) }, { id: id(1) }], 'gallery.1.id'], [[{ id: id(1), alt: 'x'.repeat(121) }], 'gallery.0.alt'], [[{ id: id(1), alt: 'a\u0000b' }], 'gallery.0.alt'],
      [[{ id: id(1), alt: 'a\ud83d' }], 'gallery.0.alt'], [[{ id: id(1), alt: 7 }], 'gallery.0.alt'],
    ] as const) expect(refusal(() => parse(bad)), JSON.stringify(bad).slice(0, 60)).toEqual({ code: 'invalid', field });
  });

  it('reads stored entries back and drops what does not pass', () => {
    expect(readStoredGallery([{ id: id(1), alt: 'Tea' }, null, { id: 'x' }, { id: id(2), alt: 5 }])).toEqual([{ id: id(1), alt: 'Tea' }, { id: id(2), alt: null }]);
    for (const bad of [null, {}, 'x']) expect(readStoredGallery(bad)).toEqual([]);
  });

  it('knows safe pictures and MP4 only', () => {
    expect(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4'].map(galleryKind)).toEqual(['image', 'image', 'image', 'image', 'video']);
    for (const bad of [null, '', 'image/svg+xml', 'text/html', 'video/webm', 'video/3gpp', 'video/quicktime', 'application/pdf', 'image/png; x', 'xvideo/mp4']) expect(galleryKind(bad), String(bad)).toBeNull();
  });
});

describe('the design of the link page (backlog 297)', () => {
  const ID = '0B6F8A3E-1D2C-4B5A-9E8F-7A6B5C4D3E2F';
  const parse = (design: unknown, on = true) => parseLinkPage({ enabled: true, links: [], featured_product_ids: [], design }, { maxLinks: 12, design: on }).design;
  it('takes one of the looks and the id of a file, and is ignored while the switch is off', () => {
    expect(parse({ buttons: 'hard', video: ID })).toEqual({ buttons: 'hard', video: ID.toLowerCase(), phones: false });
    expect(parse({ video: ID, phones: true })).toMatchObject({ phones: true });
    expect(parse({ phones: true }), 'no video').toEqual({ buttons: null, video: null, phones: false });
    for (const phones of ['true', 1, null]) expect(() => parse({ video: ID, phones }), String(phones)).toThrow(expect.objectContaining({ detail: { field: 'design.phones' } }));
    expect(parse({})).toEqual({ buttons: null, video: null, phones: false });
    expect(parse(undefined)).toBeUndefined();
    expect(parse({ buttons: 'x' }, false)).toBeUndefined();
  });
  it('refuses anything else with its field', () => {
    for (const buttons of ['outline', 'red;}', 7, {}, '']) expect(() => parse({ buttons }), String(buttons)).toThrow(expect.objectContaining({ code: 'invalid', detail: { field: 'design.buttons' } }));
    for (const video of [`media:${ID}`, 'https://a.example/a.mp4', 7, '']) expect(() => parse({ video }), String(video)).toThrow(expect.objectContaining({ detail: { field: 'design.video' } }));
  });
});

describe('readStoredLinks', () => {
  it('reads at most `max` entries, 12 by default', () => {
    expect(readStoredLinks(links(30))).toHaveLength(12);
    expect(readStoredLinks(links(30), 100)).toHaveLength(30);
    expect(readStoredLinks(links(120), 100)).toHaveLength(100);
    expect(readStoredLinks('nope', 100)).toEqual([]);
  });
});
