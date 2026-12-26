// ca2-a: the contact fields heard in AI calls that wait for staff. 404 while the switch is off, as calls/[id]/capture.
// GET ?page=  agent and up with voice.review who may view contacts (custom roles): { items, total, page, page_size } (WaitingCaptures), newest first, only of calls
//     the member may see and whose contact still exists. Audited as voice.capture.viewed. 400 'invalid' for a bad page.
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { listWaitingCaptures } from '@/lib/voice/captures';
import { json, voiceRoute } from '../_lib/guard';

export async function GET(request: Request) {
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit: { name: 'captures', rule: RECORDING_PLAY_LIMIT }, capture: true }, async (member) => {
    const page = new URL(request.url).searchParams.get('page') ?? '0';
    return /^\d{1,4}$/.test(page) ? json(await listWaitingCaptures(member, Number(page))) : json({ error: 'invalid', code: 'invalid' }, 400);
  });
}
