// ca1-e the workspace's AI phone lines. 404 while VOICE_AGENT_ENABLED is off. Admin with voice.settings.
// GET { lines: [{ id, label, phone_number, status, agent, agent_answers }], agents: [{ id, name }] }. The SIP trunk is never read.
import { listVoiceLines } from '@/lib/voice/settings';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'lines-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json(await listVoiceLines(member)));
