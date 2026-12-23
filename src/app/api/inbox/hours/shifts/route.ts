// v3.0-c a member's shifts. 404 while WORKING_HOURS_V2_ENABLED is off (before the session is read). Admins and owners;
// session, mutation origin and CSRF checks; rate limited; audited.
// PUT /api/inbox/hours/shifts { user_id, week } -> 200 { shifts: week } (replaces the member's shifts; {} = always on
//   shift). A range whose end is before its start ends the next day. 400 invalid_shifts; 404 unknown_member.
import { z } from 'zod';

import { setMemberShifts } from '@/lib/inbox/hours-settings';
import { hoursWrite, json } from '../_lib/guard';

const schema = z.object({ user_id: z.string().max(64), week: z.record(z.string(), z.unknown()) }).strict();

export async function PUT(request: Request) {
  return hoursWrite(request, schema, 'invalid_shifts', async (tenant, body) => json({ shifts: await setMemberShifts(tenant, body.user_id, body.week) }));
}
