// v2.0-h decline, cancel, leave or remove. 404 while the bridge switch is off.
// POST /api/calls/bridges/[bridgeId]/leave  either member on the bridge: 200 { status: 'left' }, also when it is already
//      closed | 404. The call goes on with the host. Also sent with keepalive when the guest's tab closes.
import { leaveBridge } from '@/lib/calls/bridge';
import { bridgeAction, bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { json } from '../../../_lib/guard';

export async function POST(request: Request, { params }: BridgeParams) {
  return bridgeAction(request, () => bridgeId(params), async (member, id) => {
    await leaveBridge(member, id);
    return json({ status: 'left' });
  });
}
