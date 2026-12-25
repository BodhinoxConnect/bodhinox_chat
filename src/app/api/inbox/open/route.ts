// POST /api/inbox/open (v2.1-k) { phone } -> 200 { path }. Any member (viewer+) with a live session; the proxy checks Origin and CSRF.
//   path: the member's latest visible chat with that exact number, '/inbox?compose=1' when there is none or it is hidden from this member
//   (the same answer either way, and always for a member whose numbers are masked, so a hit cannot confirm a number; the page keeps the digits in sessionStorage, never in a URL), or '/inbox' for a value that is not a phone
//   number. POST keeps the number out of API URLs and logs. 60 a minute per member.
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { openByPhonePath } from '@/lib/inbox/open-by-phone';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inboxOpen:${ctx.userId}`, RATE_LIMITS.inboxOpen);
    if (!limit.success) return rateLimitResponse(limit);
    const body: unknown = await request.json().catch(() => null);
    const phone = body && typeof body === 'object' ? (body as { phone?: unknown }).phone : undefined;
    const path = await openByPhonePath({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, phone);
    return NextResponse.json({ path }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
