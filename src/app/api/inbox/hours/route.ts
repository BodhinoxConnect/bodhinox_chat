// v3.0-c holidays, hours of a number or a team, and shifts. 404 while WORKING_HOURS_V2_ENABLED is off (before the
// session is read).
// GET /api/inbox/hours (any member) -> 200 { holidays: [{ id, name, date, yearly }],
//   overrides: [{ scope: 'number' | 'team', id, week }], shifts: { [user_id]: week } }
//   Weeks have the working_hours shape; a shift may end the next day. The writes are in the folders beside this one.
import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { workingHoursV2Enabled } from '@/lib/inbox/hours';
import { listHours } from '@/lib/inbox/hours-settings';
import { failure, json, notFound } from './_lib/guard';

export async function GET() {
  if (!workingHoursV2Enabled()) return notFound();
  try {
    return json(await listHours(tenantOf(await requireRole('viewer'))));
  } catch (error) {
    return failure(error);
  }
}
