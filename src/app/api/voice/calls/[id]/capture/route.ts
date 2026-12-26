// ca2-a: what one AI call told us. 404 while VOICE_CAPTURE_ENABLED or VOICE_AGENT_ENABLED is off (before the session is read).
// GET agent and up with voice.review who may see the call: { summary | null, fields, health_topic } (CallCapture; fields is null
//     for a custom role that may not view contacts). Audited
//     (voice.capture.viewed) before the quotes are sent, once per member and call in 5 minutes.
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { readCallCapture } from '@/lib/voice/captures';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export async function GET(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit: { name: 'capture', rule: RECORDING_PLAY_LIMIT }, capture: true }, async (member) => {
    const id = await routeId(params);
    return id ? json(await readCallCapture(member, id)) : notFound();
  });
}
