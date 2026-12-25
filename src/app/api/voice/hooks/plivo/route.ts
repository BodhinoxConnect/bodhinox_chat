// POST /api/voice/hooks/plivo?v=1 — Plivo's status webhook for an ended AI call (ca1-d, design 3.5). Public: Plivo sends
// no session cookie, so the proxy's mutation check does not run; the request is authenticated only by Plivo's V3
// signature over OUR fixed address (APP_URL, never the Host header) and the form parameters.
//
// Order of work: off (503) on staging and without PLIVO_AUTH_TOKEN or a public address; the exact query and content type; a 64 KB body
// read within 5 s; no parameter name twice; the signature; and only then the rate limit, so unsigned traffic can never
// use up the budget real deliveries share (the cap and one HMAC are the whole cost of a forged request, and no database
// is touched before a valid signature). A verified end of a call is reduced to ids, numbers, times and codes and stored
// once with its voice.status job in one worker transaction, before the 200. Any failure there is a 500 and nothing is
// stored; Plivo sends again only when the configured address ends with #rc=5&rp=all, and the records reader finds the
// call anyway. No field of the request names a workspace: that comes later from our own line row.
//
// The signature has no time in it, so a captured request can be sent again for ever. The receipt key stops it while the
// receipt exists (30 days, data-retention.ts), and a call that ended longer ago than that is ignored: else a repeat would
// come back as a call we missed and raise a false alert.
//
// A SIP trunk call may never send this webhook (design 1); the route stays off until the owner sets the token on web.
// The body, the parameters, the numbers and the token are never logged.

import { NextResponse } from 'next/server';
import { BodyTimeoutError, BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { appOrigin } from '@/lib/auth/csrf';
import { isStaging } from '@/lib/runtime/app-env';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { endedCallFromWebhook, persistProviderReceipts } from '@/lib/voice/provider-receipts';
import {
  PLIVO_MAIN_SIGNATURE_HEADER, PLIVO_NONCE_HEADER, PLIVO_SIGNATURE_HEADER, verifyPlivoSignature,
} from '@/lib/voice/telephony/plivo-signature';

export const runtime = 'nodejs';

const PLIVO_HOOK_PATH = '/api/voice/hooks/plivo';
/** With a query, Plivo's library and its documentation sign the same text (plivo-signature.ts). */
const PLIVO_HOOK_QUERY = '?v=1';
const MAX_BYTES = 64 * 1024;
const READ_MS = 5_000;
const MAX_NAMES = 100;
/** As long as receipts are kept. A receipt is never older than the end of its call. */
const MAX_AGE_MS = 30 * 24 * 3_600_000;
/** Verified deliveries only. Plivo's own rate stays far below it. */
const VERIFIED_LIMIT = { limit: 3000, windowMs: 60_000 };
const noStore = { 'Cache-Control': 'private, no-store' };

const reply = (status: number, message: string | null = null) => new Response(message, { status, headers: noStore });

/** The address configured at Plivo, built from the app's own public address. Null when there is none. */
function fixedAddress(): string | null {
  try { return `${appOrigin()}${PLIVO_HOOK_PATH}${PLIVO_HOOK_QUERY}`; } catch { return null; }
}

/** The form parameters, or null for bytes that are not UTF-8, a name that comes twice, or too many names. */
function formParams(body: Uint8Array): Map<string, string> | null {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { return null; }
  const params = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(text)) {
    if (params.has(name) || params.size >= MAX_NAMES) return null;
    params.set(name, value);
  }
  return params;
}

export async function POST(request: Request) {
  const authToken = process.env.PLIVO_AUTH_TOKEN?.trim(), address = fixedAddress();
  if (isStaging() || !authToken || !address) return reply(503, 'Plivo is not configured');

  const type = request.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (new URL(request.url).search !== PLIVO_HOOK_QUERY || type !== 'application/x-www-form-urlencoded') return reply(400, 'Invalid request');

  let body: Uint8Array;
  try { body = await readBoundedBody(request, MAX_BYTES, READ_MS); } catch (error) {
    if (error instanceof BodyTooLargeError) return reply(413, 'Payload too large');
    if (error instanceof BodyTimeoutError) return reply(408, 'Request timeout');
    return reply(400, 'Invalid request');
  }
  const params = formParams(body);
  if (!params) return reply(400, 'Invalid request');

  const signed = verifyPlivoSignature({
    authToken, url: address, params, nonce: request.headers.get(PLIVO_NONCE_HEADER),
    headers: [request.headers.get(PLIVO_SIGNATURE_HEADER), request.headers.get(PLIVO_MAIN_SIGNATURE_HEADER)],
  });
  if (!signed) return reply(401, 'Invalid signature');

  const limit = await checkRateLimit('voicePlivoHook', VERIFIED_LIMIT);
  if (!limit.success) return rateLimitResponse(limit);

  const call = endedCallFromWebhook(params);
  if (!call || Date.now() - call.endedAt.getTime() > MAX_AGE_MS) return NextResponse.json({ status: 'ignored' }, { headers: noStore });

  try {
    await persistProviderReceipts('webhook', [call]);
  } catch {
    // Not acknowledged. Nothing was stored: receipt and job share one transaction.
    console.error('[voice plivo hook] delivery could not be recorded');
    return reply(500, 'Unavailable');
  }
  return reply(200);
}
