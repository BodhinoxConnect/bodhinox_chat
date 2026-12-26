// POST /api/conversations/{id}/erase (admins and owners, never a custom role; A01 225)
//   Body { action: 'clear' | 'delete' }. "Clear messages" removes every message of the chat so far, "Delete chat" also
//   the chat, for good. The request is audited and queued (src/lib/inbox/chat-delete-job.ts) before answering; the
//   worker does the work. 202 { queued: true }; 400 invalid_request; 401; 403 forbidden; 404 not_found (also while
//   INBOX_CHAT_DELETE_ENABLED is off, before any other work); 409 chat_busy (a contact merge is moving the chat); 429.
import { NextResponse } from 'next/server';
import { NO_STORE, UUID } from '@/lib/ai/assist/http';
import { toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { chatDeleteEnabled, isChatDeleteAction } from '@/lib/inbox/chat-delete';
import { ChatBusyError } from '@/lib/inbox/chat-delete-guard';
import { requestChatDelete } from '@/lib/inbox/chat-delete-job';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const answer = (status: number, body: Record<string, unknown>) => NextResponse.json(body, { status, headers: NO_STORE });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!chatDeleteEnabled()) return answer(404, { error: 'not_found' });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    // A custom role with Manage in chats works as an admin here (session.ts); it never gets this.
    if (session.customRole || !hasMinRole(session.role, 'admin')) return answer(403, { error: 'forbidden' });
    const limit = await checkRateLimit(`chatDelete:${session.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const body = await request.json().catch(() => null) as { action?: unknown } | null;
    if (!UUID.test(id) || !isChatDeleteAction(body?.action)) return answer(400, { error: 'invalid_request' });
    const queued = await requestChatDelete({ accountId: session.accountId, userId: session.userId, role: session.role }, id, body.action);
    return queued ? answer(202, { queued: true }) : answer(404, { error: 'not_found' });
  } catch (error) {
    if (error instanceof ChatBusyError) return answer(error.status, { error: error.code });
    return toErrorResponse(error);
  }
}
