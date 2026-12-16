// v2.0-c where a call I placed stands. 404 while WHATSAPP_CALLING_OUTBOUND_ENABLED is off (before the session is read).
// GET /api/calls/[id]/session  the member who placed it, with calls.use: { status, sdp_answer } | 404 for anyone else.
//     The only response that ever carries Meta's SDP answer. Polled once a second while dialing.
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { CALL_SESSION_LIMIT } from '@/lib/calls/limits';
import { getOutboundSession } from '@/lib/calls/outbound';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingOutboundEnabled } from '@/lib/whatsapp/calling/flag';
import { callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

export async function GET(_request: Request, { params }: Params) {
  if (!callingOutboundEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'calls.use');
    const limit = await checkRateLimit(`calls:session:${ctx.userId}`, CALL_SESSION_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    return json(await getOutboundSession(memberOf(ctx), id));
  } catch (error) {
    return failure(error);
  }
}
