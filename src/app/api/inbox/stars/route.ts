// GET /api/inbox/stars (any member; A01) — the caller's starred messages, newest star first.
//   conversation_id=<uuid> (only that chat), limit= (1..100, default 50), cursor= (next_cursor of the previous page).
//   200 { messages: [{ message_id, conversation_id, starred_at, created_at, sender_type, content_type, text, deleted, channel,
//   contact_name }], next_cursor }; 400 invalid_request; 404 not_found while INBOX_CHAT_TOOLS_ENABLED is off, or for a chat
//   the caller may not see. Hidden and erased messages, and chats they may not see, are left out.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { listStars, parseStarsQuery } from '@/lib/inbox/stars';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('viewer');
    const query = parseStarsQuery(new URL(request.url).searchParams);
    if (!query) return NextResponse.json({ error: 'invalid_request' }, { status: 400, headers });
    return NextResponse.json(await listStars(tenantOf(ctx), query), { headers });
  } catch (error) {
    return labelErrorResponse(error);
  }
}
