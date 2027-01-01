// Tracked chat links: the pure parts. The code in a message, what is kept of a click, and the public address.
import type { Device } from './config';

/** The pre-filled text the customer sends: the workspace's words, then the code. */
export function withRef(prefill: string, code: string): string {
  const text = prefill.trim();
  return text ? `${text} (ref ${code})` : `(ref ${code})`;
}

const REF = /\(ref[ :]+([A-HJKMNP-Z2-9]{7})\)/i;
/** Our own link never writes more than CHAT_LINK_MESSAGE_MAX characters. */
const REF_SCAN_CHARS = 1200;

/** The first code in a message, upper-cased, or null. The customer can edit the text, so a missing code is normal. */
export function parseChatLinkRef(text: string | null | undefined): string | null {
  return REF.exec((text ?? '').slice(0, REF_SCAN_CHARS))?.[1].toUpperCase() ?? null;
}

/** The message without its first code, for matching keywords; unchanged when nothing else is left. */
export function withoutRef(text: string): string {
  return text.replace(REF, ' ').trim() || text;
}

/**
 * Link-preview fetchers and programs included. "CUBOT" is a phone brand, not a robot. WhatsApp's preview sends a text that begins with
 * "WhatsApp/"; a browser that only names WhatsApp somewhere is a person, and so is one that names a program (okhttp, axios, ...)
 * after its own text. Meta's own crawlers: facebookexternalhit, meta-external...,
 * meta-webindexer (developers.facebook.com/docs/sharing/webmasters/web-crawlers).
 */
const BOT = new RegExp(String.raw`(?<!cu)bot|crawl|spider|slurp|preview|facebookexternalhit|facebookcatalog|meta-external|meta-webindexer|curl\/|wget|python`
  + String.raw`|headless|monitor|^\s*(whatsapp\/|okhttp|go-http-client|axios|node\b|undici|java\/|apache-httpclient)`, 'i');

/** A device class worked out in memory; the User-Agent itself is never stored or logged. */
export function classifyDevice(userAgent: string | null | undefined): Device {
  const ua = (userAgent ?? '').slice(0, 1000);
  // Every browser names itself: without a text it is a program.
  if (!ua.trim() || BOT.test(ua)) return 'bot';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
  if (/Mobi|iPhone|iPod/i.test(ua)) return 'mobile';
  if (/Windows NT|Macintosh|X11|CrOS|Linux/i.test(ua)) return 'desktop';
  return 'other';
}

/** A HEAD check (Next answers it from GET), a browser's prefetch or a robot is not a click. */
export const isRealClick = (request: Request, device: Device): boolean => request.method !== 'HEAD' && device !== 'bot' &&
  !/prefetch/i.test(`${request.headers.get('sec-purpose')} ${request.headers.get('purpose')}`);

export interface ReferrerPage { host: string | null; path: string | null }

/** Host and path of the page the visitor came from. Never the query or the hash, which can hold personal data. */
export function referrerPage(referer: string | null | undefined): ReferrerPage {
  const none = { host: null, path: null };
  if (!referer) return none;
  try {
    const url = new URL(referer);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return none;
    const host = url.hostname.toLowerCase();
    if (!host || host.length > 253) return none;
    return { host, path: url.pathname.length <= 300 ? url.pathname : null };
  } catch {
    return none;
  }
}

/** The page our website button names (?p=): a path on that site, without its query or hash. Null for anything else. */
export function pagePath(raw: string | null | undefined): string | null {
  const path = (raw ?? '').split(/[?#]/, 1)[0];
  return path.length <= 300 && /^\/(?!\/)[^\\\u0000-\u001f\u007f-\u009f]*$/.test(path) ? path : null;
}

/**
 * The public address of a code: the workspace's own links address (`own`, from linkOriginTx), the optional short domain (https only),
 * else the app's own. Server only (reads env).
 */
export function trackedUrl(code: string, own: string | null = null): string {
  if (own) return `${own}/c/${code}`;
  let base = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
  try {
    const short = new URL(process.env.CHAT_LINK_BASE_URL ?? '');
    if (short.protocol === 'https:') base = short.origin;
  } catch {
    // Unset or not an address: the app's own.
  }
  return `${new URL(base).origin}/c/${code}`;
}
