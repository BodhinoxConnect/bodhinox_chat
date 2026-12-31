// The workspace's closing reasons (A04, 229; src/lib/inbox/close-reasons.ts). 404 not_available while INBOX_CLOSE_TOOLS_ENABLED is off.
// GET  (any member): 200 { mode: off | ask | compulsory, reasons: { id, name, position, archived }[] }, active ones first, in order.
// POST (admins and owners) { name }: 201 { reason }; 400 invalid_name; 409 name_taken (archived ones too) | limit (20 active).
// PUT  (admins and owners) { ids }, every active reason exactly once: 200 { reasons }; 400 invalid_order.
// The mode is changed with the other inbox settings. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { CLOSE_REASON_WRITE_LIMIT, createCloseReason, listCloseReasons, reorderCloseReasons } from '@/lib/inbox/close-reasons';
import { closeReasonError, closeToolsOff, noStore } from '@/lib/inbox/close-reasons-http';
import { closeToolsEnabled } from '@/lib/inbox/resolve-flags';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    if (!closeToolsEnabled()) return closeToolsOff();
    return NextResponse.json(await listCloseReasons(tenantOf(ctx)), { headers: noStore });
  } catch (error) {
    return closeReasonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!closeToolsEnabled()) return closeToolsOff();
    const limit = await checkRateLimit(`inboxCloseReasons:${ctx.userId}`, CLOSE_REASON_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const reason = await createCloseReason(tenantOf(ctx), await request.json().catch(() => null));
    return NextResponse.json({ reason }, { status: 201, headers: noStore });
  } catch (error) {
    return closeReasonError(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!closeToolsEnabled()) return closeToolsOff();
    const limit = await checkRateLimit(`inboxCloseReasons:${ctx.userId}`, CLOSE_REASON_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const reasons = await reorderCloseReasons(tenantOf(ctx), await request.json().catch(() => null));
    return NextResponse.json({ reasons }, { headers: noStore });
  } catch (error) {
    return closeReasonError(error);
  }
}
