// POST /api/conversations/{id}/resolve — a member resolves one chat (agent and above). v3.0-a.
//   Body (A04, read only while INBOX_CLOSE_TOOLS_ENABLED is on; may be absent): { close_reason_id?: uuid | null }.
//   Closes it like the inbox always did, then, as far as RESOLVE_HANDBACK_ENABLED, RESOLVE_SUMMARY_ENABLED and the
//   workspace's settings allow, gives it back to the bot (this sends nothing; the bot answers from the next
//   customer message on, and a sequence or flow the pause was holding goes on) and queues the AI summary note.
//   200 { status: 'closed', changed, handed_back, assigned_agent_id, bot_paused, summary_queued }; an already resolved
//   chat: changed false and nothing else happens. 401; 403 forbidden (viewer, or a failed Origin/CSRF check);
//   400 invalid_close_reason (unknown, archived or another workspace's); 409 close_reason_required (compulsory and missing;
//   the chat stays open). 404 not_available while all three switches are off, not_found for another workspace's or a hidden
//   chat; 429.
//   Origin/CSRF is checked here as well as in src/proxy.ts.

import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { withTenant } from '@/lib/db/tenant';
import { checkCloseReason, CloseReasonError } from '@/lib/inbox/close-reasons';
import { ConversationActionError, resolveWithFollowUps } from '@/lib/inbox/conversation-actions';
import { closeToolsEnabled, resolveHandbackEnabled, resolveSummaryEnabled } from '@/lib/inbox/resolve-flags';
import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

type Context = { params: Promise<{ id: string }> };
const NO_STORE = { 'Cache-Control': 'private, no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request, context: Context) {
  const closeTools = closeToolsEnabled();
  if (!resolveHandbackEnabled() && !resolveSummaryEnabled() && !closeTools)
    return NextResponse.json({ error: 'Not found', code: 'not_available' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'agent'))
      return NextResponse.json({ error: 'forbidden', code: 'forbidden' }, { status: 403, headers: NO_STORE });
    const limit = await checkRateLimit(`conversationResolve:${session.userId}`, { limit: 120, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    if (!UUID.test(id)) throw new ConversationActionError('not_found', 404);
    const accountId = session.accountId;
    const body = closeTools ? ((await request.json().catch(() => null)) as { close_reason_id?: unknown } | null) : null;
    const answer = await withTenant({ accountId, userId: session.userId, role: session.role }, async (tx) => {
      const visible = await tx.$queryRaw<{ id: string }[]>`SELECT conversations.id::text AS id FROM conversations
        WHERE conversations.id=${id}::uuid AND conversations.account_id=${accountId}::uuid AND ${conversationVisible('conversations')}`;
      if (!visible[0]) throw new ConversationActionError('not_found', 404);
      const result = await resolveWithFollowUps(tx, accountId, [id], { bulk: false, closeReasonId: await checkCloseReason(tx, accountId, body?.close_reason_id) });
      const [row] = await tx.$queryRaw<{ assigned_agent_id: string | null; bot_paused: boolean }[]>`
        SELECT assigned_agent_id::text AS assigned_agent_id, bot_paused FROM conversations
        WHERE id=${id}::uuid AND account_id=${accountId}::uuid`;
      return {
        status: 'closed',
        changed: result.changed.length === 1,
        handed_back: result.handedBack.length === 1,
        assigned_agent_id: row?.assigned_agent_id ?? null,
        bot_paused: row?.bot_paused === true,
        summary_queued: result.summaryQueued === 1,
      };
    });
    return NextResponse.json(answer, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ConversationActionError || error instanceof CloseReasonError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
