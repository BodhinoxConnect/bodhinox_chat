// v2.4-f: the personal link's signed ref and the anonymous draft token.
//
// ref   = base64url(JSON {f: formId, c: contactId, v: conversationId, e: expiry seconds}) '.' base64url(HMAC-SHA256)
//         The key is derived from ENCRYPTION_KEY (HKDF, info 'web-form-ref'). It is only made by withWebFormRef for a
//         flow button link sent inside a conversation, so a ref names the contact and the conversation it was sent in.
// token = 32 random bytes (base64url), returned once to an anonymous visitor; only sha256(token) is stored.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { REF_TTL_S } from './config';

const REF_INFO = 'web-form-ref';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const B64URL = /^[A-Za-z0-9_-]+$/;
export const MAX_REF_LENGTH = 300;
export const DRAFT_TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface FormRef { formId: string; contactId: string; conversationId: string }

function refKey(): Buffer {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('ENCRYPTION_KEY must be a 32-byte hex key');
  return Buffer.from(hkdfSync('sha256', Buffer.from(hex, 'hex'), Buffer.alloc(0), REF_INFO, 32));
}

const mac = (payload: string) => createHmac('sha256', refKey()).update(payload).digest('base64url');

export function signFormRef(ref: FormRef, now = new Date()): string {
  const payload = Buffer.from(JSON.stringify({
    f: ref.formId.toLowerCase(), c: ref.contactId.toLowerCase(), v: ref.conversationId.toLowerCase(),
    e: Math.floor(now.getTime() / 1000) + REF_TTL_S,
  })).toString('base64url');
  return `${payload}.${mac(payload)}`;
}

/** The contact and conversation of a valid, unexpired ref made for exactly this form, else null. */
export function verifyFormRef(ref: unknown, formId: string, now = new Date()): { contactId: string; conversationId: string } | null {
  if (typeof ref !== 'string' || ref.length > MAX_REF_LENGTH) return null;
  const [payload, signature, extra] = ref.split('.');
  if (extra !== undefined || !payload || !signature || !B64URL.test(payload) || !B64URL.test(signature)) return null;
  const expected = Buffer.from(mac(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const { f, c, v, e } = body;
    if (typeof f !== 'string' || typeof c !== 'string' || typeof v !== 'string' || typeof e !== 'number') return null;
    if (!UUID.test(f) || !UUID.test(c) || !UUID.test(v) || f !== formId.toLowerCase()) return null;
    if (e * 1000 <= now.getTime()) return null;
    return { contactId: c, conversationId: v };
  } catch {
    return null;
  }
}

export const draftToken = (): string => randomBytes(32).toString('base64url');
export const draftTokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** `<origin>/f/<key>?r=<ref>`: the link a flow button sends instead of the plain form link. */
export function personalFormUrl(origin: string, publicKey: string, ref: FormRef, now = new Date()): string {
  return `${origin}/f/${publicKey}?r=${signFormRef(ref, now)}`;
}
