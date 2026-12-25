// A01: what a member set on a chat for themselves (conversation_member_state): muted, and marked unread. Personal, like
// pins: the own_read/own_write RLS policies scope the table to (account_id, user_id = app_user_id()), and the explicit
// user_id filters below repeat that. Only chats the member may see (agent visibility and channel access, inbox-scope.ts)
// can be changed or are listed. The team's unread_count is never touched here. Everything is behind chatToolsEnabled().
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { chatToolsEnabled } from './chat-tools-flag';
import { assertConversationVisible } from './labels';
import { conversationVisible } from './visibility-sql';

export type MemberStateField = 'muted_at' | 'unread_marked_at';

type Member = TenantContext & { userId: string };

function member(ctx: TenantContext): Member {
  if (!ctx.userId) throw new Error('A member identity is required');
  return ctx as Member;
}

/**
 * Sets (`on`) or clears one field for the member on many chats, in the caller's transaction. Chats the member may not see
 * are left alone. Returns the ids that changed; setting what is already set keeps its first time.
 */
export async function changeMemberState(
  tx: TenantTransaction, ctx: TenantContext, ids: readonly string[], field: MemberStateField, on: boolean,
): Promise<string[]> {
  const me = member(ctx);
  if (!ids.length) return [];
  const column = Prisma.raw(field === 'muted_at' ? 'muted_at' : 'unread_marked_at');
  const rows = on
    ? await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        INSERT INTO conversation_member_state AS s (account_id,user_id,conversation_id,${column})
        SELECT c.account_id, ${me.userId}::uuid, c.id, now() FROM conversations c
          WHERE c.account_id=${me.accountId}::uuid AND c.id = ANY(${[...ids]}::uuid[]) AND ${conversationVisible('c')}
          ORDER BY c.id
        ON CONFLICT (account_id,user_id,conversation_id) DO UPDATE SET ${column}=now() WHERE s.${column} IS NULL
        RETURNING conversation_id::text AS id`)
    : await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
        UPDATE conversation_member_state SET ${column}=NULL
        WHERE account_id=${me.accountId}::uuid AND user_id=${me.userId}::uuid
          AND conversation_id = ANY(${[...ids]}::uuid[]) AND ${column} IS NOT NULL
        RETURNING conversation_id::text AS id`);
  return rows.map((row) => row.id);
}

/** One chat; idempotent. A chat the member may not see is 404 (LabelError not_found). */
export async function setMemberState(ctx: TenantContext, conversationId: string, field: MemberStateField, on: boolean): Promise<void> {
  const me = member(ctx);
  await withTenant(me, async (tx) => {
    await assertConversationVisible(tx, me.accountId, conversationId);
    await changeMemberState(tx, me, [conversationId], field, on);
  });
}

/** The chats the member muted and may still see. */
export async function listMuted(ctx: TenantContext): Promise<string[]> {
  const me = member(ctx);
  const rows = await withTenant(me, (tx) => tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT s.conversation_id::text AS id FROM conversation_member_state s
    JOIN conversations c ON c.account_id = s.account_id AND c.id = s.conversation_id
    WHERE s.account_id=${me.accountId}::uuid AND s.user_id=${me.userId}::uuid AND s.muted_at IS NOT NULL
      AND ${conversationVisible('c')}
    ORDER BY s.muted_at DESC, s.conversation_id`));
  return rows.map((row) => row.id);
}

/**
 * The member opened the chats or marked them read: their own unread mark goes too. For the paths that already mark a chat
 * read, in the same transaction; the member is the session's (app_user_id()). Does nothing while the switch is off.
 */
export async function clearUnreadForMe(tx: TenantTransaction, accountId: string, ids: readonly string[]): Promise<void> {
  if (!chatToolsEnabled() || !ids.length) return;
  await tx.$executeRaw`UPDATE conversation_member_state SET unread_marked_at=NULL
    WHERE account_id=${accountId}::uuid AND user_id=app_user_id()
      AND conversation_id = ANY(${[...ids]}::uuid[]) AND unread_marked_at IS NOT NULL`;
}

const has = (column: MemberStateField) => `EXISTS (SELECT 1 FROM conversation_member_state cms
  WHERE cms.account_id = c.account_id AND cms.user_id = app_user_id() AND cms.conversation_id = c.id AND cms.${column} IS NOT NULL)`;
/** The member of this transaction marked the chat (`c`) unread for themselves. */
export const UNREAD_FOR_ME = Prisma.raw(has('unread_marked_at'));
/** The two per-member columns of a chat list row (`c` is the conversation), for the member of this transaction. */
export const MEMBER_STATE_COLUMNS = Prisma.raw(`${has('muted_at')} AS muted, ${has('unread_marked_at')} AS unread_for_me`);
