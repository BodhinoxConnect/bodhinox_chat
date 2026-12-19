/**
 * v2.4-e2: the keys of what a link page visitor can click, used by the redirect /s/<handle>/links/go/<key>, the click day
 * counts and the grid tiles' targets. A key names something the owner saved and nothing else; the redirect looks it up
 * again and never takes an address from the request.
 *   l-<16 hex>  one of the page's links: the first 16 hex characters of sha256(url), so a link needs no stored id and a
 *               changed address is a new link with fresh counts.
 *   p-<uuid>    a published product (featured, or a grid tile's target).
 *   t-<digits>  a grid post without a target (opens the post on Instagram).
 *   shop        the "Visit shop" button.
 */
import { createHash } from 'node:crypto';

export const SHOP_KEY = 'shop';
/** The most posts the grid shows. */
export const GRID_MAX = 12;
/** Instagram image addresses expire: an older grid is hidden rather than shown broken. */
export const GRID_STALE_HOURS = 72;

/** Counted clicks per shop per minute (database counter); more still redirect, uncounted. */
export const LINK_PAGE_CLICK_LIMIT = { limit: 600, windowMs: 60_000 };

const TARGET_KEY = /^(l-[0-9a-f]{16}|p-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|t-[0-9]{1,32}|shop)$/;
export const MEDIA_ID = /^[0-9]{1,32}$/;

export const linkKey = (url: string): string => `l-${createHash('sha256').update(url).digest('hex').slice(0, 16)}`;
export const productKey = (id: string): string => `p-${id.toLowerCase()}`;
export const postKey = (mediaId: string): string => `t-${mediaId}`;

export type TargetKind = 'link' | 'product' | 'post' | 'shop';
export interface ParsedTargetKey { kind: TargetKind; ref: string }

/** A well-formed key and what it points at, or null. */
export function parseTargetKey(raw: unknown): ParsedTargetKey | null {
  if (typeof raw !== 'string' || !TARGET_KEY.test(raw)) return null;
  if (raw === SHOP_KEY) return { kind: 'shop', ref: '' };
  const ref = raw.slice(2);
  return raw.startsWith('l-') ? { kind: 'link', ref } : raw.startsWith('p-') ? { kind: 'product', ref } : { kind: 'post', ref };
}

/** The redirect's path for a key. */
export const goPath = (handle: string, key: string): string => `/s/${handle}/links/go/${key}`;
