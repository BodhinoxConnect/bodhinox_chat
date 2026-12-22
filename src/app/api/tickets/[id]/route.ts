// GET   /api/tickets/[id] — any member who can see the ticket. 200 { item, events }, events oldest first (at most 200).
// PATCH /api/tickets/[id] { subject?, description?, status?, priority?, due_at?, assigned_to?, team_id? } — agents and above.
//   200 { item }. The number and what the ticket is about cannot change; a closed ticket is 409 conflict.
// A ticket of a chat the member cannot see or of another workspace is 404 not_found, and so is everything while
// CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { AppointmentError } from '@/lib/appointments/types';
import { getTicket, updateTicket } from '@/lib/customer-tickets/core';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { appointmentErrorResponse, inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../appointments/_lib/http';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'viewer' });
    if (!isId(id)) throw new AppointmentError('not_found');
    const { ticket, events } = await inTenantOpen(caller, (tx) => getTicket(tx, caller.accountId, id));
    return json({ item: ticket, events });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'agent', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    const body = await readJson(request);
    return json({ item: await inTenantOpen(caller, (tx) => updateTicket(tx, caller.accountId, caller.userId, id, body)) });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
