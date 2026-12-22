// PATCH  /api/tickets/fields/[id] { name?, choices?, position? } — admins and owners. 200 { field }. The type is fixed; values
//   that are no longer a choice are removed from the tickets.
// DELETE /api/tickets/fields/[id] — admins and owners. 200 { status: 'deleted' }; the field's values go with it.
// Another workspace's field is 404 not_found, and so is everything while CUSTOMER_TICKETS_ENABLED is off.
export const runtime = 'nodejs';

import { AppointmentError } from '@/lib/appointments/types';
import { deleteTicketField, updateTicketField } from '@/lib/customer-tickets/fields';
import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../../appointments/_lib/http';
import { notFound, ticketErrorResponse } from '../../_lib/respond';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    const body = await readJson(request);
    return json({ field: await inTenantOpen(caller, (tx) => updateTicketField(tx, caller.accountId, id, body)) });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}

export async function DELETE(request: Request, context: Context) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    await inTenantOpen(caller, (tx) => deleteTicketField(tx, caller.accountId, id));
    return json({ status: 'deleted' });
  } catch (error) {
    return ticketErrorResponse(error);
  }
}
