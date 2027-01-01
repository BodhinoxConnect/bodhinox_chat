// v2.4-f: the personal link's signed ref and the anonymous draft token.
//
// ref   = base64url(JSON {f: formId, c: contactId, v: conversationId, e: expiry seconds}) '.' base64url(HMAC-SHA256)
//         The key is derived from ENCRYPTION_KEY (HKDF, info 'web-form-ref'). It is only made by withWebFormRef for a
//         flow button link sent inside a conversation, so a ref names the contact and the conversation it was sent in.
// file  = the same for the download a form offers after it was sent (backlog 189): JSON {f: formId, m: mediaId, e: expiry seconds} under its
//         own key (info 'web-form-file'), so neither value is ever accepted as the other. It names no visitor and no answer.
// token = 32 random bytes (base64url), returned once to an anonymous visitor; only sha256(token) is stored.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { FILE_LINK_TTL_S, REF_TTL_S } from './config';

const REF_INFO = 'web-form-ref';
const FILE_INFO = 'web-form-file';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL = /^[A-Za-z0-9_-]+$/;
export const MAX_REF_LENGTH = 300;
export const DRAFT_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface FormRef { formId: string; contactId: string; conversationId: string }

function purposeKey(info: string): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), info, 32));
}

const mac = (payload: string, info: string) => createHmac('sha256', purposeKey(info)).update(payload).digest('base64url');
const sign = (body: object, info: string): string => {
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${payload}.${mac(payload, info)}`;
};

/** The body of a value `sign` made for this purpose, else null. The caller checks what it names and its end. */
function opened(value: unknown, info: string): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.length > MAX_REF_LENGTH) return null;
  const [payload, signature, extra] = value.split('.');
  if (extra !== undefined || !payload || !signature || !B64URL.test(payload) || !B64URL.test(signature)) return null;
  const expected = Buffer.from(mac(payload, info));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function signFormRef(ref: FormRef, now = new Date()): string {
  return sign({
    f: ref.formId.toLowerCase(), c: ref.contactId.toLowerCase(), v: ref.conversationId.toLowerCase(),
    e: Math.floor(now.getTime() / 1000) + REF_TTL_S,
  }, REF_INFO);
}

/** The contact and conversation of a valid, unexpired ref made for exactly this form, else null. */
export function verifyFormRef(ref: unknown, formId: string, now = new Date()): { contactId: string; conversationId: string } | null {
  const { f, c, v, e } = opened(ref, REF_INFO) ?? {};
  if (typeof f !== 'string' || typeof c !== 'string' || typeof v !== 'string' || typeof e !== 'number') return null;
  if (!UUID.test(f) || !UUID.test(c) || !UUID.test(v) || f !== formId.toLowerCase()) return null;
  if (e * 1000 <= now.getTime()) return null;
  return { contactId: c, conversationId: v };
}

/** The signed link value of the file a form offers, made when a visitor finishes. */
export function signFormFile(formId: string, mediaId: string, now = new Date()): string {
  return sign({ f: formId.toLowerCase(), m: mediaId.toLowerCase(), e: Math.floor(now.getTime() / 1000) + FILE_LINK_TTL_S }, FILE_INFO);
}

/** The file a link made for exactly this form names; 'expired' past its end; null when it is not one. */
export function verifyFormFile(link: unknown, formId: string, now = new Date()): { mediaId: string } | 'expired' | null {
  const { f, m, e } = opened(link, FILE_INFO) ?? {};
  if (typeof m !== 'string' || typeof e !== 'number' || !UUID.test(m) || f !== formId.toLowerCase()) return null;
  return e * 1000 <= now.getTime() ? 'expired' : { mediaId: m };
}

export const draftToken = (): string => randomBytes(32).toString('base64url');
export const draftTokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** `<origin>/f/<key>?r=<ref>`: the link a flow button sends instead of the plain form link. */
export function personalFormUrl(origin: string, publicKey: string, ref: FormRef, now = new Date()): string {
  return `${origin}/f/${publicKey}?r=${signFormRef(ref, now)}`;
}
