// v1.1-f teammate collision: who else has a chat open or is typing in it.
// One row per member per chat (conversation_presence). The member is always the session user
// (own_write RLS policy: user_id = app_user_id()); every member of the workspace may read the rows
// (tenant_read), and only chats the caller may see (agent visibility and channel access,
// inbox-scope.ts) are answered or listed. Freshness uses the database clock. Names only leave the
// server: no user ids, emails or avatars. Nothing here logs names or conversation ids.
import { Prisma } from '@prisma/client';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { conversationVisibleSql } from './inbox-scope';
import { assertConversationVisible } from './labels';
import {
  BUSY_LIMIT,
  OTHERS_LIMIT,
  TYPING_FRESH_SECONDS,
  VIEWING_FRESH_SECONDS,
  type PresenceInput,
  type PresenceOther,
  type PresenceResponse,
} from './conversation-presence-shared';

type Member = TenantContext & { userId: string };

function member(ctx: TenantContext): Member {
  if (!ctx.userId) throw new Error('A member identity is required');
  return ctx as Member;
}

/**
 * Records the caller's beat for a chat ('viewing', 'typing', 'stopped') or removes it ('left'),
 * then answers who else is fresh on that chat and which visible chats another member has open.
 * conversationId null writes nothing and answers the busy list only. A chat the caller may not see
 * (unknown, another workspace, hidden) is LabelError not_found before any write.
 */
export async function beatConversationPresence(ctx: TenantContext, input: PresenceInput): Promise<PresenceResponse> {
  const me = member(ctx);
  const { conversationId, state } = input;
  return withTenant(me, async (tx) => {
    let others: PresenceOther[] = [];
    if (conversationId !== null) {
      await assertConversationVisible(tx, me.accountId, conversationId);
      if (state === 'left') {
        await tx.$executeRaw`DELETE FROM conversation_presence WHERE account_id=${me.accountId}::uuid
          AND conversation_id=${conversationId}::uuid AND user_id=${me.userId}::uuid`;
      } else {
        await tx.$executeRaw`INSERT INTO conversation_presence (account_id, conversation_id, user_id, last_seen_at, typing_at)
          VALUES (${me.accountId}::uuid, ${conversationId}::uuid, ${me.userId}::uuid, now(),
            CASE WHEN ${state}::text = 'typing' THEN now() END)
          ON CONFLICT (account_id, conversation_id, user_id) DO UPDATE SET last_seen_at = now(),
            typing_at = CASE ${state}::text WHEN 'typing' THEN now() WHEN 'stopped' THEN NULL
              ELSE conversation_presence.typing_at END`;
        others = await tx.$queryRaw<PresenceOther[]>(Prisma.sql`
          SELECT COALESCE(btrim(p.full_name), '') AS name,
            (cp.typing_at > now() - make_interval(secs => ${Prisma.raw(String(TYPING_FRESH_SECONDS))})) IS TRUE AS typing
          FROM conversation_presence cp
          JOIN account_memberships m ON m.account_id = cp.account_id AND m.user_id = cp.user_id
          LEFT JOIN profiles p ON p.user_id = cp.user_id
          WHERE cp.account_id=${me.accountId}::uuid AND cp.conversation_id=${conversationId}::uuid
            AND cp.user_id <> ${me.userId}::uuid
            AND cp.last_seen_at > now() - make_interval(secs => ${Prisma.raw(String(VIEWING_FRESH_SECONDS))})
          ORDER BY typing DESC, name
          LIMIT ${OTHERS_LIMIT}`);
      }
    }
    const busy = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT DISTINCT cp.conversation_id::text AS id FROM conversation_presence cp
      JOIN conversations c ON c.account_id = cp.account_id AND c.id = cp.conversation_id
      JOIN account_memberships m ON m.account_id = cp.account_id AND m.user_id = cp.user_id
      WHERE cp.account_id=${me.accountId}::uuid AND cp.user_id <> ${me.userId}::uuid
        AND cp.last_seen_at > now() - make_interval(secs => ${Prisma.raw(String(VIEWING_FRESH_SECONDS))})
        AND ${Prisma.raw(conversationVisibleSql('c'))}
      ORDER BY 1
      LIMIT ${BUSY_LIMIT}`);
    return {
      others: others.map((o) => ({ name: o.name, typing: o.typing === true })),
      busy: busy.map((row) => row.id),
    };
  });
}
