// v2.0-h who a call can be sent to. 404 while WHATSAPP_CALLING_ENABLED is off (before the session is read).
// GET /api/calls/[id]/targets  agent and up with calls.use and the number, for a ringing or live call: { targets: [{ user_id,
//     name, online }] }, the other members who may take calls on its number, online first. Nothing else about them.
import { requireRole } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { tenantOf } from '@/lib/audience/http';
import { CALL_TARGETS_LIMIT } from '@/lib/calls/limits';
import { listCallTargets } from '@/lib/calls/redirect';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { callId, failure, json, memberOf, notFound, type Params } from '../../_lib/guard';

export async function GET(_request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    await requirePermission(tenantOf(ctx), 'calls.use');
    const limit = await checkRateLimit(`calls:targets:${ctx.userId}`, CALL_TARGETS_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const id = await callId(params);
    if (!id) return notFound();
    return json({ targets: await listCallTargets(memberOf(ctx), id) });
  } catch (error) {
    return failure(error);
  }
}
