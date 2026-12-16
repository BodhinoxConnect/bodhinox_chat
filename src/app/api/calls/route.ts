// v2.0-d call history. 404 while WHATSAPP_CALLING_ENABLED is off (before the session is read).
// GET /api/calls?tab=all|missed|incoming|outgoing&number_id&agent_id&contact_id&conversation_id&from&to&limit&cursor
//     any member: { calls: CallListItem[], next_cursor } newest first (Missed: unreturned calls first). A member sees
//     the calls of the conversations they see; phone numbers are masked for members who see masked numbers. Never
//     returns SDP or Meta's call id. No calls.use needed (that permission is for taking calls).
// v2.0-c adds POST (start an outgoing call) to this file.
import { getCurrentAccount } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listCalls, parseCallFilter } from '@/lib/calls/call-list';
import { CALL_LIST_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { failure, json, notFound } from './_lib/guard';

export async function GET(request: Request) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`calls:list:${ctx.userId}`, CALL_LIST_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return json(await listCalls(tenantOf(ctx), parseCallFilter(new URL(request.url).searchParams)));
  } catch (error) {
    return failure(error);
  }
}
