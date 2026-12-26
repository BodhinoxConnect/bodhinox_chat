// ca3-d1 complaints about AI calls. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on. Admin with voice.settings.
// GET ?page= -> { items, total, page, page_size } (ComplaintPage), the open ones first, then the newest. 400 'invalid' for a bad page.
// POST { kind, source, call_id?: a call or null } -> 201 { complaint, do_not_call: 'listed' | 'listed_contact' | 'no_number' | null }. Codes only, no words. An
// 'unwanted_call' with a call also puts that caller's number on the do-not-call list; 'listed_contact': the number their contact has now;
// 'no_number': a hidden number or a browser test.
// 404 for a call the member may not see; 400 'invalid'. Audited: voice.complaint.recorded, voice.dnc.added.
import { z } from 'zod';

import { RATE_LIMITS } from '@/lib/rate-limit';
import { listComplaints, recordComplaint } from '@/lib/voice/complaints';
import { COMPLAINT_KINDS, COMPLAINT_SOURCES } from '@/lib/voice/config';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.strictObject({
  kind: z.enum(COMPLAINT_KINDS),
  source: z.enum(COMPLAINT_SOURCES),
  call_id: z.guid().toLowerCase().nullable().default(null),
});

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-complaints-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => {
    const page = new URL(request.url).searchParams.get('page') ?? '0';
    if (!/^\d{1,4}$/.test(page)) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await listComplaints(member, Number(page)));
  });

export const POST = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-complaints', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await recordComplaint(member, parsed.data), 201);
  });
