// GET /api/conversations/{id}/chat-link (v1.3-j): every member, viewers included. The tracked link this conversation
// came from, for the inbox badge: 200 { source: { name, created_at } | null }; 404 when the conversation is not
// visible or the switch is off.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole } from '@/lib/auth/account';
import { conversationChatSource } from '@/lib/chat-links/attribute';
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config';
import { linkError, linkNotFound, noStore } from '@/lib/chat-links/http';
import { ConversationNotFoundError } from '@/lib/meta-ads/conversation-referral';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!chatSourceTrackingEnabled()) return linkNotFound();
  try {
    const ctx = await requireRole('viewer');
    const source = await conversationChatSource(tenantOf(ctx), (await params).id);
    return NextResponse.json({ source: source && { name: source.name, created_at: source.createdAt } }, { headers: noStore });
  } catch (error) {
    return error instanceof ConversationNotFoundError ? linkNotFound() : linkError(error);
  }
}
