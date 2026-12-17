// A tracked chat link gives its chats to one member or one team (v1.3-k). Worker only, inside applyInboundLifecycle's
// transaction and with the conversation locked. The same people qualify as for a routing rule; when nobody does, nothing
// is written and the routing rules run. Admins choose it per link, so it works in every auto_assign_mode.
import { Prisma } from '@prisma/client';

import type { TenantTransaction } from '@/lib/db/tenant';
import type { ConversationChannelRef } from '@/lib/inbox/channel-access';
import { eligibleForAssignTo, parseAssignTo, pickAssignee, type AssignTo } from '@/lib/inbox/routing';
import { chatSourceTrackingEnabled, LINK_ASSIGN_WINDOW_HOURS, type AssignMode } from './config';

export type LinkAssignTo = Exclude<AssignTo, { mode: 'round_robin' }>;

/** One member or one team, ids lower-cased; null for anything else. */
export function parseLinkAssignTo(value: unknown): LinkAssignTo | null {
  const parsed = parseAssignTo(value);
  return parsed && parsed.mode !== 'round_robin' ? parsed : null;
}

/** Only WhatsApp messages carry a link's code. */
export const linkMayAssign = (channel: string | null | undefined) => chatSourceTrackingEnabled() && channel === 'whatsapp';

interface LinkedChat { accountId: string; conversationId: string; messageId: string }

/** The conversation's newest link that may still assign it, in this phase (see assignFromChatLink). */
async function waitingLink(tx: TenantTransaction, { accountId, conversationId, messageId }: LinkedChat, phase: 'message' | 'routing') {
  const [came] = await tx.$queryRaw<{ id: string; link_id: string; assign_mode: AssignMode }[]>`
    SELECT a.id::text AS id, l.id::text AS link_id, l.assign_mode
    FROM chat_link_attributions a JOIN chat_links l ON l.account_id=a.account_id AND l.id=a.link_id
    WHERE a.account_id=${accountId}::uuid AND a.conversation_id=${conversationId}::uuid AND a.assign_handled_at IS NULL
      AND l.assign_to IS NOT NULL AND l.archived_at IS NULL
      AND ${phase === 'message' ? Prisma.sql`a.message_id=${messageId}::uuid AND l.assign_mode='always'`
        : Prisma.sql`a.created_at > now() - make_interval(hours => ${LINK_ASSIGN_WINDOW_HOURS}::int)`}
    ORDER BY a.created_at DESC, a.id DESC LIMIT 1`;
  return came ?? null;
}

/** Whether a link set to 'if_unassigned' may still assign this chat: the AI's delayed reply then goes first. */
export const linkLetsBotsFirst = async (tx: TenantTransaction, chat: LinkedChat) =>
  (await waitingLink(tx, chat, 'routing'))?.assign_mode === 'if_unassigned';

/**
 * The member this conversation's link gives it to, or null.
 *   message   the link named in this very message, when it is set to 'always'; also writes the assignment
 *   routing   nobody owns the chat and the bots are done: the newest link of the last LINK_ASSIGN_WINDOW_HOURS that has
 *             not assigned yet, in either mode; the caller writes the assignment
 * The pick, the team's turn and the handled mark commit or roll back together, so a repeated job changes nothing.
 */
export async function assignFromChatLink(tx: TenantTransaction, input: LinkedChat & { conversation: ConversationChannelRef; phase: 'message' | 'routing' }): Promise<string | null> {
  const { accountId, conversationId, conversation, phase } = input;
  if (!linkMayAssign(conversation.channel)) return null;
  const came = await waitingLink(tx, input, phase);
  if (!came) return null;
  // One chat at a time takes a team's turn. NO KEY: clicks on the link (a foreign key check) do not wait.
  const [link] = await tx.$queryRaw<{ assign_to: unknown; last: string | null }[]>`
    SELECT assign_to, round_robin_last_user_id::text AS last FROM chat_links
    WHERE account_id=${accountId}::uuid AND id=${came.link_id}::uuid AND archived_at IS NULL FOR NO KEY UPDATE`;
  const target = parseLinkAssignTo(link?.assign_to);
  if (!target) return null;
  const { assignTo, eligible } = await eligibleForAssignTo(tx, accountId, target, conversation);
  const member = pickAssignee(assignTo, eligible, link.last);
  if (!member) return null;
  if (phase === 'message')
    await tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${member}::uuid
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND assigned_agent_id IS DISTINCT FROM ${member}::uuid`;
  if (assignTo.mode === 'round_robin')
    await tx.$executeRaw`UPDATE chat_links SET round_robin_last_user_id=${member}::uuid
      WHERE account_id=${accountId}::uuid AND id=${came.link_id}::uuid`;
  await tx.$executeRaw`UPDATE chat_link_attributions SET assign_handled_at=now(), assigned_user_id=${member}::uuid
    WHERE account_id=${accountId}::uuid AND id=${came.id}::uuid`;
  return member;
}
