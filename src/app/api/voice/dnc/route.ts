// ca3-d1 the numbers this workspace must not phone. 404 unless VOICE_AGENT_ENABLED and VOICE_LINES_ENABLED are on.
// GET ?page= -> { items, total, page, page_size } (DncPage), the newest first. Admin with voice.settings; numbers through the phone mask. 400
// 'invalid' for a bad page.
// POST -> { do_not_call: 'listed' | 'listed_contact' }, the same when the number is on the list already, seen or not. One of:
//   { call_id }: agent with voice.use, the caller's number of a call they may see, never one from the browser. 'listed_contact': the number
//     their contact has now. 404; 409 'no_number' for a hidden number or a browser test, 'list_busy': ask again.
//   { phone }: admin with voice.settings. 400 'invalid_phone': not a number with + or 00 and its country code.
// 400 'invalid' for any other body. Audited without the number: voice.dnc.added.
import { z } from 'zod';

import { requirePermission } from '@/lib/auth/permissions';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { addCallToDnc, addPhoneToDnc, listDncEntries } from '@/lib/voice/dnc-list';
import { json, voiceRoute } from '../_lib/guard';

export const runtime = 'nodejs';

const bodySchema = z.union([z.strictObject({ call_id: z.guid().toLowerCase() }), z.strictObject({ phone: z.string().trim().min(1).max(40) })]);

export const GET = (request: Request) => voiceRoute(request,
  { role: 'admin', permission: 'voice.settings', lines: true, limit: { name: 'line-dnc-read', rule: { limit: 120, windowMs: 60_000 } } },
  async (member) => {
    const page = new URL(request.url).searchParams.get('page') ?? '0';
    if (!/^\d{1,4}$/.test(page)) return json({ error: 'invalid', code: 'invalid' }, 400);
    return json(await listDncEntries(member, Number(page)));
  });

export const POST = (request: Request) => voiceRoute(request,
  { role: 'agent', permission: null, lines: true, limit: { name: 'line-dnc', rule: RATE_LIMITS.adminAction } },
  async (member) => {
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return json({ error: 'invalid', code: 'invalid' }, 400);
    // The role too: voice.settings is never an agent's.
    await requirePermission(member, 'call_id' in parsed.data ? 'voice.use' : 'voice.settings');
    if ('call_id' in parsed.data) return json({ do_not_call: await addCallToDnc(member, parsed.data.call_id) });
    await addPhoneToDnc(member, parsed.data.phone);
    return json({ do_not_call: 'listed' });
  });
