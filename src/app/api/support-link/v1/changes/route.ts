// POST /api/support-link/v1/changes - the SOP app's catch-up pull (support-link/v1, signed).
//   Body { cursor } (null to start): 200 { events: [envelope], next_cursor, has_more }, the events chat
//   queued for the SOP app, oldest first, at most 100 (and about 3 MB) a page; only events older than a
//   minute, so a page never skips one still committing. The SOP app applies them through its receiver,
//   which dedupes on event_id. 401 bad_signature / stale; 413; 422 invalid; 503 link_disabled.

import { NextResponse } from 'next/server';
import { readChanges } from '@/lib/support/link/changes';
import { LINK_NO_STORE, linkErrorResponse, verifiedBody } from '@/lib/support/link/http';

export const runtime = 'nodejs';

export async function POST(request: Request) {
  try {
    const { value } = await verifiedBody(request);
    return NextResponse.json(await readChanges(value), { headers: LINK_NO_STORE });
  } catch (error) {
    return linkErrorResponse('changes', error);
  }
}
