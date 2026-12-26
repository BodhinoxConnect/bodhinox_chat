// GET /api/inbox/muted (any member; A01) — the chats the caller muted and may still see: 200 { conversation_ids: string[] };
//   404 not_found while INBOX_CHAT_TOOLS_ENABLED is off. For the open tab's own desktop alert and sound, which the server
//   does not send. Mute and unmute through /api/conversations/{id}/mute.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { chatToolsEnabled } from '@/lib/inbox/chat-tools-flag';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { listMuted } from '@/lib/inbox/member-state';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  if (!chatToolsEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers });
  try {
    const ctx = await requireRole('viewer');
    return NextResponse.json({ conversation_ids: await listMuted(tenantOf(ctx)) }, { headers });
  } catch (error) {
    return labelErrorResponse(error);
  }
}
