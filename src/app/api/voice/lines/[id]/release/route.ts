// ca3-b giving a phone number back. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on, and for a line of another workspace.
// The workspace owner only (403 for an admin), because a number cannot be got back.
// POST { last4 } asks for it, { cancel: true } takes that back -> { line }. The line works on until we act. 400 'last4_mismatch', 'invalid'.
// Audited: voice.line.release_requested, voice.line.release_cancelled.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { setVoiceLineRelease } from '@/lib/voice/settings';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.union([z.strictObject({ last4: z.string().regex(/^[0-9]{4}$/) }), z.strictObject({ cancel: z.literal(true) })]);

export const POST = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'owner', permission: 'voice.settings', lines: true, limit: { name: 'line-release', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json({ line: await setVoiceLineRelease(member, id, 'last4' in parsed.data ? parsed.data.last4 : null) });
  });
