// ca3-d1 closing a complaint about an AI call. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on, and for a complaint of another
// workspace. Admin with voice.settings.
// PATCH { result: 'solved' | 'not_ours' | 'not_true' } -> { complaint }. 409 'complaint_closed' when it is closed already, 'complaint_by_staff' when
// our staff wrote it down; 400 'invalid'. Audited: voice.complaint.closed.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { closeComplaint } from '@/lib/voice/complaints';
import { COMPLAINT_RESULTS } from '@/lib/voice/config';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({ result: z.enum(COMPLAINT_RESULTS) });

export const PATCH = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-complaints', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ complaint: await closeComplaint(member, id, parsed.data.result) });
  });
