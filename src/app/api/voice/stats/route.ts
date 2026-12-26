// ca2-e: the AI calls of the last 30 days for the Calling agent page. 404 while VOICE_AGENT_ENABLED is off.
// GET  agent and up with voice.use: { calls, answered, missed, returned, talk_seconds } (VoiceStats) over the confirmed calls the
//     member may see. Numbers only.
import { CALL_LIST_LIMIT } from '@/lib/calls/limits';
import { voiceStats } from '@/lib/voice/stats';
import { json, voiceRoute } from '../_lib/guard';

export async function GET(request: Request) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.use', limit: { name: 'stats', rule: CALL_LIST_LIMIT } }, async (member) => json(await voiceStats(member)));
}
