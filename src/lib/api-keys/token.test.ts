// v3.2-c: a short-lived token is only what was signed, for at most 15 minutes.
import { createHmac, hkdfSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_TOKEN_PREFIX, looksLikeApiToken, mintApiToken, readApiToken } from './token';
import { apiKeyExpiryEnabled } from './flag';

const KEY = 'ab'.repeat(32);
const NOW = Date.parse('2027-03-23T10:00:00Z');
const claims = {
  keyId: '11111111-1111-4111-8111-111111111111', accountId: '22222222-2222-4222-8222-222222222222',
  scopes: ['contacts:read' as const], expiresAtMs: NOW + 900_000,
};
const body = { v: 1, k: claims.keyId, a: claims.accountId, s: ['contacts:read'], i: NOW / 1000, e: NOW / 1000 + 900 };
/** A correctly signed token around any payload. */
function signed(payload: unknown): string {
  const part = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(KEY, 'hex'), Buffer.alloc(0), 'api-access-token', 32));
  return `${API_TOKEN_PREFIX}${part}.${createHmac('sha256', key).update(part).digest('base64url')}`;
}

beforeEach(() => { vi.useFakeTimers({ now: NOW }); vi.stubEnv('ENCRYPTION_KEY', KEY); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('api tokens', () => {
  it('reads back what was minted', () => {
    const token = mintApiToken(claims);
    expect(looksLikeApiToken(token)).toBe(true);
    expect(readApiToken(token)).toEqual(claims);
    expect(readApiToken(signed(body))).toEqual(claims);
  });

  it('never lasts longer than 15 minutes', () => {
    expect(readApiToken(mintApiToken({ ...claims, expiresAtMs: NOW + 86_400_000 }))?.expiresAtMs).toBe(NOW + 900_000);
    expect(readApiToken(signed({ ...body, e: body.i + 901 }))).toBeNull();
  });

  it('is refused from its expiry on', () => {
    const token = mintApiToken(claims);
    expect(readApiToken(token, NOW + 899_999)).not.toBeNull();
    expect(readApiToken(token, NOW + 900_000)).toBeNull();
  });

  it('is refused with any one character changed', () => {
    const token = mintApiToken(claims);
    for (let i = API_TOKEN_PREFIX.length; i < token.length; i++) {
      const changed = token.slice(0, i) + (token[i] === 'A' ? 'B' : 'A') + token.slice(i + 1);
      expect(readApiToken(changed), `character ${i}`).toBeNull();
    }
  });

  it.each([
    ['another version', { ...body, v: 2 }],
    ['an unknown scope', { ...body, s: ['contacts:read', 'everything'] }],
    ['scopes that are not a list', { ...body, s: 'contacts:read' }],
    ['a key id that is not a UUID', { ...body, k: '1' }],
    ['a workspace id that is not a UUID', { ...body, a: null }],
    ['times that are not whole numbers', { ...body, i: '1', e: body.e }],
    ['no payload', null],
  ])('is refused with %s, even correctly signed', (_name, payload) => {
    expect(readApiToken(signed(payload))).toBeNull();
  });

  it('is refused in any other shape', () => {
    const token = mintApiToken(claims);
    for (const value of ['', API_TOKEN_PREFIX, token.replace('wacrm_tok_', 'wacrm_live_'), token.replace('.', ''), `${token}.x`, `${token}=`,
      signed({ ...body, pad: 'x'.repeat(4096) })]) expect(readApiToken(value)).toBeNull();
  });

  it('needs the encryption key, and ends when it is rotated', () => {
    const token = mintApiToken(claims);
    vi.stubEnv('ENCRYPTION_KEY', 'cd'.repeat(32));
    expect(readApiToken(token)).toBeNull();
    for (const key of ['', 'short']) {
      vi.stubEnv('ENCRYPTION_KEY', key);
      expect(() => mintApiToken(claims)).toThrow('ENCRYPTION_KEY');
    }
  });
});

it('the switch is on only for exactly true', () => {
  expect([undefined, '', 'TRUE', '1', 'true '].map((API_KEY_EXPIRY_ENABLED) => apiKeyExpiryEnabled({ API_KEY_EXPIRY_ENABLED }))).toEqual(Array(5).fill(false));
  expect(apiKeyExpiryEnabled({ API_KEY_EXPIRY_ENABLED: 'true' })).toBe(true);
});
