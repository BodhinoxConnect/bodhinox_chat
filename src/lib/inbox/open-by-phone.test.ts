import { afterEach, describe, expect, it, vi } from 'vitest';
import { openByPhoneUrl, openPhoneDigits } from './open-by-phone';

afterEach(() => vi.unstubAllEnvs());

describe('openPhoneDigits (v2.1-k)', () => {
  it('keeps the digits of an E.164-like number', () => {
    expect(openPhoneDigits('+91 98765-43210')).toBe('919876543210');
    expect(openPhoneDigits('12345678')).toBe('12345678');
    expect(openPhoneDigits('1'.repeat(15))).toBe('1'.repeat(15));
  });
  it('refuses anything else', () => {
    for (const raw of ['1234567', '1'.repeat(16), '0919876543210', '', '+', 'abc', ` ${'9'.repeat(70)}`])
      expect(openPhoneDigits(raw), raw).toBeNull();
    for (const raw of [undefined, null, 919876543210, ['919876543210'], { phone: '919876543210' }]) expect(openPhoneDigits(raw)).toBeNull();
  });
});

describe('openByPhoneUrl', () => {
  it("uses APP_URL's origin", () => {
    vi.stubEnv('APP_URL', 'https://app.example.test/some/path?x=1');
    expect(openByPhoneUrl('919876543210')).toBe('https://app.example.test/inbox/open?phone=919876543210');
  });
});
