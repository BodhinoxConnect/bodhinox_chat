// v3.0-c holidays: whole days on which the workspace is closed. 404 while WORKING_HOURS_V2_ENABLED is off (before the
// session is read). Admins and owners; session, mutation origin and CSRF checks; rate limited; audited.
// POST /api/inbox/hours/holidays { name, date: "YYYY-MM-DD", yearly } -> 201 { holiday }
//   400 invalid_holiday; 409 duplicate_holiday | holiday_limit (100 per workspace).
// DELETE /api/inbox/hours/holidays { id } -> 200 { ok: true }; 404 not_found (another workspace's included).
import { z } from 'zod';

import { addHoliday, removeHoliday } from '@/lib/inbox/hours-settings';
import { hoursWrite, json } from '../_lib/guard';

const createSchema = z.object({ name: z.string().max(200), date: z.string().max(10), yearly: z.boolean() }).strict();
const deleteSchema = z.object({ id: z.string().max(64) }).strict();

export async function POST(request: Request) {
  return hoursWrite(request, createSchema, 'invalid_holiday', async (tenant, body) => json({ holiday: await addHoliday(tenant, body) }, 201));
}

export async function DELETE(request: Request) {
  return hoursWrite(request, deleteSchema, 'invalid_holiday', async (tenant, { id }) => {
    await removeHoliday(tenant, id);
    return json({ ok: true });
  });
}
