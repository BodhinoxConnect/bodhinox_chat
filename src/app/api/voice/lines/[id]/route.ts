// ca1-e the label and the agent of one AI phone line. 404 while VOICE_AGENT_ENABLED is off, and for a line or an agent of another
// workspace. Admin with voice.settings.
// PATCH { label?, agent_id? (null: no agent) } -> { line }. Any other field is refused: the number, the trunk and the status are
// set by us alone. Audited: voice.line.updated.
// ca3-b, only with VOICE_LINES_ENABLED: also { fallback?: 'message' | 'forward', forward_number?: an Indian mobile number or null }. 400
// 'invalid_forward_number' (for a number of ours too), 'forward_number_required'; 429 'too_many' after 10 new numbers in an hour. A label with
// hidden characters is refused, as staff read it in the console. Audited: voice.line.fallback_updated.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { updateVoiceLine } from '@/lib/voice/settings';
import { json, nameText, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

const fields = {
  label: z.string().trim().refine((text) => text !== '' && [...text].length <= 80 && !text.includes('\0')).optional(),
  agent_id: z.guid().toLowerCase().nullable().optional(),
};
const some = (body: object) => Object.values(body).some((value) => value !== undefined);
const bodySchema = z.strictObject(fields).refine(some);
const linesSchema = z.strictObject({
  ...fields, label: nameText(80).optional(), fallback: z.enum(['message', 'forward']).optional(), forward_number: z.string().max(32).nullable().optional(),
}).refine(some);

export const PATCH = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'lines', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = (voiceLinesEnabled() ? linesSchema : bodySchema).safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ line: await updateVoiceLine(member, id, parsed.data) });
  });
