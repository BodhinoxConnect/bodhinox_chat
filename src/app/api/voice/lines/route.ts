// ca1-e the workspace's AI phone lines. 404 while VOICE_AGENT_ENABLED is off. Admin with voice.settings.
// GET { lines: [{ id, label, phone_number, status, agent, agent_answers }], agents: [{ id, name }] }. The SIP trunk is never read.
// ca3-b, only with VOICE_LINES_ENABLED: each line also has { stage, fallback, forward_number, forward_tested, release_requested_at,
// rent_paid_to }, and the page { request, former_lines, rent_paise }. No id of the phone company and no staff email.
import { voiceLinesEnabled } from '@/lib/voice/flag';
import { currentLineRequest } from '@/lib/voice/line-requests';
import { listVoiceLines } from '@/lib/voice/settings';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', limit: { name: 'lines-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => json({ ...await listVoiceLines(member), ...(voiceLinesEnabled() && { request: await currentLineRequest(member) }) }));
