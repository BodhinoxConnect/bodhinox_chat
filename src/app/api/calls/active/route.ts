// v2.0-b live calls for the signed-in member. 404 while WHATSAPP_CALLING_ENABLED is off (before the session is read).
// GET /api/calls/active  any member: { enabled: false } when the member may not take calls (below agent, calls.use
//     restricted, or no number they can use has calling on); otherwise { enabled: true, poll_ms, ringing: [{ id,
//     started_at, conversation_id, contact: { id, name, phone } | null, number: { id, label } }], mine: [{ ...same,
//     status: 'connecting' | 'live', accepted_at }] }. Phone numbers are masked for members who see masked numbers.
//     Never returns SDP or Meta's call id. Polled by the shell every poll_ms (no realtime event for call rows).
//     fix-j: the poll of a member a call rings for as its target is also their ring acknowledgement (renews their presence).
import { getCurrentAccount } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { listActiveCalls } from '@/lib/calls/call-actions';
import { ACTIVE_POLL_MS, CALL_ACTIVE_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { failure, json, memberOf, notFound } from '../_lib/guard';

export async function GET() {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    if (!hasMinRole(ctx.role, 'agent')) return json({ enabled: false });
    const limit = await checkRateLimit(`calls:active:${ctx.userId}`, CALL_ACTIVE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const active = await listActiveCalls(memberOf(ctx));
    return json(active.enabled ? { ...active, poll_ms: ACTIVE_POLL_MS } : { enabled: false });
  } catch (error) {
    return failure(error);
  }
}
