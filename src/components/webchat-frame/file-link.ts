// v1.2-w5 chat frame: the signed links to a chat's files (src/lib/webchat/media-url.ts mints them,
// valid 15 to 30 minutes). Pure. A link is used only when it points at the visitor media route; one
// that has expired, or is about to, is replaced by listing the messages again.
import { WEBCHAT_FILE_TYPES, WEBCHAT_IMAGE_TYPES, WEBCHAT_VISITOR_MAX } from '@/lib/webchat/capabilities';

/** `url` is null while the file is being sent, and until the first listing hands out its link. */
export interface ItemFile { url: string | null; name: string; mime: string }

const MEDIA_PATH = /^\/api\/public\/webchat\/[A-Za-z0-9_-]+\/media\/[0-9a-fA-F-]{36}$/;
/** Links are renewed this long before they expire, so an open chat never shows a dead one. */
export const RENEW_BEFORE_MS = 60_000;
/** The same file is asked for again at most this often. */
export const RETRY_AFTER_MS = 60_000;

function mediaUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && MEDIA_PATH.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
}

/** The file of a listed row, or null when it is not a well-formed one. */
export function parseFile(value: unknown): { url: string; name: string; mime: string } | null {
  if (!value || typeof value !== 'object') return null;
  const { url, name, mime } = value as Record<string, unknown>;
  if (typeof url !== 'string' || typeof name !== 'string' || typeof mime !== 'string') return null;
  return mediaUrl(url) ? { url, name, mime } : null;
}

export const isImageFile = (file: Pick<ItemFile, 'mime'>): boolean => (WEBCHAT_IMAGE_TYPES as readonly string[]).includes(file.mime);

/** Whether a link is past (or within `marginMs` of) its `e` time; a link without one counts as expired. */
export function linkExpired(url: string, now: number, marginMs = 0): boolean {
  const e = Number(mediaUrl(url)?.searchParams.get('e') ?? NaN);
  return !Number.isFinite(e) || e * 1000 - marginMs <= now;
}

/** The first stored message whose file link is missing or (nearly) expired and was not asked for just now. */
export function staleFileId(items: readonly { id: string | null; file?: ItemFile | null }[], now: number,
  asked: ReadonlyMap<string, number>): string | null {
  for (const { id, file } of items) {
    if (!id || !file) continue;
    if (file.url && !linkExpired(file.url, now, RENEW_BEFORE_MS)) continue;
    if (now - (asked.get(id) ?? -Infinity) >= RETRY_AFTER_MS) return id;
  }
  return null;
}

/** The file picker's `accept`. */
export const ACCEPT = WEBCHAT_FILE_TYPES.join(',');

/** Why a picked file cannot be sent (the server checks again from the file's bytes), or null. */
export function fileProblem(file: { type: string; size: number }): 'fileType' | 'fileTooLarge' | null {
  if (file.size > WEBCHAT_VISITOR_MAX) return 'fileTooLarge';
  // Some systems give no type; the server decides from the bytes.
  if (file.size <= 0 || (file.type && !(WEBCHAT_FILE_TYPES as readonly string[]).includes(file.type.toLowerCase()))) return 'fileType';
  return null;
}

/** The X-File-Name header value: URI-encoded and short enough for the route (1,024), or null. */
export function fileNameHeader(name: string): string | null {
  try {
    return encodeURIComponent(Array.from(name).slice(-80).join('')) || null;
  } catch {
    return null;
  }
}
