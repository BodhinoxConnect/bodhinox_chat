// PATCH /api/appointments/tasks/[id] { title?, due_at?, assigned_to?, status? } — agents and above with
//   appointments.manage. 200 { item }.
export const runtime = 'nodejs';

import { areaRole } from '@/lib/auth/custom-roles';
import { updateTask, withoutDealTitle } from '@/lib/appointments/tasks';
import { AppointmentError } from '@/lib/appointments/types';
import { appointmentErrorResponse, inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../_lib/http';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context) {
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'agent', mutation: true, permission: 'appointments.manage' });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    const body = await readJson(request);
    const seesDeals = areaRole(caller, 'deals') !== null;
    const item = await inTenantOpen(caller, (tx) => updateTask(tx, caller.accountId, id, body, seesDeals));
    return json({ item: seesDeals ? item : withoutDealTitle(item) });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
