// The shared front of the /api/support-link/v1/* routes (called by the SOP app, server to server).
// No cookie, no Origin check: the HMAC signature is the only authentication, so every route verifies it
// first and refuses anything else with a fixed code. Order (contract): link switch -> 503
// link_disabled; body over 256 KB -> 413 too_large; unknown key id or bad MAC -> 401 bad_signature;
// clock more than 300 s off -> 401 stale; not JSON -> 422 invalid. Logs: the route, the code and (when
// known) the event id; never a body, header or secret.

import { NextResponse } from 'next/server';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { linkConfig, MAX_LINK_BODY, SIGNATURE_HEADER, verifySignature, type LinkConfig } from './sign';
import { LinkError } from './receive';

export const LINK_NO_STORE = { 'Cache-Control': 'no-store' } as const;

export function linkError(status: number, code: string): NextResponse {
  return NextResponse.json({ error: code }, { status, headers: LINK_NO_STORE });
}

/** The verified JSON body, or throws LinkError. */
export async function verifiedBody(request: Request, env: Record<string, string | undefined> = process.env,
  now: () => number = Date.now): Promise<{ value: unknown; cfg: LinkConfig }> {
  const cfg = linkConfig(env);
  if (!cfg.inbound) throw new LinkError(503, 'link_disabled');
  let raw: string;
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(await readBoundedBody(request, MAX_LINK_BODY));
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new LinkError(413, 'too_large');
    throw new LinkError(422, 'invalid');
  }
  const check = verifySignature(request.headers.get(SIGNATURE_HEADER), raw, cfg.keysIn, Math.floor(now() / 1000));
  if (!check.ok) throw new LinkError(401, check.code);
  try {
    return { value: JSON.parse(raw), cfg };
  } catch {
    throw new LinkError(422, 'invalid');
  }
}

/** LinkError -> its status and code; anything else -> 500 internal (logged by name only). */
export function linkErrorResponse(route: string, error: unknown, eventId: string | null = null): NextResponse {
  if (error instanceof LinkError) {
    console.warn(`support-link: refused ${route} ${error.code}${eventId ? ` ${eventId}` : ''}`);
    return linkError(error.status, error.code);
  }
  console.error(`support-link: ${route} failed`, error instanceof Error ? error.name : 'unknown', eventId ?? '');
  return linkError(500, 'internal');
}
