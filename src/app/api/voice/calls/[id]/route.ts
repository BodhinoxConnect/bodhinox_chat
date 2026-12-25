// ca1-e: one AI call. A call the member may not see, one of another workspace and one that does not exist are all 404.
// GET    agent and up with voice.use: VoiceCallDetail. 404 while VOICE_AGENT_ENABLED is off (before the session is read).
// DELETE admin and up with voice.settings: 200 { deleted: true } | 404 not_found | 409 call_running. The call, its words and
//        its events go at once and the audio can no longer be played; its file goes with the hourly retention sweep. Audited
//        as voice.call.deleted. Works while the switch is off too: a person may ask for erasure after a rollback
//        (docs/runbooks/data-requests.md).
import { CALL_LIST_LIMIT } from '@/lib/calls/limits';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { deleteVoiceCall } from '@/lib/voice/delete-call';
import { voiceCallDetail } from '@/lib/voice/review';
import { json, notFound, routeId, voiceRoute, type Params } from '../../_lib/guard';

export async function GET(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.use', limit: { name: 'call', rule: CALL_LIST_LIMIT } }, async (member) => {
    const id = await routeId(params);
    return id ? json(await voiceCallDetail(member, id)) : notFound();
  });
}

export async function DELETE(request: Request, { params }: Params) {
  return voiceRoute(request, {
    role: 'admin', permission: 'voice.settings', limit: { name: 'call-delete', rule: RATE_LIMITS.adminAction }, evenWhenOff: true,
  }, async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    await deleteVoiceCall(member, id);
    return json({ deleted: true });
  });
}
