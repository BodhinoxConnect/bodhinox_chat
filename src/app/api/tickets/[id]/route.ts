// GET   /api/tickets/[id] — any member who can see the ticket. 200 { item, events, fields, customer_notice }, events
//   oldest first (at most 200); fields are the workspace's own ticket fields with this ticket's values, customer_notice what became of
//   the latest solved message ({ status, reason, created_at }) or null. A ticket that a flow opened for a WhatsApp form (backlog 179) also
//   has form_answers { text }: the answers from the chat message, null once it is deleted or hidden from this member.
// PATCH /api/tickets/[id] { subject?, description?, status?, priority?, due_at?, assigned_to?, team_id?, fields?: { <field id>: text | null },
//   notify_customer? } — agents and above. notify_customer: true, with the status set to solved here, asks the worker for the workspace's
//   solved message (at most once per change, only when it is turned on). 200 { item }. The number and what the ticket is about cannot change; a closed ticket is 409 conflict.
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
    const { ticket, events, fields, notice, formAnswers } = await inTenantOpen(caller, (tx) => getTicket(tx, caller.accountId, id));
    return json({ item: ticket, events, fields, customer_notice: notice, ...(formAnswers ? { form_answers: formAnswers } : {}) });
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
