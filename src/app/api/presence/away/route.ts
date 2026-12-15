// GET /api/presence/away — the signed-in member's own Away switch in this workspace.
//   200 { away: boolean }
// PUT /api/presence/away — { away: boolean } sets it for the caller's own row only (the member comes
//   from the session; a body naming anyone else is refused). On: status 'away', and heartbeats keep
//   it there, so automatic assignment passes the member by. Off: status 'online' now.
//   200 { away: boolean }; 400 { error }; 429 when repeated too fast.
// Any member (viewer and up). Mutation origin/CSRF is checked for every /api mutation (src/proxy.ts
// and the session check behind getCurrentAccount).

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { parseAwayInput, PresenceAwayError, readManualAway, writeManualAway } from '@/lib/presence-away';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const PRIVATE = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json({ away: await readManualAway(tenantOf(ctx)) }, { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`presence:away:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const away = parseAwayInput(await request.json().catch(() => null));
    return NextResponse.json({ away: await writeManualAway(tenantOf(ctx), away) }, { headers: PRIVATE });
  } catch (error) {
    if (error instanceof PresenceAwayError) return NextResponse.json({ error: error.message }, { status: 400 });
    return toErrorResponse(error);
  }
}
