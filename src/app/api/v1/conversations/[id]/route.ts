// ============================================================
// GET /api/v1/conversations/{id} — read one conversation
// (scope: conversations:read). Account-scoped: a foreign id → 404.
// ============================================================

import { withApiLog } from '@/lib/api/request-log';
import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  CONVERSATION_SELECT,
  normalizeConversation,
} from '@/lib/inbox/conversations';
import { serializeConversation } from '@/lib/api/v1/conversations';
import { webhookSourceEnabled } from '@/lib/webhooks/events';
import { conversationSources, EMPTY_WEBHOOK_SOURCE } from '@/lib/webhooks/source';
import type { Conversation } from '@/types';

export const GET = withApiLog('/api/v1/conversations/:id', async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await requireApiKey(request, 'conversations:read');
    const { id } = await params;

    const { data, error } = await ctx.db
      .from('conversations')
      .select(CONVERSATION_SELECT)
      .eq('id', id)
      .eq('account_id', ctx.accountId)
      .maybeSingle();

    if (error) {
      console.error('[api/v1/conversations] read error:', error);
      return fail('internal', 'Failed to read conversation', 500);
    }
    if (!data) return fail('not_found', 'Conversation not found', 404);

    const conversation = normalizeConversation(data as Conversation);
    const source = webhookSourceEnabled()
      ? (await conversationSources(ctx.accountId, [conversation.id])).get(conversation.id) ?? EMPTY_WEBHOOK_SOURCE
      : undefined;
    return ok(serializeConversation(conversation, source));
  } catch (err) {
    return toApiErrorResponse(err);
  }
});
