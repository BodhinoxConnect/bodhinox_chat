// ca3-f: the weekly check sheet. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on.
// GET agent and up with voice.review -> CheckSheet: up to 20 calls of the last finished week (Monday to Sunday, India), only those the member may
//   see, the same ones on every read. No name, number or word of a call.
import { checkSheet } from '@/lib/voice/checks';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

export const GET = (request: Request) => voiceRoute(request,
  { role: 'agent', permission: 'voice.review', lines: true, limit: { name: 'checks-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json(await checkSheet(member)));
