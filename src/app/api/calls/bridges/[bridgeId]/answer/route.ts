// v2.0-h answer a joining teammate. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/answer { sdp_answer }  the host's browser answers the guest's offer, once: 200 { status: 'answered' } |
//      400 | 409 { code: 'bridge_state' } | 404.
import { z } from 'zod';

import { answerBridge } from '@/lib/calls/bridge';
import { isValidSdpAnswer, MAX_SDP_LENGTH } from '@/lib/calls/sdp';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

const bodySchema = z.object({ sdp_answer: z.string().min(1).max(MAX_SDP_LENGTH) }).strict();

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !isValidSdpAnswer(parsed.data.sdp_answer)) return json({ error: 'invalid', code: 'invalid' }, 400);
    await answerBridge(member, id, parsed.data.sdp_answer);
    return json({ status: 'answered' });
  });
}
