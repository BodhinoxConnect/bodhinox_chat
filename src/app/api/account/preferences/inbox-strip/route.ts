// GET /api/account/preferences/inbox-strip — the signed-in member's own inbox quick-chat strip mode.
//   200 { mode: string | null } (null: never chosen, the strip shows expiring).
// PUT /api/account/preferences/inbox-strip — { mode } one of the strip modes
//   (src/lib/inbox/window-strip.ts: expiring, recent, unread, mine, pinned). 200 { mode }; 400 invalid.
// Any member (viewer and up) reads and saves only their own choice: the member comes from the
// session, and RLS limits writes to their own row.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { isStripMode } from '@/lib/inbox/window-strip';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { getInboxStripMode, saveInboxStripMode } from '@/lib/settings/member-preferences';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({ mode: await getInboxStripMode(tenantOf(ctx)) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`preferences:inbox-strip:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { mode?: unknown } | null;
    const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : null;
    const mode = keys?.length === 1 && keys[0] === 'mode' && isStripMode(body!.mode) ? body!.mode : null;
    if (!mode) return NextResponse.json({ error: 'invalid_mode', code: 'invalid_mode' }, { status: 400 });
    return NextResponse.json({ mode: await saveInboxStripMode(tenantOf(ctx), mode) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}
