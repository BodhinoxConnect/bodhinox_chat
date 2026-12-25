// PUT    /api/conversations/{id}/pin (any member) — pins the chat to the top of the caller's
//   inbox: 200 { ok: true } (idempotent; a re-pin keeps its first time); 409 { error: 'pin_limit' }
//   when the caller already has 10 pins they can see.
// DELETE /api/conversations/{id}/pin (any member) — unpins it: 200 { ok: true } (idempotent).
// Pins are personal (owner decision D1): the member is the session user, never an input.
// Another workspace's id, or a conversation hidden from the caller by agent visibility or
// channel access, is 404. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { LABEL_WRITE_LIMIT, labelErrorResponse } from '@/lib/inbox/labels';
import { setPin } from '@/lib/inbox/pins';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };

async function write(context: Context, pinned: boolean) {
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    const limit = await checkRateLimit(`inbox:pins:${ctx.userId}`, LABEL_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    await setPin(tenantOf(ctx), id, pinned);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return labelErrorResponse(error);
  }
}

export function PUT(_request: Request, context: Context) {
  return write(context, true);
}

export function DELETE(_request: Request, context: Context) {
  return write(context, false);
}
