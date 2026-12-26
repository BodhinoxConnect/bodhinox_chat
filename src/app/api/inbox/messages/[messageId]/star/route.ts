// PUT / DELETE /api/inbox/messages/{messageId}/star (any member; A01): star or unstar a message for the caller only.
// 200 { ok: true } (idempotent; a repeated star keeps its first time). 404 { error: 'not_found' } while
// INBOX_CHAT_TOOLS_ENABLED is off (before any other work), for another workspace's id, for a message in a chat the caller
// may not see, and for a message that is hidden from the team or erased. List: GET /api/inbox/stars.
// CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { LABEL_WRITE_LIMIT, labelErrorResponse } from '@/lib/inbox/labels';
import { setStar } from '@/lib/inbox/stars';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ messageId: string }> };

async function write(context: Context, starred: boolean) {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  try {
    const ctx = await requireRole('viewer');
    const { messageId } = await context.params;
    const limit = await checkRateLimit(`inbox:stars:${ctx.userId}`, LABEL_WRITE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    await setStar(tenantOf(ctx), messageId, starred);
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
