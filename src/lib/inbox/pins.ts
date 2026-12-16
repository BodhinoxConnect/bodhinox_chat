// Inbox P1.2 (owner decision D1): chats a member pinned to the top of their inbox.
// Personal, like favourites: the own_read/own_write RLS policies scope
// conversation_pins to (account_id, user_id = app_user_id()), and the explicit
// user_id filters below repeat that. Only conversations the member may see
// (agent visibility and channel access, inbox-scope.ts) can be pinned or are
// listed. At most PIN_LIMIT pins the member can see, counted under a per-member
// transaction lock so two concurrent pins cannot both take the last place.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisibleSql } from './inbox-scope';
import { assertConversationVisible, LabelError } from './labels';

export const PIN_LIMIT = 10;

export interface ConversationPin {
  conversation_id: string;
  pinned_at: string;
}

type Member = TenantContext & { userId: string };

function member(ctx: TenantContext): Member {
  if (!ctx.userId) throw new Error('A member identity is required');
  return ctx as Member;
}

/** The member's pins on conversations they may still see, newest first. */
export async function listPins(ctx: TenantContext): Promise<ConversationPin[]> {
  const me = member(ctx);
  const rows = await withTenant(me, (tx) => tx.$queryRaw<{ conversation_id: string; pinned_at: Date }[]>(Prisma.sql`
    SELECT p.conversation_id::text AS conversation_id, p.pinned_at FROM conversation_pins p
    JOIN conversations c ON c.account_id = p.account_id AND c.id = p.conversation_id
    WHERE p.account_id=${me.accountId}::uuid AND p.user_id=${me.userId}::uuid
      AND ${Prisma.raw(conversationVisibleSql('c'))}
    ORDER BY p.pinned_at DESC, p.conversation_id`));
  return rows.map((row) => ({ conversation_id: row.conversation_id, pinned_at: row.pinned_at.toISOString() }));
}

/**
 * Pins (`pinned`) or unpins a conversation for the member; idempotent (a re-pin keeps
 * its first time). A conversation the member may not see is 404; a new pin past
 * PIN_LIMIT visible pins is 409 pin_limit.
 */
export async function setPin(ctx: TenantContext, conversationId: string, pinned: boolean): Promise<void> {
  const me = member(ctx);
  await withTenant(me, async (tx) => {
    await assertConversationVisible(tx, me.accountId, conversationId);
    if (!pinned) {
      await tx.$executeRaw`DELETE FROM conversation_pins WHERE account_id=${me.accountId}::uuid
        AND user_id=${me.userId}::uuid AND conversation_id=${conversationId}::uuid`;
      return;
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`conversation_pins:${me.accountId}:${me.userId}`}, 0))`;
    const [state] = await tx.$queryRaw<{ pinned: boolean; visible: number }[]>(Prisma.sql`
      SELECT bool_or(p.conversation_id = ${conversationId}::uuid) IS TRUE AS pinned,
        count(*) FILTER (WHERE ${Prisma.raw(conversationVisibleSql('c'))})::int AS visible
      FROM conversation_pins p JOIN conversations c ON c.account_id = p.account_id AND c.id = p.conversation_id
      WHERE p.account_id=${me.accountId}::uuid AND p.user_id=${me.userId}::uuid`);
    if (state?.pinned) return;
    if ((state?.visible ?? 0) >= PIN_LIMIT) throw new LabelError('pin_limit', 409);
    await tx.$executeRaw`INSERT INTO conversation_pins(account_id,user_id,conversation_id)
      VALUES(${me.accountId}::uuid,${me.userId}::uuid,${conversationId}::uuid) ON CONFLICT DO NOTHING`;
  });
}
