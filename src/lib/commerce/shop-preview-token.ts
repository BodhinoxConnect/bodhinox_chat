/**
 * Preview links of the store builder: a link that shows a draft to someone without an account until it ends.
 *
 *   token = base64url( account_id[16] | link_id[16] | HMAC-SHA256(HKDF(ENCRYPTION_KEY,'shop-preview'), account_id|link_id)[0..16] )
 *
 * Sealed like the order tracking links (order-tracking-token.ts): a wrong token is refused before any database read, and the
 * database holds nothing a link could be made from. The row of the link (shop_preview_links) says how long it works; without
 * the row it does not work at all. The link sets the token as a cookie for that shop's pages. Server-only (reads the key).
 */
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { appOrigin } from '@/lib/auth/csrf';

const TOKEN = /^[A-Za-z0-9_-]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function key(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'shop-preview', 32));
}
const bytes = (uuid: string) => Buffer.from(uuid.replace(/-/g, ''), 'hex');
const uuid = (b: Buffer) => b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
const mac = (ids: Buffer) => createHmac('sha256', key()).update(ids).digest().subarray(0, 16);

export function previewToken(accountId: string, linkId: string): string {
  if (!UUID.test(accountId) || !UUID.test(linkId)) throw new RangeError('Invalid id');
  const ids = Buffer.concat([bytes(accountId), bytes(linkId)]);
  return Buffer.concat([ids, mac(ids)]).toString('base64url');
}

/** The account and link a genuine token names, or null for anything else. */
export function readPreviewToken(value: unknown): { accountId: string; linkId: string } | null {
  if (typeof value !== 'string' || !TOKEN.test(value)) return null;
  const raw = Buffer.from(value, 'base64url');
  if (raw.length !== 48) return null;
  const ids = raw.subarray(0, 32);
  if (!timingSafeEqual(mac(ids), raw.subarray(32))) return null;
  return { accountId: uuid(ids.subarray(0, 16)), linkId: uuid(ids.subarray(16)) };
}

export const previewCookieName = (handle: string): string => `shop_preview_${handle}`;
export const previewUrl = (handle: string, token: string): string => `${appOrigin()}/s/${handle}/preview/${token}`;
