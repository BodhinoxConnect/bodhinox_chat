// POST /api/conversations/{id}/archive — { archived: boolean } (agent and above). v3.0-a.
//   true puts a resolved chat in the Archived view and in no other, until it is reopened (a new customer message does
//   that); false takes it out. Status, assignee and pause stay as they are. Audited as inbox.archive / inbox.unarchive.
//   200 { archived, archived_at }; 400 invalid_request; 401; 403 forbidden (viewer, or a failed Origin/CSRF check);
//   404 not_available while INBOX_ARCHIVE_ENABLED is off, not_found for another workspace's or a hidden chat;
//   409 not_resolved (only a resolved chat can be archived), spam_chat (a spam chat stays in Spam); 429.
//   Origin/CSRF is checked here as well as in src/proxy.ts.

import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { withTenant } from '@/lib/db/tenant';
import { ConversationActionError, archiveConversations } from '@/lib/inbox/conversation-actions';
import { archivedSql, inboxArchiveEnabled } from '@/lib/inbox/resolve-flags';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request, context: Context) {
  if (!inboxArchiveEnabled())
    return NextResponse.json({ error: 'Not found', code: 'not_available' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'agent'))
      return NextResponse.json({ error: 'forbidden', code: 'forbidden' }, { status: 403, headers: NO_STORE });
    const limit = await checkRateLimit(`conversationArchive:${session.userId}`, { limit: 120, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    if (!UUID.test(id)) throw new ConversationActionError('not_found', 404);
    const body = (await request.json().catch(() => null)) as { archived?: unknown } | null;
    if (typeof body?.archived !== 'boolean') throw new ConversationActionError('invalid_request', 400);
    const archived = body.archived;
    const accountId = session.accountId;
    const answer = await withTenant({ accountId, userId: session.userId, role: session.role }, async (tx) => {
      const [chat] = await tx.$queryRaw<{ status: string; spam: boolean }[]>`SELECT conversations.status,
          conversations.spam_at IS NOT NULL AS spam FROM conversations
        WHERE conversations.id=${id}::uuid AND conversations.account_id=${accountId}::uuid AND ${conversationVisible('conversations')}
        FOR UPDATE`;
      if (!chat) throw new ConversationActionError('not_found', 404);
      if (archived && chat.status !== 'closed') throw new ConversationActionError('not_resolved', 409);
      if (archived && chat.spam && spamProtectionEnabled()) throw new ConversationActionError('spam_chat', 409);
      const changed = await archiveConversations(tx, accountId, [id], archived);
      if (changed.length)
        await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, resource_id, metadata)
          VALUES(${accountId}::uuid, ${session.userId}::uuid, ${archived ? 'inbox.archive' : 'inbox.unarchive'}, ${id}, '{}'::jsonb)`;
      const [row] = await tx.$queryRaw<{ archived: boolean; archived_at: Date | null }[]>`
        SELECT ${archivedSql('conversations')} AS archived, archived_at FROM conversations
        WHERE id=${id}::uuid AND account_id=${accountId}::uuid`;
      return { archived: row?.archived === true, archived_at: row?.archived_at?.toISOString() ?? null };
    });
    return NextResponse.json(answer, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ConversationActionError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
