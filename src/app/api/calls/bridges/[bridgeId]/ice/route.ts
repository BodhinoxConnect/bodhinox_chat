// v2.0-h relay servers for one bridge. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/ice  the two members on an open bridge: 200 { ice_servers } with short-lived TURN
//      credentials made for this bridge | 409 { code: 'bridge_expired' } | 404. Never logged.
import { bridgeIce } from '@/lib/calls/bridge';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => json({ ice_servers: await bridgeIce(member, id) }));
}
