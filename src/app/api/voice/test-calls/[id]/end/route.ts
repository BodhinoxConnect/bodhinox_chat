// ca1-e ends a browser test call (design 3.8). 404 while VOICE_AGENT_ENABLED is off, before the session is read.
// POST  agent and up with voice.use; only the starter or an admin: 200 { ended: true } | 404 not_found (also another
//       workspace's call, another member's test and every phone call). An ended call answers 200 and nothing changes.
import { endTestCall, TEST_CALL_ACTION_LIMIT } from '@/lib/voice/test-call';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export const runtime = 'nodejs';

export function POST(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.use', limit: { name: 'test-call-end', rule: TEST_CALL_ACTION_LIMIT } }, async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    return json(await endTestCall(member, id));
  });
}
