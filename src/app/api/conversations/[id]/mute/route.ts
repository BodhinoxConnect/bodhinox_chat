// PUT / DELETE /api/conversations/{id}/mute (any member; A01): mute or unmute the chat for the caller only. A muted chat
// raises no new-message alerts for them (in app, email, push); mentions, assignments and calls still arrive. Many chats
// at once: POST /api/inbox/conversations/bulk with { type: 'mute' | 'unmute' }.
// 200 { ok: true } (idempotent). 404 { error: 'not_found' } while INBOX_CHAT_TOOLS_ENABLED is off (before any other work),
// for another workspace's id, and for a chat hidden from the caller by agent visibility or channel access. Personal: the
// member is the session user, never an input. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { setMemberState } from '@/lib/inbox/member-state';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };

async function write(context: Context, on: boolean) {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  try {
    const ctx = await requireRole('viewer');
    const { id } = await context.params;
    const limit = await checkRateLimit(`inbox:mute:${ctx.userId}`, { limit: 120, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    await setMemberState(tenantOf(ctx), id, 'muted_at', on);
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
