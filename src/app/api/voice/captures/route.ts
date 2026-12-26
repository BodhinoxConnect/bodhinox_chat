// ca2-a: the contact fields heard in AI calls that wait for staff. 404 while the switch is off, as calls/[id]/capture.
// GET ?page=&contact_id=  agent and up with voice.review who may view contacts (custom roles): { items, total, page, page_size } (WaitingCaptures), newest first, only of calls
//     the member may see and whose contact still exists. Audited as voice.capture.viewed. 400 'invalid' for a bad parameter.
//     contact_id: only those of one contact; empty for a contact of another workspace.
//     count=1: only { total }. No value leaves, so it is not audited, and it has its own rate limit.
import { RECORDING_PLAY_LIMIT } from '@/lib/calls/recording-limits';
import { countWaitingCaptures, listWaitingCaptures } from '@/lib/voice/captures';
import { json, UUID, voiceRoute } from '../_lib/guard';

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams, count = query.get('count');
  const limit = count === '1' ? { name: 'captures-count', rule: { limit: 120, windowMs: 60_000 } } : { name: 'captures', rule: RECORDING_PLAY_LIMIT };
  return voiceRoute(request, { role: 'agent', permission: 'voice.review', limit, capture: true }, async (member) => {
    const page = query.get('page') ?? '0', contactId = query.get('contact_id') ?? undefined;
    if (!/^\d{1,4}$/.test(page) || (count !== null && count !== '1') || (contactId !== undefined && !UUID.test(contactId)))
      return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(count ? await countWaitingCaptures(member, contactId) : await listWaitingCaptures(member, Number(page), contactId));
  });
}
