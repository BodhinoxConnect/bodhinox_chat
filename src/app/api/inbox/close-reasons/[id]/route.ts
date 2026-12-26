// PATCH /api/inbox/close-reasons/:id (admins and owners) { name?, archived? } renames, archives or brings back one closing reason
// (A04, 229): 200 { reason }; 400 invalid_name | invalid_archived; 404 not_found (also another workspace's), or not_available
// while INBOX_CLOSE_TOOLS_ENABLED is off; 409 name_taken | limit | last_reason (the last active one while a reason is compulsory).
// There is no DELETE: closed chats keep their reason. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { CLOSE_REASON_WRITE_LIMIT, updateCloseReason } from '@/lib/inbox/close-reasons';
import { closeReasonError, closeToolsOff, noStore } from '@/lib/inbox/close-reasons-http';
import { closeToolsEnabled } from '@/lib/inbox/resolve-flags';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('admin');
    if (!closeToolsEnabled()) return closeToolsOff();
    const limit = await checkRateLimit(`inboxCloseReasons:${ctx.userId}`, CLOSE_REASON_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    return NextResponse.json({ reason: await updateCloseReason(tenantOf(ctx), id, await request.json().catch(() => null)) }, { headers: noStore });
  } catch (error) {
    return closeReasonError(error);
  }
}
