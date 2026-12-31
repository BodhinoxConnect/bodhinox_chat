// Backlog 189: what the visitor gets after sending a web form (no node imports: the editor, the public page and the server share this).
export const AFTER_SUBMIT_TYPES = ['message', 'url', 'file'] as const;
export type AfterSubmitType = (typeof AFTER_SUBMIT_TYPES)[number];

/** The form's setting as staff see it. A file without a `filename` is no longer in the media library: visitors get the message. */
export type AfterSubmit =
  | { type: 'message' }
  | { type: 'url'; url: string }
  | { type: 'file'; media_id: string | null; filename: string | null };

/** What a visitor who just finished gets beside the message; `url` of a file is its signed, expiring address on this app. */
export type AfterFinish = { type: 'url'; url: string } | { type: 'file'; name: string; url: string };

export const AFTER_URL_MAX = 2048;

/** A full https address without a user name or password, in its normal form, or null when it is not one. */
export function afterSubmitUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length > AFTER_URL_MAX || !/^https:\/\/[^\s\u0000-\u001f\u007f]+$/i.test(text)) return null;
  try {
    const url = new URL(text);
    // No dot in the host is a typing mistake ("https://example"), never a public address.
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname.includes('.') && url.href.length <= AFTER_URL_MAX ? url.href : null;
  } catch {
    return null;
  }
}
