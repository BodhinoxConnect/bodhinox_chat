// v3.0-d. 404 while AGENT_STATUS_V2_ENABLED is off (before the session is read).
// PUT /api/presence/status/member — { user_id, status: 'available' | 'busy' | 'away' }: an admin or owner sets a
//   member's status. The member is not made to look online, and the change is audited (presence.status_set) unless it
//   is the caller's own. Session, mutation origin and CSRF checks; rate limited.
//   200 { user_id, status }; 400 { error }; 403 for agents and viewers; 404 for someone outside this workspace.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { getT } from '@/lib/i18n/translate';
import { MANUAL_STATUSES } from '@/lib/presence';
import { agentStatusV2Enabled, PresenceAwayError, setMemberStatus } from '@/lib/presence-away';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.presence');
const PRIVATE = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({
  user_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i).transform((id) => id.toLowerCase()),
  status: z.enum(MANUAL_STATUSES),
}).strict();

export async function PUT(request: Request) {
  if (!agentStatusV2Enabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE });
  try {
    const ctx = await requireRole('admin');
    await assertMutation(request, await requireSession(request));
    const limit = await checkRateLimit(`presence:member:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: t('invalid_status'), code: 'invalid_status' }, { status: 400, headers: PRIVATE });
    const { user_id, status } = parsed.data;
    return NextResponse.json({ user_id, status: await setMemberStatus(tenantOf(ctx), user_id, status) }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof PresenceAwayError)
      return NextResponse.json({ error: t(error.code), code: error.code }, { status: error.code === 'unknown_member' ? 404 : 400, headers: PRIVATE });
    return toErrorResponse(error);
  }
}
