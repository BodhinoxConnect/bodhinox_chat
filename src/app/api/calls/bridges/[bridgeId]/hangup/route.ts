// v2.0-h end a call that was handed to me. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/hangup  the guest after a hand-over: Meta is asked to end the call once.
//      200 { status: 'ending' | 'ended' } | 202 { status: 'uncertain' } (never re-sent; End again is the manual retry) | 404.
import { hangupAsBridgeOwner } from '@/lib/calls/bridge';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => {
    const result = await hangupAsBridgeOwner(member, id);
    return json(result, result.status === 'uncertain' ? 202 : 200);
  });
}
