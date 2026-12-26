// PATCH  /api/tickets/views/[id] { name?, filters? } — the member's own view. 200 { view }.
// DELETE /api/tickets/views/[id] — 200 { status: 'deleted' }.
// Another member's or workspace's view is 404 not_found, and so is everything while CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { AppointmentError } from '@/lib/appointments/types';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { deleteTicketView, updateTicketView } from '@/lib/customer-tickets/views';
import { inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../../appointments/_lib/http';
import { notFound, ticketErrorResponse } from '../../_lib/respond';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'viewer', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    const body = await readJson(request);
    return json({ view: await inTenantOpen(caller, (tx) => updateTicketView(tx, caller.accountId, caller.userId, id, body)) });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'viewer', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    await inTenantOpen(caller, (tx) => deleteTicketView(tx, caller.accountId, caller.userId, id));
    return json({ status: 'deleted' });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}
