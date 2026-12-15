// V1.2 website chat (v1.2-w3): signed, short-lived links to a chat's files for the visitor.
// Server only (reads ENCRYPTION_KEY). Nothing is stored:
//
//   s = base64url( HMAC-SHA256( HKDF(ENCRYPTION_KEY, 'webchat-media'), `v1|<widgetId>|<messageId>|<e>` )[0..16] )
//
// The same construction as the order tracking links (src/lib/commerce/order-tracking-token.ts).
// `e` (unix seconds) is the next 15-minute boundary plus 15 minutes: a link is valid 15 to 30
// minutes and stays the same inside one bucket, so a polling frame does not reload its images.
// The media route checks the MAC before it reads anything, then binds the message to the widget.
import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { appOrigin } from '@/lib/auth/csrf';

const BUCKET_S = 15 * 60;
const MAC_FORMAT = /^[A-Za-z0-9_-]{22}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function key(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), 'webchat-media', 32));
}

const mac = (widgetId: string, messageId: string, e: number): Buffer =>
  createHmac('sha256', key()).update(`v1|${widgetId.toLowerCase()}|${messageId.toLowerCase()}|${e}`).digest().subarray(0, 16);

/** The link's expiry (unix seconds) for a link minted at `now` (ms). */
export function webchatMediaExpiry(now: number = Date.now()): number {
  const seconds = Math.floor(now / 1000);
  return (Math.floor(seconds / BUCKET_S) + 2) * BUCKET_S;
}

export function signWebchatMedia(widgetId: string, messageId: string, e: number): string {
  return mac(widgetId, messageId, e).toString('base64url');
}

/** A genuine, unexpired signature for this widget and message; false for anything else. */
export function verifyWebchatMedia(widgetId: string, messageId: string, e: unknown, s: unknown, now: number = Date.now()): boolean {
  if (!UUID.test(widgetId) || !UUID.test(messageId)) return false;
  if (typeof e !== 'string' || !/^\d{9,11}$/.test(e) || typeof s !== 'string' || !MAC_FORMAT.test(s)) return false;
  const expiry = Number(e);
  if (expiry * 1000 <= now || expiry * 1000 > now + 2 * BUCKET_S * 1000) return false;
  const given = Buffer.from(s, 'base64url');
  return given.length === 16 && timingSafeEqual(mac(widgetId, messageId, expiry), given);
}

/** The visitor's link to one file of its chat. */
export function webchatMediaUrl(key: string, widgetId: string, messageId: string, now: number = Date.now()): string {
  const e = webchatMediaExpiry(now);
  const s = signWebchatMedia(widgetId, messageId, e);
  return `${appOrigin()}/api/public/webchat/${encodeURIComponent(key)}/media/${messageId}?e=${e}&s=${s}`;
}
