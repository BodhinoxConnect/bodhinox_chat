// ca3-d1 taking a number off the do-not-call list, because the person asked to be called again. 404 unless VOICE_AGENT_ENABLED and
// VOICE_LINES_ENABLED are on, and for an entry that is not on this workspace's list (any more). Admin with voice.settings.
// DELETE { asked_again: true } -> { ok: true }. 400 'invalid' without that word; 409 'from_complaint': only our staff take it off. The entry is kept
// as proof for DNC_PROOF_DAYS (src/lib/voice/retention.ts). Audited without the number: voice.dnc.removed.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { removeFromDnc } from '@/lib/voice/dnc-list';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({ asked_again: z.literal(true) });

export const DELETE = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-dnc', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    if (!bodySchema.safeParse(await request.json().catch(() => null)).success) return json({ error: 'invalid', code: 'invalid' }, 400);
    await removeFromDnc(member, id);
    return json({ ok: true });
  });
