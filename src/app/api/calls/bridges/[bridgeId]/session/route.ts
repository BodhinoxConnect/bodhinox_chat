// v2.0-h where joining a live call stands. 404 while the bridge switch is off (before the session is read).
// GET /api/calls/bridges/[bridgeId]/session  the two members on the bridge, with calls.use: { status, role, handed_over,
//     sdp_offer, sdp_answer } | 404 for anyone else. The only response that carries bridge SDP: the guest's offer to the host
//     while 'joining', the host's answer to the guest while 'answered'. Polled once a second while joining.
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { bridgeSession } from '@/lib/calls/bridge';
import { callBridgeEnabled } from '@/lib/calls/bridge-flag';
import { CALL_BRIDGE_SESSION_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { bridgeId, type BridgeParams } from '../../../_lib/bridge';
import { failure, json, memberOf, notFound } from '../../../_lib/guard';

export async function GET(_request: Request, { params }: BridgeParams) {
  if (!callBridgeEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'calls.use');
    const limit = await checkRateLimit(`calls:bridge-session:${ctx.userId}`, CALL_BRIDGE_SESSION_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await bridgeId(params);
    if (!id) return notFound();
    return json(await bridgeSession(memberOf(ctx), id));
  } catch (error) {
    return failure(error);
  }
}
