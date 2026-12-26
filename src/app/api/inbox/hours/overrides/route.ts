// v3.0-c the own week of a WhatsApp number or a team. 404 while WORKING_HOURS_V2_ENABLED is off (before the session is
// read). Admins and owners; session, mutation origin and CSRF checks; rate limited; audited.
// PUT /api/inbox/hours/overrides { scope: 'number' | 'team', id, week } -> 200 { overrides } (all of them)
//   week null goes back to the workspace hours. 400 invalid_scope (or a malformed body) | invalid_week (no open day
//   included); 404 not_found (another workspace's number or team included).
import { z } from 'zod';

import { setOverride } from '@/lib/inbox/hours-settings';
import { hoursWrite, json } from '../_lib/guard';

const schema = z.object({ scope: z.enum(['number', 'team']), id: z.string().max(64), week: z.record(z.string(), z.unknown()).nullable() }).strict();

export async function PUT(request: Request) {
  return hoursWrite(request, schema, 'invalid_scope', async (tenant, body) => json({ overrides: await setOverride(tenant, body) }));
}
