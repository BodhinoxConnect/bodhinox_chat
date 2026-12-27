// ca3-f: what a person found in one call of the check sheet. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on.
// PUT agent and up with voice.review; mutation origin and CSRF checked. The whole check, the first time and for a correction: CheckInput.
//   200 { check: CheckView }; 400 'invalid'; 404 'not_found', the same for a call of another workspace, one the member may not see, one that does
//   not exist, and one that is not on the sheet of its week (a browser test, not answered, not confirmed, not chosen, this week's).
import { z } from 'zod';

import { CALL_ACTION_LIMIT } from '@/lib/calls/limits';
import { saveCheck } from '@/lib/voice/checks';
import { CHECK_MAX, CHECK_OPT_OUTS, CHECK_TASKS } from '@/lib/voice/config';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

const count = z.int().min(0).max(CHECK_MAX);
const bodySchema = z.strictObject({
  opening_ok: z.boolean(), task: z.enum(CHECK_TASKS), asked: count, captured: count, written: count, written_right: count, opt_out: z.enum(CHECK_OPT_OUTS),
}).refine((check) => check.captured <= check.asked && check.written_right <= check.written);

export const PUT = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'agent', permission: 'voice.review', lines: true, limit: { name: 'check', rule: CALL_ACTION_LIMIT } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ check: await saveCheck(member, id, parsed.data) });
  });
