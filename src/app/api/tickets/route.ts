// GET  /api/tickets?conversation_id=&contact_id=&status=open|pending|solved|closed&id=&limit= — any member. 200 { tickets, next_cursor },
//   open and pending first, then the newest. A ticket on a chat the member cannot see is left out; a malformed id matches nothing.
//   The Tickets page also sends (v2.2-e) statuses=open,pending, priority, assigned_to=me|none|<member>, team_id, overdue=1, q
//   (digits: the ticket number, else text in the subject) and cursor (next_cursor of the page before). limit is 50 by default, 200 at most.
// POST /api/tickets { subject, description?, priority?, due_at?, assigned_to?, team_id?, conversation_id? | message_id? }
//   Agents and above. A ticket needs a chat or a message (which brings its chat); the chat must be in this workspace and
//   visible to the member, and the member and team must belong to it. 201 { item }. Nothing is sent to the customer.
// 404 not_found while CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { createTicket, listTicketPage } from '@/lib/customer-tickets/core';
import { filtersFromQuery } from '@/lib/customer-tickets/filters';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { appointmentErrorResponse, inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../appointments/_lib/http';

export async function GET(request: Request) {
  if (!customerTicketsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const caller = await staffCaller(request, { min: 'viewer' });
    const params = new URL(request.url).searchParams;
    const value = (key: string) => params.get(key) || undefined;
    const { tickets, nextCursor } = await inTenantOpen(caller, (tx) => listTicketPage(tx, caller.accountId, {
      id: value('id'),
      conversationId: value('conversation_id'),
      contactId: value('contact_id'),
      status: value('status'),
      limit: value('limit') ? Number(value('limit')) : 50,
      filters: filtersFromQuery(params),
      cursor: value('cursor'),
    }));
    return json({ tickets, next_cursor: nextCursor });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}

export async function POST(request: Request) {
  if (!customerTicketsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const caller = await staffCaller(request, { min: 'agent', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json({ item: await inTenantOpen(caller, (tx) => createTicket(tx, caller.accountId, caller.userId, body)) }, 201);
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
