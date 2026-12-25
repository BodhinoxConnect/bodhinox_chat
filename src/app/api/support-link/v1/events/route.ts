// POST /api/support-link/v1/events - the SOP support app's events (support-link/v1, server to server).
//   Authentication: the X-Khaga-Link-Signature HMAC only (no cookie, no Origin; src/proxy.ts exempts the
//   path). Body: one envelope { event_id, kind, occurred_at, account_id, conversation_id, seq, data },
//   kind ticket.queued | ticket.assigned | staff.message.created | ticket.status | csat.requested |
//   ticket.viewed | ping. The receipt and the change commit together, then:
//   200 { ok: true } (or { ok: true, duplicate: true } for a repeated event_id); 401 bad_signature / stale;
//   409 unknown_conversation; 413 too_large; 422 invalid; 503 link_disabled.

import { NextResponse } from 'next/server';
import { LINK_NO_STORE, linkErrorResponse, verifiedBody } from '@/lib/support/link/http';
import { parseEnvelope, receiveEnvelope } from '@/lib/support/link/receive';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  let eventId: string | null = null;
  try {
    const { value } = await verifiedBody(request);
    const raw = value as { event_id?: unknown } | null;
    if (raw && typeof raw.event_id === 'string' && UUID.test(raw.event_id)) eventId = raw.event_id.toLowerCase();
    const result = await receiveEnvelope(parseEnvelope(value));
    return NextResponse.json(result.duplicate ? { ok: true, duplicate: true } : { ok: true }, { headers: LINK_NO_STORE });
  } catch (error) {
    return linkErrorResponse('events', error, eventId);
  }
}
