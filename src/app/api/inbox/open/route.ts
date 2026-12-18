// POST /api/inbox/open (v2.1-k) { phone } -> 200 { path }. Any member (viewer+) with a live session; the proxy checks Origin and CSRF.
//   path: the member's latest visible chat with that exact number, '/inbox?compose=<digits>' when there is none or it is hidden from this
//   member (the same answer either way), or '/inbox' for a value that is not a phone number. POST keeps the number out of URLs and logs.
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { openByPhonePath } from '@/lib/inbox/open-by-phone';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('viewer');
    const body: unknown = await request.json().catch(() => null);
    const phone = body && typeof body === 'object' ? (body as { phone?: unknown }).phone : undefined;
    const path = await openByPhonePath({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role }, phone);
    return NextResponse.json({ path }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return toErrorResponse(error);
  }
}
