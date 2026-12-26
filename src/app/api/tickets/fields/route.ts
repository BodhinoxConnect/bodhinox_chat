// GET  /api/tickets/fields — the workspace's own ticket fields, any member. 200 { fields }.
// POST /api/tickets/fields { name, type: text|number|date|choice, choices? } — admins and owners. 201 { field }.
//   400 with a code (name_required, too_few, ...), 409 name_taken or limit (20 fields).
// 404 not_found while CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { createTicketField, listTicketFields } from '@/lib/customer-tickets/fields';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../../appointments/_lib/http';
import { notFound, ticketErrorResponse } from '../_lib/respond';

export async function GET(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'viewer' });
    return json({ fields: await inTenantOpen(caller, (tx) => listTicketFields(tx, caller.accountId)) });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json({ field: await inTenantOpen(caller, (tx) => createTicketField(tx, caller.accountId, caller.userId, body)) }, 201);
  } catch (error) {
    return ticketErrorResponse(error);
  }
}
