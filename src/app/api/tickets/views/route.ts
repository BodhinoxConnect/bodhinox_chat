// GET  /api/tickets/views — the member's own saved views of the Tickets page. 200 { views }.
// POST /api/tickets/views { name, filters } — any member, for themselves. 201 { view }. Search text and unknown filters are
//   dropped. 409 limit at 20 views.
// 404 not_found while CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { createTicketView, listTicketViews } from '@/lib/customer-tickets/views';
import { inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../../appointments/_lib/http';
import { notFound, ticketErrorResponse } from '../_lib/respond';

export async function GET(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'viewer' });
    return json({ views: await inTenantOpen(caller, (tx) => listTicketViews(tx, caller.accountId, caller.userId)) });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'viewer', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json({ view: await inTenantOpen(caller, (tx) => createTicketView(tx, caller.accountId, caller.userId, body)) }, 201);
  } catch (error) {
    return ticketErrorResponse(error);
  }
}
