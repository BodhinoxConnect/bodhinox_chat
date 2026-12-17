import { describe, expect, it } from 'vitest';
import { bearerToken, isVisitorToken, newVisitorToken, visitorTokenHash } from './visitor-token';

const request = (authorization?: string) =>
  new Request('https://app.test/x', { headers: authorization === undefined ? {} : { authorization } });

describe('[SEC-01] website chat visitor token', () => {
  it('is wv_ plus 256 random bits in base64url, never repeated', () => {
    const token = newVisitorToken();
    expect(token).toMatch(/^wv_[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token.slice(3), 'base64url')).toHaveLength(32);
    expect(newVisitorToken()).not.toBe(token);
    expect(isVisitorToken(token)).toBe(true);
  });

  it('stores only a 64-hex sha256 that never equals the token', () => {
    const token = newVisitorToken();
    const hash = visitorTokenHash(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(token.slice(3));
    expect(visitorTokenHash(token)).toBe(hash);
  });

  it('reads only a well-formed bearer token', () => {
    const token = newVisitorToken();
    expect(bearerToken(request(`Bearer ${token}`))).toBe(token);
    for (const bad of [undefined, '', token, `Basic ${token}`, `Bearer ${token.slice(0, -1)}`, `Bearer ${token}a`,
      `Bearer xv_${token.slice(3)}`, `Bearer  ${token}`, `Bearer ${'a'.repeat(200)}`])
      expect(bearerToken(request(bad)), String(bad)).toBeNull();
  });
});
