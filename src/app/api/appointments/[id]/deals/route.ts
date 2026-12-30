// GET /api/appointments/[id]/deals?q=&after= — open deals this booking can be linked to (the booking's
//   customer's own when it has one), newest first, 20 per page. Agents and above with appointments.manage and the area Deals.
//   200 { deals: [{ id, title, status, stage_name, contact_id }], next }. Another workspace's id is a 404.
export const runtime = 'nodejs';

import { requireAreaRole } from '@/lib/auth/custom-roles';
import { dealOptions } from '@/lib/appointments/deals';
import { AppointmentError } from '@/lib/appointments/types';
import { appointmentErrorResponse, inTenantOpen, isId, json, staffCaller } from '../../_lib/http';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'agent', permission: 'appointments.manage' });
    requireAreaRole(caller, 'deals', 'viewer');
    if (!isId(id)) throw new AppointmentError('not_found');
    const params = new URL(request.url).searchParams;
    const result = await inTenantOpen(caller, (tx) => dealOptions(tx, caller.accountId, id, { q: params.get('q'), after: params.get('after') }));
    return json(result);
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
