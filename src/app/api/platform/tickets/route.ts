// GET /api/platform/tickets (platform roles with 'support': super admin and support) - Khaga Support
//   customer tickets, read only: { source: live | projection, counts, workspaces, ticketsSource, tickets,
//   team, supportTicketUrl, link }. Live counts, the ticket list and the support team come from the SOP
//   support app (signed; counts cached 60 s, list and team 30 s); when it is unreachable the counts and
//   list come from chat's own projection and team is null. Ticket keys, statuses, retest state, first
//   names, test case ids and workspace names only: no subjects, messages or requester details. Staff
//   emails only for roles with the 'support' permission. Assignment happens only in the SOP app.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformCan } from '@/lib/platform/permissions';
import { loadPlatformSupportTickets } from '@/lib/platform/support-tickets';

export async function GET(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'support' });
    const data = await loadPlatformSupportTickets(process.env, { includeEmails: platformCan(admin.role, 'support') });
    return NextResponse.json(data, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
