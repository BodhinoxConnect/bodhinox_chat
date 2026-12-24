// v2.0-h ask a teammate to join a live call. 404 while WHATSAPP_CALL_BRIDGE_ENABLED is off or TURN is not configured.
// POST /api/calls/[id]/bridge { user_id }  the member who answered or placed the call: 201 { bridge_id, expires_at } (the
//      invite lasts 60 seconds) | 400 | 409 { code: 'target_unavailable' | 'bridge_exists' } | 404.
import { z } from 'zod';

import { inviteToCall } from '@/lib/calls/bridge';
import { bridgeAction } from '../../_lib/bridge';
import { callId, json, type Params } from '../../_lib/guard';

const bodySchema = z.object({ user_id: z.uuid() }).strict();

export async function POST(request: Request, { params }: Params) {
  return bridgeAction(request, () => callId(params), async (member, id) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await inviteToCall(member, id, parsed.data.user_id), 201);
  });
}
