/**
 * voice-internal/v1 signing and settings (docs/voice-internal/voice-internal-v1.md, shared with the Python voice service).
 * Pure: no database, no logging. Secrets come from the server environment only and are never returned, logged or put in
 * an error.
 *
 *   X-Bodhinox-Voice-Signature: t=<unix seconds>,kid=<key id>,n=<nonce>,v1=<hex HMAC-SHA256(secret, seven lines)>
 *
 * Not the support link's sign.ts on purpose: that is a contract with another app, signs only time and body, and checks
 * the clock before the signature. Here a wrong signature never learns anything about the clock.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { VoiceRoute } from './limits';

export const VOICE_SIGNATURE_HEADER = 'X-Bodhinox-Voice-Signature';
export const VOICE_CLOCK_SECONDS = 120;
const MAX_HEADER = 300;
const MIN_SECRET = 32;
// One exact spelling: no spaces, no other order, no repeated or unknown part.
const HEADER = /^t=(\d{1,12}),kid=(v[0-9a-f]{12}),n=([A-Za-z0-9_-]{22}),v1=([0-9a-f]{64})$/;

const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

/** The path that is signed: a constant per route, never the incoming URL. */
export const voicePath = (route: VoiceRoute): string => `/api/internal/voice/${route}`;

/** Names a secret without revealing it. */
export const voiceKeyId = (secret: string): string => `v${sha256(`voice-internal/v1:kid:${secret}`).slice(0, 12)}`;

interface SignedParts {
  nonce: string;
  path: string;
  /** The exact bytes sent. */
  body: string | Uint8Array;
  /** The full token text, or null when the request carries none. */
  token: string | null;
}

function mac(secret: string, t: string, { nonce, path, body, token }: SignedParts): Buffer {
  const lines = ['voice-internal/v1', t, nonce, 'POST', path, sha256(body), token === null ? '-' : sha256(token)];
  return createHmac('sha256', secret).update(lines.join('\n')).digest();
}

/** The signature header value. The app itself only verifies; this is for tests and tools. */
export function signVoiceRequest(input: SignedParts & { secret: string; t: number }): string {
  return `t=${input.t},kid=${voiceKeyId(input.secret)},n=${input.nonce},v1=${mac(input.secret, String(input.t), input).toString('hex')}`;
}

export type VoiceVerifyResult = { ok: true; kid: string; nonce: string } | { ok: false; code: 'bad_signature' | 'stale' };

/** The parts of a well-formed header whose key id is one of ours, else null. Nothing is proven yet. */
function readHeader(header: string | null | undefined, keys: ReadonlyMap<string, string>) {
  const match = header && header.length <= MAX_HEADER ? HEADER.exec(header) : null;
  if (!match) return null;
  const [, t, kid, nonce, v1] = match;
  const secret = keys.get(kid);
  return secret ? { t, kid, nonce, v1, secret } : null;
}

/** The key id a request names, before its body is read; null when it is refused anyway. It proves nothing. */
export const namedKeyId = (header: string | null, keys: ReadonlyMap<string, string>): string | null => readHeader(header, keys)?.kid ?? null;

/** Header shape, key id, HMAC, and only then the clock. `keys`: key id -> secret. */
export function verifyVoiceRequest(input: Omit<SignedParts, 'nonce'> & {
  header: string | null | undefined; keys: ReadonlyMap<string, string>; nowSeconds: number;
}): VoiceVerifyResult {
  const bad = { ok: false, code: 'bad_signature' } as const;
  const read = readHeader(input.header, input.keys);
  if (!read) return bad;
  const { t, kid, nonce, v1, secret } = read;
  const given = Buffer.from(v1, 'hex');
  const expected = mac(secret, t, { ...input, nonce });
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return bad;
  if (Math.abs(input.nowSeconds - Number(t)) > VOICE_CLOCK_SECONDS) return { ok: false, code: 'stale' };
  return { ok: true, kid, nonce };
}

export interface VoiceInternalSettings {
  /** False: no usable secret, every route answers 503 not_configured. */
  configured: boolean;
  keys: ReadonlyMap<string, string>;
}

/**
 * The accepted secrets: VOICE_INTERNAL_SECRET and, during a rotation, VOICE_INTERNAL_SECRET_NEXT. Never throws. A value
 * under 32 characters (surrounding spaces removed) counts as not set; the same value in both is one key.
 */
export function voiceInternalSettings(env: Record<string, string | undefined> = process.env): VoiceInternalSettings {
  const keys = new Map<string, string>();
  for (const raw of [env.VOICE_INTERNAL_SECRET, env.VOICE_INTERNAL_SECRET_NEXT]) {
    const secret = raw?.trim() ?? '';
    if (secret.length >= MIN_SECRET) keys.set(voiceKeyId(secret), secret);
  }
  return { configured: keys.size > 0, keys };
}
