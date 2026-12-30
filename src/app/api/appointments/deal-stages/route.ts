// GET /api/appointments/deal-stages — pipeline stages for the "move the deal when completed" setting
//   (admins with appointments.settings and the area Deals). 200 { stages: [{ id, name, pipeline_id, pipeline_name }] } (at most 500).
export const runtime = 'nodejs';

import { requireAreaRole } from '@/lib/auth/custom-roles';
import { listDealStages } from '@/lib/appointments/deals';
import { appointmentErrorResponse, inTenantOpen, json, staffCaller } from '../_lib/http';

export async function GET(request: Request) {
  try {
    const caller = await staffCaller(request, { min: 'admin', permission: 'appointments.settings' });
    requireAreaRole(caller, 'deals', 'viewer');
    return json({ stages: await inTenantOpen(caller, (tx) => listDealStages(tx, caller.accountId)) });
  } catch (error) {
    return appointmentErrorResponse(error);
  }
}
