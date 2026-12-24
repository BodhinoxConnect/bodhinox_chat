// V1.2 website chat (v1.2-w2): the visitor token. 256 random bits, sent only as
// `Authorization: Bearer wv_...`; only its SHA-256 hex reaches the database (web_visitors.token_hash).
// No cookie is read or set, and nothing here logs.
import { createHash, randomBytes } from 'node:crypto';

/** `wv_` + 32 random bytes in base64url (43 characters). */
export const VISITOR_TOKEN = /^wv_[A-Za-z0-9_-]{43}$/;

export function newVisitorToken(): string {
  return `wv_${randomBytes(32).toString('base64url')}`;
}

export function isVisitorToken(value: unknown): value is string {
  return typeof value === 'string' && VISITOR_TOKEN.test(value);
}

/** SHA-256 hex of a token: what web_visitors.token_hash stores. */
export function visitorTokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The well-formed visitor token in `Authorization: Bearer ...`, or null. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header || header.length > 64) return null;
  const match = /^Bearer (\S+)$/.exec(header);
  return match && isVisitorToken(match[1]) ? match[1] : null;
}
