import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signWebchatMedia, verifyWebchatMedia, webchatMediaExpiry, webchatMediaUrl } from './media-url';

const WIDGET = '22222222-2222-4222-8222-222222222222';
const MESSAGE = '44444444-4444-4444-8444-444444444444';
const OTHER = '55555555-5555-4555-8555-555555555555';
const NOW = Date.UTC(2027, 0, 5, 10, 7, 30);

beforeEach(() => {
  vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example.com');
});
afterEach(() => vi.unstubAllEnvs());

describe('website chat signed media links (v1.2-w3)', () => {
  it('expires at the next 15-minute boundary plus 15 minutes, stable inside a bucket', () => {
    const e = webchatMediaExpiry(NOW);
    expect(e % 900).toBe(0);
    expect(e * 1000 - NOW).toBeGreaterThan(15 * 60_000);
    expect(e * 1000 - NOW).toBeLessThanOrEqual(30 * 60_000);
    expect(webchatMediaExpiry(NOW + 60_000)).toBe(e);
  });

  it('verifies its own signature only for the same widget, message and expiry', () => {
    const e = webchatMediaExpiry(NOW);
    const s = signWebchatMedia(WIDGET, MESSAGE, e);
    expect(s).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(e), s, NOW)).toBe(true);
    expect(verifyWebchatMedia(OTHER, MESSAGE, String(e), s, NOW)).toBe(false);
    expect(verifyWebchatMedia(WIDGET, OTHER, String(e), s, NOW)).toBe(false);
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(e + 900), s, NOW)).toBe(false);
    const flipped = `${s.slice(0, -1)}${s.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(e), flipped, NOW)).toBe(false);
  });

  it('refuses an expired link, one too far ahead, and malformed parts', () => {
    const e = webchatMediaExpiry(NOW);
    const s = signWebchatMedia(WIDGET, MESSAGE, e);
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(e), s, e * 1000)).toBe(false);
    const far = e + 3600;
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(far), signWebchatMedia(WIDGET, MESSAGE, far), NOW)).toBe(false);
    for (const [eArg, sArg] of [[undefined, s], [String(e), undefined], ['12x', s], [String(e), 'short'], [e, s]] as const)
      expect(verifyWebchatMedia(WIDGET, MESSAGE, eArg, sArg, NOW)).toBe(false);
    expect(verifyWebchatMedia('not-a-uuid', MESSAGE, String(e), s, NOW)).toBe(false);
  });

  it('depends on the key: another ENCRYPTION_KEY gives another signature, none throws', () => {
    const e = webchatMediaExpiry(NOW);
    const s = signWebchatMedia(WIDGET, MESSAGE, e);
    vi.stubEnv('ENCRYPTION_KEY', 'cd'.repeat(32));
    expect(verifyWebchatMedia(WIDGET, MESSAGE, String(e), s, NOW)).toBe(false);
    vi.stubEnv('ENCRYPTION_KEY', '');
    expect(() => signWebchatMedia(WIDGET, MESSAGE, e)).toThrow();
  });

  it('builds the public media URL on the app origin', () => {
    const url = new URL(webchatMediaUrl('wk_abcdefghijklmnopqrstuvwx', WIDGET, MESSAGE, NOW));
    expect(url.pathname).toBe(`/api/public/webchat/wk_abcdefghijklmnopqrstuvwx/media/${MESSAGE}`);
    expect(verifyWebchatMedia(WIDGET, MESSAGE, url.searchParams.get('e'), url.searchParams.get('s'), NOW)).toBe(true);
  });
});
