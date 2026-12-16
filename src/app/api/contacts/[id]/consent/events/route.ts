// GET /api/contacts/[id]/consent/events (any member): the contact's consent history, newest first, at most 50:
//   200 { events: [{ id, channel, kind, state, source, policy_version, created_at }] }. 404 for another
//   workspace's contact. Read as the member, under RLS. Behind CONSENT_STATUS_V2_ENABLED (404 when off, before the
//   session is read); the history itself is written whatever the switch says.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { consentStatusV2Enabled, listContactConsentEvents } from '@/lib/contacts/consent-events';
import { UUID_RE } from '@/lib/contacts/profile';

type Params = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'not_found' }, { status: 404, headers });

export async function GET(_request: Request, { params }: Params) {
  if (!consentStatusV2Enabled()) return notFound();
  try {
    const ctx = await requireRole('viewer');
    const { id } = await params;
    const events = UUID_RE.test(id) ? await listContactConsentEvents(tenantOf(ctx), id) : null;
    return events ? NextResponse.json({ events }, { headers }) : notFound();
  } catch (error) {
    return toErrorResponse(error);
  }
}
