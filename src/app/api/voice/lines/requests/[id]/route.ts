// ca3-b taking a request for a phone number back. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on, and for a request of
// another workspace. Admin with voice.settings.
// DELETE -> { ok: true }. 409 'request_closed' once it is connected, refused or taken back. Audited: voice.line.request_cancelled.
import { RATE_LIMITS } from '@/lib/rate-limit';
import { cancelLineRequest } from '@/lib/voice/line-requests';
import { json, notFound, routeId, voiceRoute, type Params } from '../../../_lib/guard';

export const runtime = 'nodejs';

export const DELETE = (request: Request, { params }: Params) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-requests', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const id = await routeId(params);
    if (!id) return notFound();
    await cancelLineRequest(member, id);
    return json({ ok: true });
  });
