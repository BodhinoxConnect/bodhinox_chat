// Khaga Support upload checks (plan §3): the allowlist, the limits, the declared type from the
// browser's MIME type or the file extension, and the real type from the first bytes. A file whose
// bytes are not what it claims is refused (415 type_mismatch); anything outside the allowlist
// (svg, html, scripts, executables, archives, macro files) is refused (415 unsupported_type).
// Images are re-encoded afterwards (support-image.ts). No server imports: the composer uses the
// same limits.

export const SUPPORT_FILE_LIMITS = {
  fileBytes: 10 * 1024 * 1024,
  // Files and page-note screenshots together (support-link/v1: at most 5 attachments a message).
  filesPerMessage: 5,
  messageBytes: 25 * 1024 * 1024,
  draftFiles: 30,
  drafts: 30,
  screenshotBytes: 1024 * 1024,
  screenshotWidth: 1600,
  screenshotHeight: 1200,
  nameChars: 200,
} as const;

export type SupportMime =
  | 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'application/pdf' | 'text/plain' | 'text/csv'
  | 'application/json' | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  | 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' | 'video/mp4' | 'video/webm';

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** Extension → stored type. .log is kept as text/plain. */
const BY_EXTENSION: Record<string, SupportMime> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
  txt: 'text/plain', log: 'text/plain', csv: 'text/csv', json: 'application/json', docx: DOCX, xlsx: XLSX,
  mp4: 'video/mp4', webm: 'video/webm',
};
/** Browser MIME types → stored type (several spellings browsers send). */
const BY_MIME: Record<string, SupportMime> = {
  'image/png': 'image/png', 'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'image/pjpeg': 'image/jpeg',
  'image/webp': 'image/webp', 'image/gif': 'image/gif', 'application/pdf': 'application/pdf', 'text/plain': 'text/plain',
  'text/csv': 'text/csv', 'application/csv': 'text/csv', 'text/x-log': 'text/plain', 'application/json': 'application/json',
  [DOCX]: DOCX, [XLSX]: XLSX, 'video/mp4': 'video/mp4', 'video/webm': 'video/webm',
};

export const SUPPORT_IMAGE_TYPES: readonly SupportMime[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
export const isSupportImage = (mime: string) => (SUPPORT_IMAGE_TYPES as readonly string[]).includes(mime);
const TEXT_TYPES: readonly SupportMime[] = ['text/plain', 'text/csv', 'application/json'];

export class SupportFileError extends Error {
  constructor(readonly code: 'unsupported_type' | 'type_mismatch' | 'too_large' | 'empty' | 'unreadable') {
    super(code);
    this.name = 'SupportFileError';
  }
}

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

/**
 * The type a file claims: its MIME type when the browser sent a specific one, else its extension.
 * Both must agree when both are specific. Null when it claims nothing on the allowlist.
 */
export function declaredType(name: string, browserType: string): SupportMime | null {
  const mime = browserType.split(';')[0].trim().toLowerCase();
  const fromExt = BY_EXTENSION[extensionOf(name)] ?? null;
  const generic = !mime || mime === 'application/octet-stream';
  if (generic) return fromExt;
  const fromMime = BY_MIME[mime] ?? null;
  if (!fromMime) return null;
  // A .log/.txt sent as text/plain, or a .csv sent as text/plain by some browsers, is fine.
  if (fromExt && fromExt !== fromMime && !(TEXT_TYPES.includes(fromExt) && fromMime === 'text/plain')) return null;
  return fromExt && TEXT_TYPES.includes(fromExt) ? fromExt : fromMime;
}

const startsWith = (bytes: Uint8Array, sig: number[], offset = 0) =>
  bytes.length >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

/** Contains this ASCII text anywhere (zip entry names sit in the local headers and the central directory). */
function containsAscii(bytes: Uint8Array, text: string): boolean {
  const needle = ascii(text);
  const first = needle[0];
  outer: for (let i = bytes.indexOf(first); i >= 0 && i <= bytes.length - needle.length; i = bytes.indexOf(first, i + 1)) {
    for (let j = 1; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

function sniffZipOffice(bytes: Uint8Array): SupportMime | null {
  if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return null;
  // Macro-enabled documents carry a VBA project: refused whatever they are called.
  if (containsAscii(bytes, 'vbaProject.bin')) return null;
  if (!containsAscii(bytes, '[Content_Types].xml')) return null;
  if (containsAscii(bytes, 'word/document.xml')) return DOCX;
  if (containsAscii(bytes, 'xl/workbook.xml')) return XLSX;
  return null;
}

/** Text: valid UTF-8 without NUL bytes or other control characters (tabs and line breaks allowed). */
function isPlainText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex -- the point is to find control characters
  return /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(text) ? null : text;
}

const MP4_BRANDS = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'mmp4', 'qt  ']);

/** The real type of the bytes, among the allowlist; null when it is none of them. */
export function sniffType(bytes: Uint8Array, claimed: SupportMime): SupportMime | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)) return 'image/webp';
  if (startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))) return 'image/gif';
  if (startsWith(bytes, ascii('%PDF-'))) return 'application/pdf';
  if (startsWith(bytes, ascii('ftyp'), 4)) {
    // Video brands only (HEIC/AVIF images share the box format and are not on the allowlist).
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    return MP4_BRANDS.has(brand) ? 'video/mp4' : null;
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'video/webm';
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return sniffZipOffice(bytes);
  if (!TEXT_TYPES.includes(claimed)) return null;
  const text = isPlainText(bytes);
  if (text === null) return null;
  // Text that a browser would render as markup or script is refused even when called .txt.
  if (/^\s*(<\?xml|<!doctype|<html|<svg|<script)/i.test(text.slice(0, 1024))) return null;
  if (claimed === 'application/json') {
    try { JSON.parse(text); } catch { return null; }
  }
  return claimed;
}

export interface CheckedFile { mime: SupportMime; name: string }

/** A safe display name: no path, no control characters, at most 200 characters, keeping the extension. */
export function cleanFileName(name: string, mime: SupportMime): string {
  // eslint-disable-next-line no-control-regex -- strip control characters from a user-supplied name
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\x00-\x1f\x7f"<>|*?:]/g, '').replace(/\s+/g, ' ').trim();
  const fallback = `file.${Object.entries(BY_EXTENSION).find(([, m]) => m === mime)?.[0] ?? 'bin'}`;
  const clean = base || fallback;
  if (clean.length <= SUPPORT_FILE_LIMITS.nameChars) return clean;
  const ext = extensionOf(clean);
  return `${clean.slice(0, SUPPORT_FILE_LIMITS.nameChars - ext.length - 2)}…${ext ? `.${ext}` : ''}`.slice(0, SUPPORT_FILE_LIMITS.nameChars);
}

/**
 * Checks an upload before it is stored: size, a claimed type on the allowlist, and bytes that really
 * are that type. Throws SupportFileError. A screenshot must be an image.
 */
export function checkSupportFile(bytes: Uint8Array, name: string, browserType: string, kind: 'file' | 'screenshot'): CheckedFile {
  if (!bytes.byteLength) throw new SupportFileError('empty');
  if (bytes.byteLength > SUPPORT_FILE_LIMITS.fileBytes) throw new SupportFileError('too_large');
  const claimed = declaredType(name, browserType);
  if (!claimed || (kind === 'screenshot' && !isSupportImage(claimed))) throw new SupportFileError('unsupported_type');
  const real = sniffType(bytes, claimed);
  if (real !== claimed) throw new SupportFileError('type_mismatch');
  return { mime: claimed, name: cleanFileName(name, claimed) };
}
