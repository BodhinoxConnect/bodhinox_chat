// v3.0-d. Both answer 404 while AGENT_STATUS_V2_ENABLED is off (before the session is read).
// GET /api/presence/status — the signed-in member's own status in this workspace.
//   200 { status: 'available' | 'busy' | 'away', on_shift: boolean } (on_shift is true without shifts).
// PUT /api/presence/status — { status } sets it for the caller's own row only (the member comes from the
//   session; a body with any other key is refused). Busy and Away members get no automatic chats.
//   200 { status, on_shift }; 400 { error }; 429 when repeated too fast.
// Any member (viewer and up). Mutation origin/CSRF is checked for every /api mutation (src/proxy.ts
// and the session check behind getCurrentAccount). /api/presence/away stays for older tabs.

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { getT } from '@/lib/i18n/translate';
import { agentStatusV2Enabled, parseStatusInput, PresenceAwayError, readManualStatus, writeManualStatus } from '@/lib/presence-away';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.presence');
const PRIVATE = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: PRIVATE });

export async function GET() {
  if (!agentStatusV2Enabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    return NextResponse.json(await readManualStatus(tenantOf(ctx)), { headers: PRIVATE });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!agentStatusV2Enabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`presence:status:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const status = parseStatusInput(await request.json().catch(() => null));
    return NextResponse.json(await writeManualStatus(tenantOf(ctx), status), { headers: PRIVATE });
  } catch (error) {
    if (error instanceof PresenceAwayError) return NextResponse.json({ error: t(error.code), code: error.code }, { status: 400, headers: PRIVATE });
    return toErrorResponse(error);
  }
}
