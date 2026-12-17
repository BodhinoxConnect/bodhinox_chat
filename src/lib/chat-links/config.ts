/**
 * Tracked chat links and QR codes (v1.3-j): the switch and the fixed limits. Default off: /c/<code> and every
 * /api/chat-links route answer 404, the proxy keeps its normal path, no message is matched against a code and
 * Settings, the inbox and the segment builder show nothing new.
 * No server-only imports here: the proxy and the browser read this file.
 */

/** Server switch: CHAT_SOURCE_TRACKING_ENABLED is exactly 'true' (web and worker). */
export function chatSourceTrackingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CHAT_SOURCE_TRACKING_ENABLED === 'true';
}

/** Browser switch: the build variable NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED, inlined at build time. */
export function chatSourceTrackingUiEnabled(): boolean {
  return process.env.NEXT_PUBLIC_CHAT_SOURCE_TRACKING_ENABLED === 'true';
}

/** No I, L, O, 0 or 1: a code can be read from a poster. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 7;
export const CODE_RE = /^[A-HJKMNP-Z2-9]{7}$/;
/** Links that are not archived, per workspace. */
export const MAX_LINKS = 200;
export const NAME_MAX = 80;
/** Leaves room for " (ref CODE)" within a wa.me message (CHAT_LINK_MESSAGE_MAX). */
export const PREFILL_MAX = 900;
/** v1.3-k. if_unassigned: only a chat nobody owns, after the bots. always: also takes it from its owner or a bot. */
export const ASSIGN_MODES = ['if_unassigned', 'always'] as const;
export type AssignMode = (typeof ASSIGN_MODES)[number];
/** How long after the link's message the link may still assign the chat, once a bot hands it over. */
export const LINK_ASSIGN_WINDOW_HOURS = 24;
/** Also the retention sweep's limit (src/lib/jobs/data-retention.ts). */
export const CLICK_RETENTION_DAYS = 90;
/** Proxy, per address, in memory. Over this a click still opens WhatsApp but is not counted. */
export const CLICK_BURST_PER_IP = { limit: 120, windowMs: 60_000 } as const;
/** Set by the proxy only (a client-sent one is dropped): this visitor is over CLICK_BURST_PER_IP. */
export const UNCOUNTED_HEADER = 'x-chat-link-uncounted';
/** Over this a click still opens WhatsApp but is not counted. */
export const CLICK_RECORD_PER_LINK = { limit: 600, windowMs: 60_000 } as const;
/** The list and the CSV count a link's clicks up to here and then say "10,000+", so a flooded link costs no more than a busy one. */
export const CLICKS_COUNTED_MAX = 10_000;

export const DEVICES = ['mobile', 'tablet', 'desktop', 'bot', 'other'] as const;
export type Device = (typeof DEVICES)[number];
