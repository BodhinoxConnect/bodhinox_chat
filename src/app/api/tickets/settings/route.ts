// GET /api/tickets/settings — any member. 200 { solved_message_enabled, solved_message_text }.
// PUT /api/tickets/settings { solved_message_enabled, solved_message_text } — admins and owners; the whole setting. 200, the
//   saved setting. Turning the message on without a text, or a text over 1,000 characters, is 400 with the field.
// 404 not_found while CUSTOMER_TICKETS_ENABLED is off. Saving sends nothing.
export const runtime = 'nodejs';

import { customerTicketsEnabled } from '@/lib/customer-tickets/flag';
import { getTicketSettings, saveTicketSettings } from '@/lib/customer-tickets/settings';
import { inTenantOpen, json, mutationLimit, readJson, staffCaller } from '../../appointments/_lib/http';
import { notFound, ticketErrorResponse } from '../_lib/respond';

export async function GET(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'viewer' });
    return json(await inTenantOpen(caller, (tx) => getTicketSettings(tx, caller.accountId)));
  } catch (error) {
    return ticketErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!customerTicketsEnabled()) return notFound();
  try {
    const caller = await staffCaller(request, { min: 'admin', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    const body = await readJson(request);
    return json(await inTenantOpen(caller, (tx) => saveTicketSettings(tx, caller.accountId, caller.userId, body)));
  } catch (error) {
    return ticketErrorResponse(error);
  }
}
