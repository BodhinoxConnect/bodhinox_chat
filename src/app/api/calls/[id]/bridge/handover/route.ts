// v2.0-h hand a live call over to the teammate who joined it. 404 while the bridge switch is off.
// POST /api/calls/[id]/bridge/handover  the host of a live bridge: 200 { status: 'handed_over' } |
//      409 { code: 'bridge_state' } | 404. The sound still runs through the host's tab, which must stay open.
import { handOverCall } from '@/lib/calls/bridge';
import { bridgeAction } from '../../../_lib/bridge';
import { callId, json, type Params } from '../../../_lib/guard';

export async function POST(request: Request, { params }: Params) {
  return bridgeAction(request, () => callId(params), async (member, id) => {
    await handOverCall(member, id);
    return json({ status: 'handed_over' });
  });
}
