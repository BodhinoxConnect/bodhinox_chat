// v2.4-f: the personal link's signed ref and the anonymous draft token.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_LINK_TTL_S, REF_TTL_S } from './config';
import { draftToken, draftTokenHash, DRAFT_TOKEN, personalFormUrl, signFormFile, signFormRef, verifyFormFile, verifyFormRef } from './ref';

const FORM = '11111111-1111-4111-8111-111111111111';
const OTHER = '44444444-4444-4444-8444-444444444444';
const REF = { formId: FORM, contactId: '22222222-2222-4222-8222-222222222222', conversationId: '33333333-3333-4333-8333-333333333333' };
const NOW = new Date('2027-03-03T10:00:00Z');

beforeEach(() => vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32)));
afterEach(() => vi.unstubAllEnvs());

describe('signFormFile / verifyFormFile (backlog 189)', () => {
  const MEDIA = '55555555-5555-4555-8555-555555555555';
  it('names the file for exactly this form until it expires, and is never a personal link or the other way round', () => {
    const link = signFormFile(FORM, MEDIA, NOW);
    expect(verifyFormFile(link, FORM.toUpperCase(), NOW)).toEqual({ mediaId: MEDIA });
    expect(verifyFormFile(link, FORM, new Date(NOW.getTime() + FILE_LINK_TTL_S * 1000 - 1))).toEqual({ mediaId: MEDIA });
    expect(verifyFormFile(link, FORM, new Date(NOW.getTime() + FILE_LINK_TTL_S * 1000))).toBe('expired');
    const [payload, signature] = link.split('.');
    const forged = `${Buffer.from(JSON.stringify({ f: FORM, m: OTHER, e: 9e9 })).toString('base64url')}.${signature}`;
    for (const bad of [forged, `${payload}.${'A'.repeat(43)}`, payload, '', null, undefined, 'x'.repeat(400), signFormRef(REF, NOW)]) expect(verifyFormFile(bad, FORM, NOW)).toBeNull();
    expect(verifyFormFile(link, OTHER, NOW)).toBeNull();
    expect(verifyFormRef(link, FORM, NOW)).toBeNull();
  });
});

describe('signFormRef / verifyFormRef', () => {
  it('round-trips the contact and conversation for the same form', () => {
    expect(verifyFormRef(signFormRef(REF, NOW), FORM, NOW)).toEqual({ contactId: REF.contactId, conversationId: REF.conversationId });
    expect(verifyFormRef(signFormRef(REF, NOW), FORM.toUpperCase(), NOW)).not.toBeNull();
  });

  it('refuses a tampered payload or signature, another form and an expired ref', () => {
    const ref = signFormRef(REF, NOW);
    const [payload, sig] = ref.split('.');
    const forged = Buffer.from(JSON.stringify({ f: FORM, c: OTHER, v: REF.conversationId, e: 9e9 })).toString('base64url');
    expect(verifyFormRef(`${forged}.${sig}`, FORM, NOW)).toBeNull();
    expect(verifyFormRef(`${payload}.${sig.slice(0, -2)}AA`, FORM, NOW)).toBeNull();
    expect(verifyFormRef(ref, OTHER, NOW)).toBeNull();
    expect(verifyFormRef(ref, FORM, new Date(NOW.getTime() + REF_TTL_S * 1000))).toBeNull();
    expect(verifyFormRef(ref, FORM, new Date(NOW.getTime() + REF_TTL_S * 1000 - 1000))).not.toBeNull();
  });

  it('refuses a ref signed with another key', () => {
    const ref = signFormRef(REF, NOW);
    vi.stubEnv('ENCRYPTION_KEY', 'cd'.repeat(32));
    expect(verifyFormRef(ref, FORM, NOW)).toBeNull();
  });

  it.each([undefined, null, 42, '', 'a', 'a.b.c', 'a b.c', `${'a'.repeat(200)}.${'b'.repeat(101)}`])('refuses malformed %j', (value) => {
    expect(verifyFormRef(value, FORM, NOW)).toBeNull();
  });

  it('builds the personal link', () => {
    const url = new URL(personalFormUrl('https://app.example.test', 'abcdefghijkl', REF, NOW));
    expect(url.pathname).toBe('/f/abcdefghijkl');
    expect(verifyFormRef(url.searchParams.get('r'), FORM, NOW)).not.toBeNull();
  });
});

describe('draft token', () => {
  it('is 32 random bytes and is stored only as a 64-hex sha256', () => {
    const token = draftToken();
    expect(token).toMatch(DRAFT_TOKEN);
    expect(draftToken()).not.toBe(token);
    expect(draftTokenHash(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(draftTokenHash(token)).toBe(draftTokenHash(token));
  });
});
