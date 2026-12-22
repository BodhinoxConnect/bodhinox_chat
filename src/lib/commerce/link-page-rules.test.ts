import { describe, expect, it } from 'vitest';
import { LINK_PAGE_LIMITS, parseLinkPage, readStoredLinks } from './link-page-rules';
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

  it('refuses 100 long non-Latin links as 400 links instead of tripping the database check', () => {
    // 60 Korean characters are 180 bytes; a path of them percent-encodes to nine bytes a character.
    const long = Array.from({ length: 100 }, (_, i) => ({ label: '한'.repeat(LINK_PAGE_LIMITS.label), url: `https://example.com/${i}/${'한'.repeat(150)}` }));
    expect(refusal(() => parseLinkPage(page({ links: long }), PLUS))).toEqual({ code: 'invalid', field: 'links' });
    // The same labels with short addresses fit.
    const short = long.map((l, i) => ({ ...l, url: `https://example.com/${i}` }));
    expect(parseLinkPage(page({ links: short }), PLUS).links).toHaveLength(100);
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
