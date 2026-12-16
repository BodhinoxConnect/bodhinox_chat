// v2.0-d missed-call marks for the conversation list. 404 while WHATSAPP_CALLING_ENABLED is off (before the session
// is read).
// GET /api/calls/missed  any member: { conversation_ids } of the conversations they see with a missed call in the
//     last 48 hours that nobody returned. Read on load, on focus and once a minute.
import { getCurrentAccount } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { missedConversationIds } from '@/lib/calls/call-list';
import { CALL_LIST_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { failure, json, notFound } from '../_lib/guard';

export async function GET() {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`calls:list:${ctx.userId}`, CALL_LIST_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    return json({ conversation_ids: await missedConversationIds(tenantOf(ctx)) });
  } catch (error) {
    return failure(error);
  }
}
