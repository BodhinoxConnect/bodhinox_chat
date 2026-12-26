// POST /api/broadcasts/sms/estimate { templateId, template?, audience, variables? } — who would get an SMS campaign now, who is left out and why. Counts
// only. Agent+ with campaigns.send; rate-limited like the other estimates. 404 while SMS_CAMPAIGNS_ENABLED is off.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { AuthError, ForbiddenError } from '@/lib/auth/errors';
import { requirePermission } from '@/lib/auth/permissions';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { readBoundedJson } from '@/lib/broadcasts/read-body';
import { countSmsAudience } from '@/lib/broadcasts/sms';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { smsCampaignsEnabled } from '@/lib/sms/config';

export const runtime = 'nodejs';
const NO_STORE = { 'Cache-Control': 'no-store' };

export async function POST(request: Request) {
  if (!smsCampaignsEnabled()) return NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError('Campaign estimates require an agent role');
    await assertMutation(request, session);
    const scope = { accountId: session.accountId, userId: session.userId, role: session.role };
    await requirePermission(scope, 'campaigns.send');
    const limit = await checkRateLimit(`campaignEstimate:sms:${session.userId}`, { limit: 30, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    return NextResponse.json(await countSmsAudience(scope, await readBoundedJson(request)), { headers: NO_STORE });
  } catch (error) {
    // The code says which sentence the screen shows.
    if (error instanceof AuthError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
