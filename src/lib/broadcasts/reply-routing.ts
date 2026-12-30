// Backlog 71: a campaign gives the chats of the people who reply to one member or one team. Worker only, except
// assertReplyTarget. The same people qualify as for a tracked chat link (lib/chat-links/assign) or a routing rule.
//
// The first reply is saved with the person (broadcast_recipients.reply_message_id) by saveCampaignReply, which gets the person
// from markBroadcastReply (lib/whatsapp/inbound-actions): that function alone decides which number sent the campaign and
// whether 72 hours have passed. Everything here only reads the saved reply, so a repeated job decides the same.
//   direct      giveDirectly gives the chat before any flow, rule or AI runs
//   bots_first  applyInboundLifecycle gives it once the bots are done, before the routing rules
// reply_handled_at closes the reply: the campaign has one turn. Nobody available then means the bots and the rules, as usual.
import { Prisma } from '@prisma/client';

import { parseLinkAssignTo } from '@/lib/chat-links/assign';
import { LINK_ASSIGN_WINDOW_HOURS } from '@/lib/chat-links/config';
import { ownerFromAssignment } from '@/lib/contacts/owner-auto';
import { dataError } from '@/lib/data/errors';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { limitWaitRun } from '@/lib/flows/limit-wait';
import type { ConversationChannelRef } from '@/lib/inbox/channel-access';
import { eligibleForAssignTo, eligibleMembers, lockWorkload, pickAssignee } from '@/lib/inbox/routing';
import { teamExists } from '@/lib/teams/teams';
import { campaignReplyRoutingEnabled, type ReplyAssignTo, type ReplyMode } from './reply-routing-flag';

interface Chat { accountId: string; contactId: string; conversationId: string }

/** Only a WhatsApp chat gets campaign replies here. */
export const campaignMayAssign = (channel: string | null | undefined) => campaignReplyRoutingEnabled() && channel === 'whatsapp';

/** An owner, admin or agent of this workspace, or one of its teams. */
export async function assertReplyTarget(tx: TenantTransaction, accountId: string, target: ReplyAssignTo): Promise<boolean> {
  return target.mode === 'team' ? teamExists(tx, accountId, target.team_id)
    : (await eligibleMembers(tx, accountId, [target.user_id])).size > 0;
}

/** Whether this message was saved as a reply before (a repeated job), and if so whether the campaign may give the chat. */
export async function savedCampaignReply(input: { accountId: string; contactId: string; messageId: string }): Promise<{ mayAssign: boolean } | null> {
  return withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => {
    const [saved] = await tx.$queryRaw<{ may_assign: boolean }[]>`
      SELECT reply_handled_at IS DISTINCT FROM replied_at AS may_assign FROM broadcast_recipients
      WHERE account_id=${input.accountId}::uuid AND contact_id=${input.contactId}::uuid AND reply_message_id=${input.messageId}::uuid LIMIT 1`;
    return saved ? { mayAssign: saved.may_assign } : null;
  }, getWorkerPrisma());
}

/**
 * Marks the person as replied, with the message. False when another message did so first, or this message counted already. `mayAssign` false: a newer campaign
 * already had its reply, so this one only counts; it is closed at once (reply_handled_at = replied_at).
 */
export async function saveCampaignReply(input: { accountId: string; contactId: string; recipientId: string; messageId: string; mayAssign: boolean }): Promise<boolean> {
  return withTenant({ accountId: input.accountId, role: 'owner' }, async (tx) => (await tx.$executeRaw`
    UPDATE broadcast_recipients SET status='replied', replied_at=now(), reply_message_id=${input.messageId}::uuid,
      reply_handled_at=CASE WHEN ${input.mayAssign}::boolean THEN NULL ELSE now() END
    WHERE account_id=${input.accountId}::uuid AND id=${input.recipientId}::uuid AND status IN ('sent','delivered','read')
      AND NOT EXISTS(SELECT 1 FROM broadcast_recipients o WHERE o.account_id=${input.accountId}::uuid AND o.contact_id=${input.contactId}::uuid
        AND o.reply_message_id=${input.messageId}::uuid)`) > 0, getWorkerPrisma());
}

/** The saved replies of this chat (`broadcast_recipients r`, `broadcasts b`) whose campaign may still give it; the bounds keep it on the contact's index. */
const waiting = ({ accountId, contactId, conversationId }: Chat) => Prisma.sql`
  r.account_id=${accountId}::uuid AND r.contact_id=${contactId}::uuid AND r.sent_at > now() - interval '7 days'
  AND r.reply_message_id IS NOT NULL AND r.reply_handled_at IS NULL AND r.replied_at > now() - make_interval(hours => ${LINK_ASSIGN_WINDOW_HOURS}::int)
  AND b.account_id=r.account_id AND b.id=r.broadcast_id AND b.reply_assign_to IS NOT NULL
  AND EXISTS(SELECT 1 FROM messages m WHERE m.account_id=r.account_id AND m.id=r.reply_message_id AND m.conversation_id=${conversationId}::uuid)`;

/** Whether a campaign set to "bots first" may still give this chat: the AI's delayed answer then goes first. */
export async function campaignLetsBotsFirst(tx: TenantTransaction, chat: Chat): Promise<boolean> {
  const [reply] = await tx.$queryRaw<{ mode: ReplyMode }[]>`SELECT b.reply_mode AS mode FROM broadcast_recipients r, broadcasts b
    WHERE ${waiting(chat)} ORDER BY r.replied_at DESC LIMIT 1`;
  return reply?.mode === 'bots_first';
}

/** The campaign's one turn: closes the chat's saved replies and returns the newest one's campaign, or null. With the conversation locked. */
export async function claimCampaignReply(tx: TenantTransaction, chat: Chat): Promise<string | null> {
  const closed = await tx.$queryRaw<{ broadcast_id: string; replied_at: Date }[]>`UPDATE broadcast_recipients r SET reply_handled_at=clock_timestamp()
    FROM broadcasts b WHERE ${waiting(chat)} RETURNING r.broadcast_id::text AS broadcast_id, r.replied_at`;
  return closed.sort((a, b) => b.replied_at.getTime() - a.replied_at.getTime())[0]?.broadcast_id ?? null;
}

/** The first reply starts nothing (STOP, Spam): the campaign's turn is over and nobody gets the chat. Repeatable. */
export async function closeCampaignReply(chat: Chat): Promise<void> {
  await withTenant({ accountId: chat.accountId, role: 'owner' }, (tx) => claimCampaignReply(tx, chat), getWorkerPrisma());
}

/** The member who gets the chat now, or null when nobody can. The caller writes the assignment in the same savepoint. */
export async function pickForCampaign(tx: TenantTransaction, accountId: string, broadcastId: string, conversation: ConversationChannelRef): Promise<string | null> {
  // One pick at a time, before anyone's open chats are counted: replies arriving together never pass a member's chat limit.
  // The row is the team's turn. The second lock also covers other campaigns and rules set to "fewest open chats"; it comes
  // after the row, so a campaign whose row is busy (Cancel remaining) does not hold up the others.
  const [campaign] = await tx.$queryRaw<{ assign_to: unknown; last: string | null }[]>`SELECT reply_assign_to AS assign_to,
      reply_last_user_id::text AS last FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid FOR NO KEY UPDATE`;
  await lockWorkload(tx, accountId);
  const target = parseLinkAssignTo(campaign?.assign_to);
  if (!target) return null;
  const { assignTo, eligible } = await eligibleForAssignTo(tx, accountId, target, conversation);
  const member = pickAssignee(assignTo, eligible, campaign.last);
  if (member && assignTo.mode === 'round_robin') await tx.$executeRaw`UPDATE broadcasts SET reply_last_user_id=${member}::uuid WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`;
  return member;
}

/**
 * "Directly": gives the chat of this first reply before the bots run. True when no flow, rule or AI may answer the message:
 * a person has the chat, now or already. False leaves everything to the usual order: the campaign is not set to "directly",
 * a flow or a rule is waiting for this answer or made for this button (the campaign gets its turn after it), or nobody can take the chat.
 */
export async function giveDirectly(chat: Chat & { messageId: string; /** The button or list row tapped. */ replyId?: string | null }): Promise<boolean> {
  const { accountId, contactId, conversationId, messageId } = chat;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<{ status: string; owner: string | null; channel: string; whatsapp_config_id: string | null; spam_at: Date | null }[]>`
      SELECT status, assigned_agent_id::text AS owner, channel, whatsapp_config_id::text AS whatsapp_config_id, spam_at FROM conversations
      WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
    if (!row || row.status === 'closed' || row.spam_at || !campaignMayAssign(row.channel)) return false;
    const [reply] = await tx.$queryRaw<{ broadcast_id: string; handled: boolean; running: boolean }[]>`
      SELECT r.broadcast_id::text AS broadcast_id, r.reply_handled_at IS NOT NULL AS handled,
        (EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=${accountId}::uuid AND r.conversation_id=${conversationId}::uuid
            AND r.status='active' AND r.run_kind<>'event' AND NOT ${limitWaitRun})
          OR EXISTS(SELECT 1 FROM automation_pending_executions p JOIN automations a ON a.account_id=p.account_id AND a.id=p.automation_id
            WHERE p.account_id=${accountId}::uuid AND p.contact_id=${contactId}::uuid AND p.status='awaiting_reply' AND p.run_at > now() AND a.is_active
              AND COALESCE(a.channel,'whatsapp')='whatsapp')
          OR EXISTS(SELECT 1 FROM automations a WHERE a.account_id=${accountId}::uuid AND a.is_active AND a.trigger_type='interactive_reply'
            AND COALESCE(a.channel,'whatsapp')='whatsapp' AND a.trigger_config->'reply_ids' @> to_jsonb(${chat.replyId ?? null}::text))) AS running
      FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      WHERE r.account_id=${accountId}::uuid AND r.contact_id=${contactId}::uuid AND r.reply_message_id=${messageId}::uuid
        AND b.reply_mode='direct' LIMIT 1`;
    if (!reply) return false;
    // A repeated job: given to somebody then, so the bots stay silent; nobody could take it then, so they do not.
    if (reply.handled) return row.owner !== null;
    if (reply.running) return false;
    if (!await claimCampaignReply(tx, chat)) return false;
    if (row.owner) return true;
    await tx.$executeRaw`SAVEPOINT campaign_reply`;
    try {
      const member = await pickForCampaign(tx, accountId, reply.broadcast_id,
        { channel: 'whatsapp', whatsapp_config_id: row.whatsapp_config_id, instagram_account_id: null, messenger_page_id: null });
      if (member) await tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${member}::uuid
        WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
      await tx.$executeRaw`RELEASE SAVEPOINT campaign_reply`;
      if (member) await ownerFromAssignment(tx, { accountId }, [conversationId], member);
      return member !== null;
    } catch (error) {
      // The member lost access to the number a moment ago (the assignee trigger refuses): as if nobody could take it.
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT campaign_reply`;
      if (dataError(error).code !== '42501') throw error;
      return false;
    }
  }, getWorkerPrisma());
}
