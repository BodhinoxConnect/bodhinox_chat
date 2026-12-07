// GET /api/platform/tickets (platform roles with 'support': super admin and support) - Khaga Support
//   customer tickets, read only: { source: live | projection, counts, workspaces, tickets, supportTicketUrl,
//   link }. Live counts come from the SOP support app (signed, cached 60 s); when it is unreachable the
//   counts come from chat's own projection. Ticket keys, statuses, first names and workspace names only:
//   no subjects, messages or requester details. Assignment happens only in the SOP app.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { loadPlatformSupportTickets } from '@/lib/platform/support-tickets';

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'support' });
    return NextResponse.json(await loadPlatformSupportTickets(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
