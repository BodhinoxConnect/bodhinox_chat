// v2.0-h join a live call. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/join { sdp_offer }  the invited member accepts with their browser's offer: 200 { status: 'joining' } |
//      400 | 409 { code: 'bridge_expired' } | 404.
import { z } from 'zod';

import { joinBridge } from '@/lib/calls/bridge';
import { isValidSdpOffer, MAX_SDP_LENGTH } from '@/lib/calls/sdp';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

const bodySchema = z.object({ sdp_offer: z.string().min(1).max(MAX_SDP_LENGTH) }).strict();

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success || !isValidSdpOffer(parsed.data.sdp_offer)) return json({ error: 'invalid', code: 'invalid' }, 400);
    await joinBridge(member, id, parsed.data.sdp_offer);
    return json({ status: 'joining' });
  });
}
