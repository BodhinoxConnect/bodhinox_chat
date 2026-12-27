// PATCH /api/tasks/[id] { title?, note?, due_at?, remind_at?, assigned_to?, status? } — agents and above. 200 { item }.
//   A new remind_at reminds again. Links cannot change. A task of an appointment, of a chat the member cannot see or of
//   another workspace is 404 not_found, and so is everything while TASKS_ON_LEADS_ENABLED is off.
export const runtime = 'nodejs';

import { areaRole } from '@/lib/auth/custom-roles';
import { AppointmentError } from '@/lib/appointments/types';
import { updateLeadTask, withoutDealTitle } from '@/lib/tasks/core';
import { tasksOnLeadsEnabled } from '@/lib/tasks/flag';
import { appointmentErrorResponse, inTenantOpen, isId, json, mutationLimit, readJson, staffCaller } from '../../appointments/_lib/http';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context) {
  if (!tasksOnLeadsEnabled()) return json({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const { id } = await context.params;
    const caller = await staffCaller(request, { min: 'agent', mutation: true });
    const limited = await mutationLimit(caller);
    if (limited) return limited;
    if (!isId(id)) throw new AppointmentError('not_found');
    const body = await readJson(request);
    const seesDeals = areaRole(caller, 'deals') !== null;
    const item = await inTenantOpen(caller, (tx) => updateLeadTask(tx, caller.accountId, id, body, seesDeals));
    return json({ item: seesDeals ? item : withoutDealTitle(item) });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
