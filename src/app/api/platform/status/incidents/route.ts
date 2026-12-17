// GET /api/platform/status/incidents (super_admin: permission 'announcements'; 404 for everyone else and while the status page is
//   not served in the app) - 200 { incidents, subscriberCount, emailConnected, healthHint }: newest 100, drafts included, with
//   email counts per update; never a subscriber's address.
// POST - { title, components, impact, startedAt?, body }: saves a draft. 201 { incident }; 400 invalid / invalid_incident.
import { NextResponse } from 'next/server';
import { emailConnected } from '@/lib/commerce/email-send';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { listIncidents, parseIncidentDraft, saveIncident } from '@/lib/platform/status-page';
import { statusPageMode } from '@/lib/status/config';
import { healthHint } from '@/lib/status/public';
import { noStore, refuse, statusWrite } from '../_lib/write';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'announcements' });
    if (statusPageMode() !== 'in_app') return refuse('not_found', 404);
    const [list, hint] = await Promise.all([listIncidents(), healthHint()]);
    return NextResponse.json({ ...list, emailConnected: emailConnected(), healthHint: hint }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export function POST(request: Request) {
  return statusWrite(request, null, parseIncidentDraft, async (admin, _id, draft) => ({ incident: await saveIncident(admin, draft) }), 201);
}
