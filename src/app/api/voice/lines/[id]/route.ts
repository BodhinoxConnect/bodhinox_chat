// ca1-e the label and the agent of one AI phone line. 404 while VOICE_AGENT_ENABLED is off, and for a line or an agent of another
// workspace. Admin with voice.settings.
// PATCH { label?, agent_id? (null: no agent) } -> { line }. Any other field is refused: the number, the trunk and the status are
// set by us alone. Audited: voice.line.updated.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { updateVoiceLine } from '@/lib/voice/settings';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  label: z.string().trim().refine((text) => text !== '' && [...text].length <= 80 && !text.includes('\0')).optional(),
  agent_id: z.guid().toLowerCase().nullable().optional(),
}).refine((body) => body.label !== undefined || body.agent_id !== undefined);

export const PATCH = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'lines', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ line: await updateVoiceLine(member, id, parsed.data) });
  });
