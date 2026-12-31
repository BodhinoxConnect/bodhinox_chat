// v2.3-f: reads one `messaging` event of Meta's `page` webhook (pure: no database, no network). It never throws and takes only
// what is addressed to the Page itself: a customer's message has recipient.id = Page id, an echo sender.id = Page id. So an
// Instagram message on the same callback, another Page's, a reaction, a read or delivery report is 'ignored'.
import { createHash } from 'node:crypto';

const META_ID = /^\d{1,32}$/;
const MID = /^[\x21-\x7e]{1,240}$/;
/** Messenger lets a person write far more than our own 2,000 characters. */
const MAX_TEXT = 20_000;
const MAX_URL = 2048;
const MAX_REPLY_ID = 256;
const MAX_ATTACHMENTS = 30;

export type MessengerContentType = 'text' | 'image' | 'video' | 'audio' | 'document' | 'interactive' | 'share' | 'unsupported';

export interface MessengerItem {
  /** Meta's mid; `<mid>#<n>` for the further attachments of the same message. */
  messageId: string;
  contentType: MessengerContentType;
  text: string | null;
  mediaUrl: string | null;
  /** The payload of the tapped button or quick reply. */
  interactiveReplyId: string | null;
  /** Stored under interactive_payload.messenger (fixed keys). */
  extra: { url?: string; sticker?: true; quick_reply?: true; postback?: true; type?: string } | null;
}

export type MessengerEvent =
  | { kind: 'message' | 'echo'; psid: string; createdAt: Date; replyToMid: string | null; items: MessengerItem[];
      /** An echo: the app that sent it, never ours. Null: Meta did not say. */ appId?: string | null }
  | { kind: 'ignored' };
export type StoredMessengerEvent = Exclude<MessengerEvent, { kind: 'ignored' }>;

const IGNORED: MessengerEvent = { kind: 'ignored' };

const obj = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
/** A Facebook id (Page, Page-scoped id, app) as text, or null. */
export const metaId = (value: unknown): string | null => {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && META_ID.test(text) ? text : null;
};
/** Without what PostgreSQL refuses in text and jsonb: NUL and half of a surrogate pair (also one that a cut leaves). */
export const cleanText = (value: string): string => value.replace(/[\0\u{D800}-\u{DFFF}]/gu, '');
const str = (value: unknown, max: number): string | null => (typeof value === 'string' && cleanText(value.slice(0, max))) || null;
const mid = (value: unknown): string | null => (typeof value === 'string' && MID.test(value) ? value : null);
const httpsUrl = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_URL && /^https:\/\/[^\s\0]+$/.test(value) ? cleanText(value) : null;

function eventDate(value: unknown, now: Date): Date {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  // Meta sends milliseconds; anything implausible (or in the future) is "now".
  return Number.isFinite(ms) && ms >= 1_000_000_000_000 && ms <= now.getTime() + 60_000 ? new Date(ms) : now;
}

const MEDIA: Record<string, MessengerContentType> = { image: 'image', sticker: 'image', video: 'video', audio: 'audio', file: 'document' };
const SHARED = new Set(['fallback', 'share', 'post', 'reel', 'ig_post', 'ig_reel']);

function itemsOf(message: Record<string, unknown>, messageId: string): MessengerItem[] {
  const base: MessengerItem = { messageId, contentType: 'text', text: str(message.text, MAX_TEXT), mediaUrl: null, interactiveReplyId: null, extra: null };
  const payload = str(obj(message.quick_reply)?.payload, MAX_REPLY_ID);
  if (payload) return [{ ...base, contentType: 'interactive', interactiveReplyId: payload, extra: { quick_reply: true } }];
  const attachments = (Array.isArray(message.attachments) ? message.attachments.slice(0, MAX_ATTACHMENTS) : []).map((raw) => {
    const a = obj(raw), data = obj(a?.payload);
    return { type: typeof a?.type === 'string' ? a.type : '', url: httpsUrl(data?.url) ?? httpsUrl(a?.url), sticker: data?.sticker_id != null };
  });
  // Meta adds a 'fallback' with the preview of a link the customer typed: that is a text message.
  if (base.text && attachments.every((a) => a.type === 'fallback')) {
    const url = attachments.find((a) => a.url)?.url;
    return [{ ...base, extra: url ? { url } : null }];
  }
  if (!attachments.length) return [{ ...base, contentType: 'unsupported', extra: { type: 'unknown' } }];
  return attachments.map(({ type, url, sticker }, index): MessengerItem => {
    const item = { ...base, messageId: index ? `${messageId}#${index}` : messageId, text: index ? null : base.text };
    if (url && Object.hasOwn(MEDIA, type))
      return { ...item, contentType: MEDIA[type], mediaUrl: url, extra: sticker || type === 'sticker' ? { sticker: true } : null };
    if (url && SHARED.has(type)) return { ...item, contentType: 'share', extra: { url } };
    return { ...item, contentType: 'unsupported', extra: { type: /^[a-z_]{1,32}$/.test(type) ? type : 'unknown' } };
  });
}

const leaf = (value: unknown) => (['string', 'number', 'boolean'].includes(typeof value) ? value : undefined);
const pick = (value: unknown, ...keys: string[]) => {
  const source = obj(value);
  return source ? Object.fromEntries(keys.map((key) => [key, leaf(source[key])])) : undefined;
};

/**
 * What parseMessengerEvent reads of an event, and nothing else: only this is stored until the job is done. Keys are ours, so no name
 * or depth that Meta sends can make PostgreSQL refuse the delivery. A field read above must be named here (parse.test.ts compares).
 */
export function keptFields(raw: unknown): Record<string, unknown> {
  const event = obj(raw), message = obj(event?.message);
  return {
    timestamp: leaf(event?.timestamp),
    message: message ? {
      ...pick(message, 'mid', 'text', 'is_echo', 'is_deleted', 'app_id'),
      reply_to: pick(message.reply_to, 'mid'),
      quick_reply: pick(message.quick_reply, 'payload'),
      attachments: Array.isArray(message.attachments) ? message.attachments.slice(0, MAX_ATTACHMENTS)
        .map((attachment) => ({ ...pick(attachment, 'type', 'url'), payload: pick(obj(attachment)?.payload, 'url', 'sticker_id') })) : undefined,
    } : undefined,
    postback: pick(event?.postback, 'mid', 'title', 'payload'),
  };
}

/** `pageId`: the Page whose entry carries the event. `appId`: our Meta app, whose own echoes are ignored (the sender stores its message). */
export function parseMessengerEvent(pageId: string, raw: unknown, appId: string | null = null, now: Date = new Date()): MessengerEvent {
  const event = obj(raw);
  const sender = metaId(obj(event?.sender)?.id), recipient = metaId(obj(event?.recipient)?.id);
  if (!event || !sender || !recipient || sender === recipient) return IGNORED;
  const createdAt = eventDate(event.timestamp, now);
  const message = obj(event.message);
  if (message) {
    const id = mid(message.mid), echo = message.is_echo === true;
    if (!id || message.is_deleted === true || (echo ? sender : recipient) !== pageId) return IGNORED;
    if (echo && appId && metaId(message.app_id) === appId) return IGNORED;
    return { kind: echo ? 'echo' : 'message', psid: echo ? recipient : sender, createdAt,
      replyToMid: mid(obj(message.reply_to)?.mid), items: itemsOf(message, id), ...(echo ? { appId: metaId(message.app_id) } : {}) };
  }
  const postback = obj(event.postback);
  if (!postback || recipient !== pageId) return IGNORED;
  const payload = str(postback.payload, MAX_REPLY_ID), title = str(postback.title, MAX_REPLY_ID);
  if (!payload && !title) return IGNORED;
  // Meta names a mid; a fixed one of our own keeps a repeated delivery to one message if it ever does not.
  const messageId = mid(postback.mid) ?? `msgrpb:${createHash('sha256').update(JSON.stringify([sender, event.timestamp, payload, title])).digest('hex').slice(0, 48)}`;
  return { kind: 'message', psid: sender, createdAt, replyToMid: null,
    items: [{ messageId, contentType: 'interactive', text: title ?? payload, mediaUrl: null, interactiveReplyId: payload ?? title, extra: { postback: true } }] };
}
