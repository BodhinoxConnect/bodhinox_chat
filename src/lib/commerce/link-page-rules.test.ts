import { describe, expect, it } from 'vitest';
import { LINK_PAGE_LIMITS, parseLinkPage, parseSignup, readStoredLinks } from './link-page-rules';
import { StoreError } from './store-settings';

// v2.4-e1: the link cap per caller, the sign-up block settings and one public sign-up, all pure.
const links = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `Link ${i}`, url: `https://example.com/${i}` }));
const page = (extra: Record<string, unknown> = {}) => ({ enabled: true, bio: null, links: links(2), featured_product_ids: [], ...extra });
const PLUS = { maxLinks: LINK_PAGE_LIMITS.linksPlus, signup: true };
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

  it('ignores a signup object unless asked to read it, and leaves it absent when not sent', () => {
    const signup = { enabled: true, title: 'Join', ask_phone: true };
    expect(parseLinkPage(page({ signup })).signup).toBeUndefined();
    expect(parseLinkPage(page({ signup: 'garbage' })).signup).toBeUndefined();
    expect(parseLinkPage(page(), PLUS).signup).toBeUndefined();
    expect(parseLinkPage(page({ signup }), PLUS).signup).toEqual({ enabled: true, title: 'Join', askPhone: true });
    expect(parseLinkPage(page({ signup: { ...signup, title: '  ' } }), PLUS).signup?.title).toBe(null);
    expect(parseLinkPage(page({ signup: { ...signup, title: null } }), PLUS).signup?.title).toBe(null);
  });

  it('refuses a malformed signup object', () => {
    const base = { enabled: true, title: null, ask_phone: false };
    expect(refusal(() => parseLinkPage(page({ signup: [] }), PLUS))).toEqual({ code: 'invalid', field: 'signup' });
    expect(refusal(() => parseLinkPage(page({ signup: { ...base, enabled: 'yes' } }), PLUS))).toEqual({ code: 'invalid', field: 'signup.enabled' });
    expect(refusal(() => parseLinkPage(page({ signup: { ...base, ask_phone: 1 } }), PLUS))).toEqual({ code: 'invalid', field: 'signup.ask_phone' });
    expect(refusal(() => parseLinkPage(page({ signup: { ...base, title: 'x'.repeat(81) } }), PLUS))).toEqual({ code: 'invalid', field: 'signup.title' });
    expect(refusal(() => parseLinkPage(page({ signup: { ...base, title: 'a\u0007b' } }), PLUS))).toEqual({ code: 'invalid', field: 'signup.title' });
    expect(refusal(() => parseLinkPage(page({ signup: { ...base, title: 5 } }), PLUS))).toEqual({ code: 'invalid', field: 'signup.title' });
    expect(parseLinkPage(page({ signup: { ...base, title: 'x'.repeat(80) } }), PLUS).signup?.title).toHaveLength(80);
  });
});

describe('parseSignup (v2.4-e1)', () => {
  const ok = { email: '  Asha@Example.COM ', consent: true };

  it('requires an email, trims and lowercases it', () => {
    expect(parseSignup(ok, { askPhone: false })).toEqual({ email: 'asha@example.com', name: null, phone: null });
    for (const email of [undefined, 5, '', 'no-at-sign', 'a@', '@b', 'a b@c.d', `${'x'.repeat(65)}@b.co`, `a@${'b'.repeat(255)}`])
      expect(refusal(() => parseSignup({ ...ok, email }, { askPhone: false }))).toEqual({ code: 'invalid', field: 'email' });
  });

  it('needs consent to be exactly true', () => {
    for (const consent of [undefined, 'true', 1, false, null])
      expect(refusal(() => parseSignup({ ...ok, consent }, { askPhone: false }))).toEqual({ code: 'consent_required', field: undefined });
  });

  it('reads the name, refusing control characters and oversize values', () => {
    expect(parseSignup({ ...ok, name: '  Asha  ' }, { askPhone: false }).name).toBe('Asha');
    expect(parseSignup({ ...ok, name: '   ' }, { askPhone: false }).name).toBe(null);
    expect(refusal(() => parseSignup({ ...ok, name: 'a\u0000b' }, { askPhone: false }))).toEqual({ code: 'invalid', field: 'name' });
    expect(refusal(() => parseSignup({ ...ok, name: 'x'.repeat(101) }, { askPhone: false }))).toEqual({ code: 'invalid', field: 'name' });
    expect(refusal(() => parseSignup({ ...ok, name: 7 }, { askPhone: false }))).toEqual({ code: 'invalid', field: 'name' });
  });

  it('drops a phone unless asked for one, and refuses a bad one when asked', () => {
    expect(parseSignup({ ...ok, phone: 'not a phone' }, { askPhone: false }).phone).toBe(null);
    expect(parseSignup({ ...ok, phone: '+91 98765 43210' }, { askPhone: true }).phone).toBe('919876543210');
    for (const phone of ['12', 'abc', 42, '9'.repeat(40)])
      expect(refusal(() => parseSignup({ ...ok, phone }, { askPhone: true }))).toEqual({ code: 'invalid', field: 'phone' });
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
