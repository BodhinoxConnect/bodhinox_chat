// v2.0-h the guest's browser has applied the answer. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/live  the guest: 200 { status: 'live' }, also when it already is | 409 { code: 'bridge_state' } | 404.
import { markBridgeLive } from '@/lib/calls/bridge';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => {
    await markBridgeLive(member, id);
    return json({ status: 'live' });
  });
}
