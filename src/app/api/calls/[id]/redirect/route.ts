// v2.0-h send a ringing call to teammates, or take it over. 404 while WHATSAPP_CALLING_ENABLED is off (before the session).
// POST /api/calls/[id]/redirect  { user_ids: [1 to 5 members] }  owner, admin, or a member the call rings for now: it then
//      rings only for them; { take: true } (owner and admin) rings the caller. 200 { status: 'redirected' } | 400 |
//      409 { code: 'target_unavailable' | 'claimed' | 'ended' } | 404. Meta is not asked anything.
import { z } from 'zod';

import { MAX_RING_TARGETS } from '@/lib/calls/limits';
import { redirectCall } from '@/lib/calls/redirect';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callGuard, callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

const bodySchema = z.union([
  z.object({ user_ids: z.array(z.uuid()).min(1).max(MAX_RING_TARGETS) }).strict(),
  z.object({ take: z.literal(true) }).strict(),
]);

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await callGuard(request);
    if (ctx instanceof Response) return ctx;
    const id = await callId(params);
    if (!id) return notFound();
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    await redirectCall(memberOf(ctx), id, 'take' in parsed.data ? { take: true } : { userIds: parsed.data.user_ids });
    return json({ status: 'redirected' });
  } catch (error) {
    return failure(error);
  }
}
