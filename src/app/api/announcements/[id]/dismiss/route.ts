// POST /api/announcements/:id/dismiss - any member (session, origin/CSRF checked by the proxy): hides
//   the announcement for this member in this workspace. 200 { dismissed: true }; 404 when it is not
//   one the member can see and dismiss. Idempotent. The dismissal is the only thing recorded.

import { NextResponse } from 'next/server';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { dismissAnnouncement } from '@/lib/announcements/workspace';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`announcements:dismiss:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!(await dismissAnnouncement(tenantOf(ctx), id.toLowerCase())))
      return NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE });
    return NextResponse.json({ dismissed: true }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
