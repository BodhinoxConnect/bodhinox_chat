// ca1-e: the words of one AI call. 404 while VOICE_AGENT_ENABLED is off (before the session is read).
// GET ?from_seq=  agent and up with voice.review who may see the call: { turns, next_seq }, 500 turns at a time (ask again
//     with from_seq=next_seq until it is null). Audited (voice.transcript.viewed) before the words are sent, once per member
//     and call in 5 minutes; without the audit row nothing is sent.
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { parseFromSeq, readVoiceTranscript } from '@/lib/voice/review';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export async function GET(request: Request, { params }: Params) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit: { name: 'transcript', rule: RECORDING_PLAY_LIMIT } }, async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    return json(await readVoiceTranscript(member, id, parseFromSeq(new URL(request.url).searchParams.get('from_seq'))));
  });
}
