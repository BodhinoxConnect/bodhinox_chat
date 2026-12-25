/**
 * The links in status page emails (v1.4-n): signed, never stored, queued or logged. Keyed from ENCRYPTION_KEY with its own
 * derivation. A confirm token works for 48 hours; an unsubscribe token never expires and can only unsubscribe. Server-only.
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export const CONFIRM_TTL_MS = 48 * 3_600_000;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CONFIRM = new RegExp(`^(${UUID})\\.([0-9]{10,11})\\.([A-Za-z0-9_-]{43})$`);
const UNSUBSCRIBE = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`);

function sign(text: string): string {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  const key = Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'status-page', 32));
  return createHmac('sha256', key).update(text).digest('base64url');
}
function matches(signature: string, text: string): boolean {
  const expected = Buffer.from(sign(text)), given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function confirmToken(id: string, now: number = Date.now()): string {
  const expiry = Math.floor((now + CONFIRM_TTL_MS) / 1000);
  return `${id}.${expiry}.${sign(`confirm:${id}:${expiry}`)}`;
}
/** The subscriber id, or null when the token is not ours, was changed or has expired. */
export function readConfirmToken(token: unknown, now: number = Date.now()): string | null {
  const m = typeof token === 'string' && token.length <= 200 ? CONFIRM.exec(token) : null;
  if (!m || !matches(m[3], `confirm:${m[1]}:${m[2]}`)) return null;
  return Number(m[2]) * 1000 > now ? m[1] : null;
}

export const unsubscribeToken = (id: string): string => `${id}.${sign(`unsubscribe:${id}`)}`;
export function readUnsubscribeToken(token: unknown): string | null {
  const m = typeof token === 'string' && token.length <= 200 ? UNSUBSCRIBE.exec(token) : null;
  return m && matches(m[2], `unsubscribe:${m[1]}`) ? m[1] : null;
}
