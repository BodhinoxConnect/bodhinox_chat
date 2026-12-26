// ca3-b asking for a phone number. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on. Admin with voice.settings.
// POST { label, legal_name, document_type: 'gst' | 'udyam' | 'cin', area?: '022' | '080' | null, emergency_ack: true, not_regulated: true }
// -> 201 { request }.
// 409 'request_open' when one is open; 429 'too_many' after 5 in 24 hours; 402 'plan_required' without the plan feature or room for one more line; 400 'invalid'. The document
// itself is never taken here. Audited: voice.line.requested.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { LINE_AREAS, LINE_DOCUMENTS, requestVoiceLine } from '@/lib/voice/line-requests';
import { json, nameText, voiceRoute } from '../../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  label: nameText(80),
  legal_name: nameText(200),
  document_type: z.enum(LINE_DOCUMENTS),
  area: z.enum(LINE_AREAS).nullable().default(null),
  // "This number is not an emergency line", ticked.
  emergency_ack: z.literal(true),
  // ca3-d1: "the business is not in a regulated financial sector". Any other answer is refused and stored nowhere.
  not_regulated: z.literal(true),
});

export const POST = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-requests', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    const { label, legal_name, document_type, area } = parsed.data;
    return json({ request: await requestVoiceLine(member, { label, legal_name, document_type, area }) }, 201);
  });
