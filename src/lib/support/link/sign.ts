// support-link/v1 signing and settings (docs/support-link/support-link-v1.md, the same contract as the
// SOP support app). Pure: no database, no logging. Secrets come from the server environment only and
// are never returned, logged or put in an error.
//
//   X-Khaga-Link-Signature: t=<unix seconds>,kid=<key id>,v1=<hex HMAC-SHA256(secret, t + "." + rawBody)>
//
// The key id is a fingerprint of the secret ("k" + 12 hex of SHA-256("support-link/v1:kid:" + secret)),
// so both apps derive it with no extra setting. The receiver accepts the current and the next secret
// (rotation), refuses a timestamp more than 300 s away and compares in constant time.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'X-Khaga-Link-Signature';
export const TOLERANCE_SECONDS = 300;
/** Largest request body the link accepts (413 too_large above it). */
export const MAX_LINK_BODY = 256 * 1024;
const MIN_SECRET = 32;

export const kidOf = (secret: string): string =>
  `k${createHash('sha256').update(`support-link/v1:kid:${secret}`).digest('hex').slice(0, 12)}`;

const mac = (secret: string, t: string | number, rawBody: string): string =>
  createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');

/** The signature header for `rawBody` (the exact bytes sent) at `t` (unix seconds). */
export function signatureHeader(rawBody: string, secret: string, t: number): string {
  return `t=${t},kid=${kidOf(secret)},v1=${mac(secret, t, rawBody)}`;
}

export type VerifyResult = { ok: true; kid: string } | { ok: false; code: 'bad_signature' | 'stale' };

/** Checks a header against `keys` (kid -> secret): unknown kid or bad MAC -> bad_signature, clock skew -> stale. */
export function verifySignature(header: string | null | undefined, rawBody: string, keys: ReadonlyMap<string, string>,
  nowSeconds: number, tolerance = TOLERANCE_SECONDS): VerifyResult {
  if (typeof header !== 'string' || header.length > 300) return { ok: false, code: 'bad_signature' };
  const parts: Record<string, string> = {};
  for (const kv of header.split(',')) {
    const i = kv.indexOf('=');
    if (i > 0) parts[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
  }
  const secret = parts.kid ? keys.get(parts.kid) : undefined;
  if (!secret) return { ok: false, code: 'bad_signature' };
  if (!/^\d{1,12}$/.test(parts.t ?? '')) return { ok: false, code: 'bad_signature' };
  if (Math.abs(nowSeconds - Number(parts.t)) > tolerance) return { ok: false, code: 'stale' };
  const given = String(parts.v1 ?? '').toLowerCase();
  const expected = mac(secret, parts.t, rawBody);
  if (given.length !== expected.length || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
    return { ok: false, code: 'bad_signature' };
  }
  return { ok: true, kid: parts.kid };
}

export interface LinkConfig {
  /** The SOP app may call chat (events, files/url, changes): a verifying secret is set and the switch is on. */
  inbound: boolean;
  /** Chat may call the SOP app (events, stats): a signing secret and SUPPORT_LINK_URL are set and the switch is on. */
  outbound: boolean;
  keysIn: ReadonlyMap<string, string>;
  secretOut: string | null;
  /** The SOP app's origin (https://support.bodhinoxconnect.in), or null. */
  supportUrl: string | null;
}

const OFF = new Set(['false', '0', 'off']);

/**
 * The link's settings. Nothing throws: with no secrets the link is dark (inbound 503 link_disabled,
 * outbound events wait in the outbox). SUPPORT_LINK_ENABLED=false pauses both directions.
 */
export function linkConfig(env: Record<string, string | undefined> = process.env): LinkConfig {
  const off = OFF.has((env.SUPPORT_LINK_ENABLED ?? '').trim().toLowerCase());
  const good = (s: string | undefined): s is string => typeof s === 'string' && s.trim().length >= MIN_SECRET;
  const keysIn = new Map<string, string>();
  for (const raw of [env.SUPPORT_LINK_SECRET_IN, env.SUPPORT_LINK_SECRET_IN_NEXT]) {
    if (good(raw)) keysIn.set(kidOf(raw.trim()), raw.trim());
  }
  const secretOut = good(env.SUPPORT_LINK_SECRET_OUT) ? env.SUPPORT_LINK_SECRET_OUT.trim() : null;
  let supportUrl: string | null = null;
  try {
    if (env.SUPPORT_LINK_URL) {
      const url = new URL(env.SUPPORT_LINK_URL.trim());
      // https only, except a local http address for development and tests.
      if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
        supportUrl = url.origin;
      }
    }
  } catch {
    supportUrl = null;
  }
  return { inbound: !off && keysIn.size > 0, outbound: !off && !!secretOut && !!supportUrl, keysIn, secretOut, supportUrl };
}

/** A signed POST to the SOP app (5 s timeout by default, no redirects). Throws on network errors and timeouts. */
export async function postSigned(cfg: LinkConfig, path: string, rawBody: string, { timeoutMs = 5000 } = {}): Promise<Response> {
  if (!cfg.outbound || !cfg.secretOut || !cfg.supportUrl) throw new Error('Support link is off');
  return fetch(cfg.supportUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [SIGNATURE_HEADER]: signatureHeader(rawBody, cfg.secretOut, Math.floor(Date.now() / 1000)) },
    body: rawBody,
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
}
