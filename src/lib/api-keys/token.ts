/**
 * Short-lived API tokens (v3.2-c, API_KEY_EXPIRY_ENABLED). Stateless: nothing is stored.
 *
 *   token = 'wacrm_tok_' + base64url(JSON payload) + '.' + base64url(HMAC-SHA256(HKDF(ENCRYPTION_KEY,'api-access-token'), payload part))
 *
 * The payload names a key, its workspace, a subset of its scopes and an expiry at most 15 minutes away. A token is only
 * ever as good as its key: requireApiKey reads that key again on every call, so revoking or expiring the key ends its
 * tokens, and the token's scopes are cut to what the key still has. Rotating ENCRYPTION_KEY ends every token.
 * Server-only. Never log a token.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { isApiScope, type ApiScope } from './scopes';

export const API_TOKEN_PREFIX = 'wacrm_tok_';
export const API_TOKEN_TTL_SECONDS = 900;
const MAX_LENGTH = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHAPE = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;

export interface ApiTokenClaims {
  keyId: string;
  accountId: string;
  scopes: ApiScope[];
  expiresAtMs: number;
}

function signingKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'api-access-token', 32));
}
const mac = (payload: string) => createHmac('sha256', signingKey()).update(payload).digest();

export function looksLikeApiToken(value: string): boolean {
  return value.startsWith(API_TOKEN_PREFIX);
}

/** Signs a token. The expiry is cut to whole seconds and to API_TOKEN_TTL_SECONDS from now. */
export function mintApiToken({ keyId, accountId, scopes, expiresAtMs }: ApiTokenClaims): string {
  if (!UUID.test(keyId) || !UUID.test(accountId)) throw new RangeError('Invalid id');
  const i = Math.floor(Date.now() / 1000);
  const e = Math.min(Math.floor(expiresAtMs / 1000), i + API_TOKEN_TTL_SECONDS);
  const payload = Buffer.from(JSON.stringify({ v: 1, k: keyId, a: accountId, s: scopes, i, e })).toString('base64url');
  return `${API_TOKEN_PREFIX}${payload}.${mac(payload).toString('base64url')}`;
}

/** What a genuine, unexpired token says, or null for anything else. */
export function readApiToken(value: string, nowMs: number = Date.now()): ApiTokenClaims | null {
  if (value.length > MAX_LENGTH || !looksLikeApiToken(value)) return null;
  const parts = SHAPE.exec(value.slice(API_TOKEN_PREFIX.length));
  if (!parts) return null;
  const given = Buffer.from(parts[2], 'base64url');
  const expected = mac(parts[1]);
  // The encoding is compared too: the last base64url character has spare bits that decode to the same bytes.
  if (given.length !== expected.length || !timingSafeEqual(given, expected) || given.toString('base64url') !== parts[2]) return null;
  let p: { v?: unknown; k?: unknown; a?: unknown; s?: unknown; i?: unknown; e?: unknown } | null;
  try {
    p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!p || p.v !== 1 || typeof p.k !== 'string' || !UUID.test(p.k) || typeof p.a !== 'string' || !UUID.test(p.a)) return null;
  if (!Array.isArray(p.s) || !p.s.every(isApiScope)) return null;
  if (!Number.isInteger(p.i) || !Number.isInteger(p.e)) return null;
  const issued = p.i as number, expires = p.e as number;
  if (expires * 1000 <= nowMs || expires - issued > API_TOKEN_TTL_SECONDS) return null;
  return { keyId: p.k, accountId: p.a, scopes: p.s, expiresAtMs: expires * 1000 };
}
