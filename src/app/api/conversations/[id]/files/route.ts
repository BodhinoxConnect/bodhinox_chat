// GET /api/conversations/{id}/files (any member; A01) — the photos, videos, documents and voice notes of one chat, newest first.
//   kind=image|video|document|audio, q= (file name, at most 100 characters), limit= (1..100, default 30), cursor= (next_cursor
//   of the previous page, asked with the same kind and q).
//   200 { files: [{ message_id, created_at, kind, name, caption, media_url, media_type, sender_type, deleted }], next_cursor };
//   400 invalid_request; 404 not_found while INBOX_CHAT_TOOLS_ENABLED is off, or for a chat the caller may not see.
//   Hidden and erased messages are left out.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { listChatFiles, parseChatFilesQuery } from '@/lib/inbox/chat-files';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`inbox:files:${ctx.userId}`, { limit: 120, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const query = parseChatFilesQuery(new URL(request.url).searchParams);
    if (!query) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers });
    return NextResponse.json(await listChatFiles(tenantOf(ctx), (await context.params).id, query), { headers });
  } catch (error) {
    return labelErrorResponse(error);
  }
}
