// V1.2 website chat in the team inbox (v1.2-w3): what a web chat can carry. Pure and client-safe
// (no node imports): the composer hides what is not listed here, the server refuses it again.
//
// A web chat has no 24-hour window, no templates and no WhatsApp tools. The team sends text (with
// emoji and text quick replies), internal notes, photos (PNG, JPEG, WEBP, GIF up to 5 MB) and PDFs
// (up to 16 MB). Visitors, when their widget allows uploads, send the same types up to 5 MB.
// A file's type is always taken from its first bytes (sniffWebchatFile), never from a header.

/** The composer's tools on a web chat: true = shown. */
export const WEBCHAT_COMPOSER = {
  text: true,
  emoji: true,
  quickReplies: true,
  notes: true,
  photo: true,
  document: true,
  imageCaption: true,
  templates: false,
  forms: false,
  interactive: false,
  location: false,
  voiceNote: false,
  video: false,
  mediaLibrary: false,
  paymentLink: false,
  storefrontLink: false,
  catalogue: false,
  aiAssist: false,
  scheduleReply: false,
  replyQuote: false,
  reactions: false,
  window: false,
} as const;

export const WEBCHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const WEBCHAT_PDF = 'application/pdf';
export type WebchatFileMime = (typeof WEBCHAT_IMAGE_TYPES)[number] | typeof WEBCHAT_PDF;
export const WEBCHAT_FILE_TYPES: readonly WebchatFileMime[] = [...WEBCHAT_IMAGE_TYPES, WEBCHAT_PDF];

const MB = 1024 * 1024;
/** The team's limits per kind. */
export const WEBCHAT_AGENT_MAX = { image: 5 * MB, document: 16 * MB } as const;
/** A visitor's limit, any kind. */
export const WEBCHAT_VISITOR_MAX = 5 * MB;

export type WebchatFileKind = 'image' | 'document';

const isImage = (mime: string): boolean => (WEBCHAT_IMAGE_TYPES as readonly string[]).includes(mime);

/** Whether `by` may send a file of this type and size on a web chat, and as which message kind. */
export function webchatFileAllowed(mime: string | null | undefined, bytes: number, by: 'agent' | 'visitor'):
  { ok: true; type: WebchatFileKind } | { ok: false } {
  const type = (mime ?? '').toLowerCase().split(';')[0].trim();
  const kind: WebchatFileKind | null = isImage(type) ? 'image' : type === WEBCHAT_PDF ? 'document' : null;
  if (!kind || !Number.isFinite(bytes) || bytes <= 0) return { ok: false };
  const max = by === 'visitor' ? WEBCHAT_VISITOR_MAX : WEBCHAT_AGENT_MAX[kind];
  return bytes <= max ? { ok: true, type: kind } : { ok: false };
}

const startsWith = (bytes: Uint8Array, sig: readonly number[], offset = 0): boolean =>
  bytes.length >= offset + sig.length && sig.every((value, i) => bytes[offset + i] === value);

/** The file's type from its magic bytes (PNG, JPEG, GIF87a/89a, RIFF....WEBP, %PDF-), else null. */
export function sniffWebchatFile(bytes: Uint8Array): WebchatFileMime | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif';
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  return null;
}

const EXT: Record<WebchatFileMime, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf',
};

/** The file extension for an allowed type. */
export function webchatFileExt(mime: WebchatFileMime): string {
  return EXT[mime];
}

const NAME_MAX = 120;

/** Without leading and trailing dots and whitespace. A scan, not a regex: an end-anchored one is quadratic on a long run. */
function trimDotsAndSpaces(value: string): string {
  const edge = (char: string) => char === '.' || char.trim() === '';
  let start = 0, end = value.length;
  while (start < end && edge(value[start])) start++;
  while (end > start && edge(value[end - 1])) end--;
  return value.slice(start, end);
}

/**
 * A safe display name for a file: path parts dropped, only letters and digits (any script), space and ._()- kept,
 * at most 120 characters, and the extension always the one of its (sniffed) type.
 */
export function cleanUploadName(raw: unknown, mime: WebchatFileMime): string {
  const ext = EXT[mime];
  const base = typeof raw === 'string' ? raw.split(/[\\/]/).pop() ?? '' : '';
  let stem = base.normalize('NFC').replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '').replace(/\.[A-Za-z0-9]{1,8}$/, '');
  stem = trimDotsAndSpaces(stem);
  const room = NAME_MAX - ext.length - 1;
  if (stem.length > room) stem = stem.slice(0, room).replace(/[\ud800-\udbff]$/, '').trim();
  return `${stem || 'file'}.${ext}`;
}
