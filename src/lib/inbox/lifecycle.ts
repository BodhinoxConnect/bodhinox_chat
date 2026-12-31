import { Prisma } from '@prisma/client';

import { dataError } from '@/lib/data/errors';
import { campaignLetsBotsFirst, campaignMayAssign, claimCampaignReply, pickForCampaign } from '@/lib/broadcasts/reply-routing';
import { assignFromChatLink, linkLetsBotsFirst, linkMayAssign } from '@/lib/chat-links/assign';
import { voiceRepliesEnabled } from '@/lib/ai/voice-flag';
import { usableTranscript } from '@/lib/ai/voice-note';
import { withoutRef } from '@/lib/chat-links/ref';
import { consentKeyword, quickReplyOptOut } from '@/lib/contacts/consent';
import { parseResubscribeButtonId, readWhatsAppConsentSettings, whatsappConsentSettingsEnabled } from '@/lib/contacts/consent-settings';
import { ownerFromAssignment } from '@/lib/contacts/owner-auto';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { limitWaitRun } from '@/lib/flows/limit-wait';
import { errorCode } from '@/lib/ops/error-scrub';
import { notHolding } from './holding-mark';
import { isOpen, workingHoursV2Enabled } from './hours';
import { conversationChannelOf } from './inbox-scope';
import { readInboxSettings } from './inbox-settings';
import { readyContactOwner, routedContactOwner } from './owner-route';
import { leadRoutingEnabled, pickRoutingRule, queueReassign, type RoutingContext } from './routing';
import { spamProtectionEnabled } from './spam/config';
import { closeToolsEnabled, scheduleToolsEnabled } from './resolve-flags';
import { isWithinWorkingHours } from './working-hours';

/**
 * Conversation lifecycle (conversations.lifecycle_state) beyond what the
 * conversation_lifecycle trigger derives on its own:
 *
 *  - inbound: after the bots had their turn, a conversation an active flow
 *    run or the AI auto-reply owns moves to 'bot' (no first-reply SLA while it
 *    does; a one-off automation, an order confirmation or a run whose comment DM
 *    only waits for the owner's hourly limit does not count); any
 *    other unassigned one is 'requesting' and the routing rules may assign it,
 *    after the tracked chat link it came from (v1.3-k, lib/chat-links/assign), the campaign it answers (backlog 71,
 *    lib/broadcasts/reply-routing) and the contact's owner (A03, owner-route.ts), in that order.
 *    An AI reply waits a few seconds in its own job (aiTurn), so a chat from a link or campaign that
 *    lets the bots go first, or one its contact's owner would get, is routed only once
 *    that job ended without an answer.
 *    Re-opening a resolved conversation (reopened_count + 1) and stamping the
 *    SLA due time happen in the trigger when ingest re-opens it.
 *  - agent reply: an unassigned conversation is claimed by the member who
 *    replied ('requesting' -> 'assigned'); the first reply itself is stamped by
 *    the messages_first_response trigger.
 *  - auto-resolve: open conversations idle longer than the workspace's
 *    auto_resolve_after_hours, where the business spoke last, are resolved. With
 *    INBOX_CLOSE_TOOLS_ENABLED (A04) its auto_resolve_after_minutes count when
 *    set, a chat with a waiting scheduled reply stays open, because closing
 *    would stop that message, and a chat reopened since then stays open too: its
 *    last message can be old, and somebody opened it to work on it.
 *    Once a person is needed ('requesting'/'assigned') only a member's reply
 *    answers the customer; a bot message (away text, automation, order
 *    confirmation) does not.
 */

export type LifecycleState = 'bot' | 'requesting' | 'assigned' | 'resolved';
export const AUTO_RESOLVE_JOB = 'inbox.auto_resolve';
/** Conversations resolved per sweep; the next sweep continues. */
export const AUTO_RESOLVE_BATCH = 500;

export interface InboundLifecycleInput {
  accountId: string;
  conversationId: string;
  contactId: string;
  /** messages.id of the inbound message. */
  messageId: string;
  /** The customer's text (keywords for routing); never stored or logged here. */
  text: string;
  /**
   *   transcribing  a voice note is being written out (v1.5-b): nobody gets an unassigned chat yet. Its follow-up comes back
   *                 without this, at the latest after three minutes.
   *   unanswered    no bot answered this voice note (v1.5-b). An AI message sent since then answered another message, so it
   *                 neither makes the chat the bot's nor counts as a reply. A running flow still does.
   *   superseded    a newer customer message has a turn of its own (v1.5-b, a voice note written out late): as without this, but a
   *                 chat whose tracked link or campaign lets the bots go first, or that the contact's owner would get, is left to that turn.
   * The other two only for a chat whose tracked link (v1.3-k) or campaign (backlog 71) lets the bots go first or whose contact's owner
   * gets new chats (A03); ignored for every other chat:
   *   deferred  the AI answers this message later, in its burst job: nobody gets the chat yet
   *   ended     that job ended and the AI did not answer: the link or campaign, then the owner, then the rules, decide now. Any other chat, and one
   *             with a newer customer message (its own run decides; STOP and START have none), is left as it is. `text`
   *             is read from the message, or from its transcript for a voice note.
   */
  aiTurn?: 'deferred' | 'ended' | 'transcribing' | 'unanswered' | 'superseded';
}

export interface InboundLifecycleResult {
  state: LifecycleState;
  /** A flow run is active (not one parked by a limit wait) or the AI auto-reply answered: the bot owns the conversation. */
  botOwned: boolean;
  /** Any automatic reply (flow, AI, automation, quick-reply action, order confirmation) went out after this message. */
  botReplied: boolean;
  /** Set when a tracked chat link, a campaign, the contact's owner or a routing rule assigned the conversation just now. */
  routedTo: string | null;
  ruleId: string | null;
}

/** Routing picks per inbound message when the assignee trigger refuses the pick. */
export const ROUTE_ATTEMPTS = 2;

/** The assignee trigger's refusal (conversations_zz_assignee_channel_access, SQLSTATE 42501). */
export function isAssigneeRefusal(error: unknown): boolean {
  return dataError(error).code === '42501';
}

export type ConversationRow = {
  status: string; lifecycle_state: LifecycleState; assigned_agent_id: string | null; bot_paused: boolean;
  whatsapp_config_id: string | null; instagram_account_id: string | null; reopened_count: number; channel: string;
  web_widget_id: string | null; messenger_page_id: string | null;
  /** Read only with spam protection on. */
  spam_at?: Date | null;
};

/** The chat as routing needs it, locked for the rest of the transaction. */
export async function lockConversation(tx: TenantTransaction, accountId: string, conversationId: string): Promise<ConversationRow | undefined> {
  const [row] = await tx.$queryRaw<ConversationRow[]>`SELECT status,lifecycle_state,assigned_agent_id::text AS assigned_agent_id,bot_paused,
      whatsapp_config_id::text AS whatsapp_config_id,instagram_account_id::text AS instagram_account_id,reopened_count,channel,
      web_widget_id::text AS web_widget_id,messenger_page_id::text AS messenger_page_id${spamProtectionEnabled() ? Prisma.sql`,spam_at` : Prisma.empty}
    FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`;
  return row;
}

/** Selects `spoken`, the words of a voice note in `messages`, while voice replies are on. */
const spokenSql = () => (voiceRepliesEnabled() ? Prisma.sql`,(SELECT tr.text FROM message_transcripts tr WHERE tr.account_id=messages.account_id
    AND tr.message_id=messages.id AND tr.status='ready' AND messages.content_type='audio') AS spoken` : Prisma.empty);

/**
 * Whether the customer wrote something after this message that gets its own turn. A STOP or START does not: it only
 * records consent (contacts/whatsapp-consent-inbound), so it starts no bot and no routing.
 */
async function supersededByCustomer(tx: TenantTransaction, { accountId, conversationId, messageId }: InboundLifecycleInput): Promise<boolean> {
  const newer = await tx.$queryRaw<{ content_type: string; text: string | null; reply_id: string | null; to_template: boolean }[]>`
    SELECT n.content_type,n.content_text AS text,n.interactive_reply_id AS reply_id,
      EXISTS(SELECT 1 FROM messages p WHERE p.account_id=n.account_id AND p.id=n.reply_to_message_id AND p.content_type='template') AS to_template
    FROM messages i JOIN messages n ON n.account_id=i.account_id AND n.conversation_id=i.conversation_id AND n.sender_type='customer'
      AND (n.created_at,n.arrival_sequence) > (i.created_at,i.arrival_sequence)
    WHERE i.account_id=${accountId}::uuid AND i.conversation_id=${conversationId}::uuid AND i.id=${messageId}::uuid
    ORDER BY n.created_at,n.arrival_sequence LIMIT 50`;
  if (!newer.length) return false;
  const ownWords = whatsappConsentSettingsEnabled();
  const settings = ownWords ? await readWhatsAppConsentSettings(tx, accountId) : null;
  const custom = settings && { optOut: settings.opt_out_keywords, optIn: settings.opt_in_keywords };
  return newer.some((m) => {
    if (m.content_type === 'text' && !m.reply_id) return !consentKeyword(withoutRef(m.text ?? ''), custom);
    if (ownWords && parseResubscribeButtonId(m.reply_id)) return false;
    return !(m.to_template && quickReplyOptOut(m.text, m.reply_id));
  });
}

/** What routing rules and inbox rules compare for a message: the contact's tags, the words, the number or account, and the hours at `at`. */
export async function inboundRuleContext(tx: TenantTransaction, accountId: string,
  chat: Pick<ConversationRow, 'channel' | 'whatsapp_config_id' | 'instagram_account_id' | 'web_widget_id' | 'messenger_page_id'>,
  message: { conversationId: string; contactId: string; text: string }, at: Date): Promise<RoutingContext> {
  const settings = await readInboxSettings(tx, accountId);
  const tags = await tx.$queryRaw<{ tag_id: string }[]>`SELECT tag_id::text AS tag_id FROM contact_tags
    WHERE account_id=${accountId}::uuid AND contact_id=${message.contactId}::uuid`;
  return {
    tagIds: new Set(tags.map((tag) => tag.tag_id.toLowerCase())),
    text: message.text,
    whatsappConfigId: chat.whatsapp_config_id,
    channel: conversationChannelOf(chat),
    instagramAccountId: chat.instagram_account_id,
    webWidgetId: chat.web_widget_id,
    messengerPageId: chat.messenger_page_id,
    // v3.0-d: rules on contact fields read them from here.
    contactId: message.contactId,
    // v3.0-c: the chat's own hours (number, team, workspace, holidays) while the switch is on.
    withinWorkingHours: workingHoursV2Enabled()
      ? await isOpen(tx, accountId, { kind: 'conversation', conversationId: message.conversationId }, at)
      : isWithinWorkingHours(settings, at),
  };
}

type Routed = Pick<InboundLifecycleResult, 'state' | 'routedTo' | 'ruleId'>;
const UNROUTED: Routed = { state: 'requesting', routedTo: null, ruleId: null };

interface RoutingStep {
  accountId: string;
  conversationId: string;
  /** Unassigned, and locked by this transaction. */
  row: ConversationRow;
  context: RoutingContext;
  now: Date;
  /** The tracked chat link's choice (inbound only). */
  fromLink?: ((phase: 'message' | 'routing') => Promise<string | null>) | null;
  /** The campaign this message may answer, by its contact (inbound only, backlog 71). */
  campaign?: Parameters<typeof claimCampaignReply>[1] | null;
  /** The AI may still answer this message: the contact's owner does not get the chat yet. */
  aiMayAnswer?: boolean;
  /** v3.4-a: only the rules with a condition on the lead temperature decide; no link, no campaign and no contact owner. */
  leadOnly?: boolean;
}

/** The routing step for an unassigned chat: pick, assign, the contact's owner and the reassign check. Worker, in the caller's transaction. */
async function assignByRouting(tx: TenantTransaction, step: RoutingStep): Promise<Routed> {
  const { accountId, conversationId, row, context, now, fromLink = null, campaign = null, aiMayAnswer = false, leadOnly = false } = step;
  // Per-channel team access: an admin can remove the chosen member's access between the
  // pick and the write, and the assignee trigger then refuses (42501). The pick and the
  // write share a savepoint, so a refusal undoes the round-robin step with them and the
  // pick runs once more on the committed list (the next eligible member); a second
  // refusal leaves the conversation unassigned. The inbound message is never failed.
  let route: Awaited<ReturnType<typeof pickRoutingRule>> = null;
  let assigned: { at: Date }[] = [];
  const channel = conversationChannelOf(row);
  // Outside the savepoint: a refused pick does not give the campaign a second turn.
  const campaignId = campaign && !leadOnly ? await claimCampaignReply(tx, campaign) : null;
  for (let attempt = 0; attempt < ROUTE_ATTEMPTS; attempt++) {
    await tx.$executeRaw`SAVEPOINT inbound_route`;
    let ownerStep = false;
    try {
      // The tracked link first, then the campaign, then the contact's owner; after a refusal only the rules, so the link's mark and
      // the team's turn stay undone.
      let member = attempt > 0 ? null : (fromLink && await fromLink('routing'))
        ?? (campaignId && await pickForCampaign(tx, accountId, campaignId,
          { channel, whatsapp_config_id: row.whatsapp_config_id, instagram_account_id: row.instagram_account_id, messenger_page_id: row.messenger_page_id }));
      if (attempt === 0 && !member && !leadOnly) {
        ownerStep = true;
        member = await readyContactOwner(tx, accountId, conversationId, { ...row, channel });
        // The AI goes first here too: its job comes back with aiTurn 'ended', or the newer message has its own turn.
        if (member && aiMayAnswer) return UNROUTED;
        ownerStep = member !== null;
      }
      route = member ? { ruleId: null, assignee: member, reassignAfterMinutes: null } : await pickRoutingRule(tx, accountId, context, undefined, leadOnly);
      // The assignment trigger moves it to 'assigned' and notifies the member.
      // Database clock, the same one that stamps messages.created_at, for the reassign check.
      if (route)
        assigned = await tx.$queryRaw<{ at: Date }[]>`UPDATE conversations SET assigned_agent_id=${route.assignee}::uuid
          WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND assigned_agent_id IS NULL RETURNING now() AS at`;
      await tx.$executeRaw`RELEASE SAVEPOINT inbound_route`;
      break;
    } catch (error) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT inbound_route`;
      // Nothing that goes wrong with the owner holds the message up: the rules decide.
      if (ownerStep && !isAssigneeRefusal(error)) console.error('[contact-owner-route] rules decide', { accountId, code: errorCode(error) });
      else if (!isAssigneeRefusal(error)) throw error;
      route = null;
    }
  }
  if (!route) return UNROUTED;
  if (assigned.length) await ownerFromAssignment(tx, { accountId }, [conversationId], route.assignee);
  if (route.reassignAfterMinutes && assigned.length)
    await queueReassign(tx, {
      accountId, conversationId, ruleId: route.ruleId, assignee: route.assignee, cycle: row.reopened_count, attempt: 0,
      assignedAt: assigned[0].at.toISOString(), runAt: new Date(now.getTime() + route.reassignAfterMinutes * 60_000),
    });
  return { state: 'assigned', routedTo: route.assignee, ruleId: route.ruleId };
}

/**
 * v3.4-a: the lead score comes up to ten minutes after the message, so a chat whose score just crossed the hot line gets the routing
 * step once more, for the rules on the lead temperature alone. A chat that is assigned, closed, in Spam or with a bot is left alone.
 * Runs in the assessment's worker transaction, which holds the chat (lockConversation). Returns the member it went to.
 */
export async function routeHotLead(tx: TenantTransaction, input: { accountId: string; conversationId: string; contactId: string;
  chat: ConversationRow; leadScore: number | null }, now: Date = new Date()): Promise<string | null> {
  const { accountId, conversationId, contactId, chat, leadScore } = input;
  if (!leadRoutingEnabled() || chat.status === 'closed' || chat.assigned_agent_id || chat.spam_at || chat.lifecycle_state === 'bot') return null;
  const [last] = await tx.$queryRaw<{ text: string | null; spoken?: string | null; received_at: Date; flow: boolean; ai: boolean }[]>`
    SELECT content_text AS text${spokenSql()},created_at AS received_at,
      EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=${accountId}::uuid AND r.conversation_id=${conversationId}::uuid AND r.status='active'
        AND NOT ${limitWaitRun}) AS flow,
      EXISTS(SELECT 1 FROM messages b WHERE b.account_id=${accountId}::uuid AND b.conversation_id=${conversationId}::uuid
        AND b.sender_type='bot' AND b.ai_generated AND b.created_at >= messages.created_at) AS ai
    FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer'
    ORDER BY created_at DESC,arrival_sequence DESC LIMIT 1`;
  if (!last || ((last.flow || last.ai) && !chat.bot_paused)) return null;
  // Words, hours and tags as for the customer's newest message.
  const text = usableTranscript(last.spoken) ?? withoutRef(last.text ?? '');
  const context = await inboundRuleContext(tx, accountId, chat, { conversationId, contactId, text }, last.received_at);
  return (await assignByRouting(tx, { accountId, conversationId, row: chat, context: { ...context, leadScore }, now, leadOnly: true })).routedTo;
}

/**
 * Worker side, from the inbound.actions job. Local and transactional: a retry
 * after a failure repeats it safely (an assigned conversation is left alone,
 * and the round-robin position only moves with the assignment it made).
 */
export async function applyInboundLifecycle(input: InboundLifecycleInput, now: Date = new Date()): Promise<InboundLifecycleResult> {
  const { accountId, conversationId, aiTurn } = input;
  return withTenant({ accountId, role: 'owner' }, async (tx) => {
    const row = await lockConversation(tx, accountId, conversationId);
    const result: InboundLifecycleResult = {
      state: row?.lifecycle_state ?? 'requesting', botOwned: false, botReplied: false, routedTo: null, ruleId: null,
    };
    // A chat moved to Spam meanwhile, also while the bots ran, is given to nobody (spam-a).
    if (!row || row.status === 'closed' || row.spam_at) return result;
    let text = input.text;
    const campaign = campaignMayAssign(row.channel) ? { accountId, contactId: input.contactId, conversationId } : null;
    const botsFirst = async () => (linkMayAssign(row.channel) && await linkLetsBotsFirst(tx, input))
      || (campaign !== null && await campaignLetsBotsFirst(tx, campaign));
    if (aiTurn === 'ended') {
      if (row.assigned_agent_id) return result;
      if (!await botsFirst() && !await routedContactOwner(tx, accountId, conversationId)) return result;
      const [message] = await tx.$queryRaw<{ text: string | null; spoken?: string | null }[]>`SELECT content_text AS text${spokenSql()} FROM messages
        WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=${input.messageId}::uuid`;
      if (!message || await supersededByCustomer(tx, input)) return result;
      text = usableTranscript(message.spoken) ?? withoutRef(message.text ?? '');
    }

    const handled = await tx.$queryRaw<{ flow: boolean; ai: boolean; replied: boolean; received_at: Date | null }[]>`WITH inbound AS (
        SELECT i.created_at FROM messages i WHERE i.account_id=${accountId}::uuid AND i.id=${input.messageId}::uuid
      ), replies AS (
        SELECT b.ai_generated FROM messages b, inbound WHERE b.account_id=${accountId}::uuid
          AND b.conversation_id=${conversationId}::uuid AND b.sender_type='bot' AND b.created_at >= inbound.created_at
      ) SELECT
        EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=${accountId}::uuid AND r.conversation_id=${conversationId}::uuid AND r.status='active'
          AND NOT ${limitWaitRun}) AS flow,
        EXISTS(SELECT 1 FROM replies WHERE ai_generated) AS ai,
        EXISTS(SELECT 1 FROM replies${aiTurn === 'unanswered' ? Prisma.sql` WHERE ai_generated IS NOT TRUE` : Prisma.empty}) AS replied,
        (SELECT created_at FROM inbound) AS received_at`;
    // After an AI turn that ended without an answer, an AI message is only the holding message: a person is needed.
    result.botOwned = handled[0]?.flow === true || (handled[0]?.ai === true && aiTurn !== 'ended' && aiTurn !== 'unanswered');
    result.botReplied = handled[0]?.replied === true;
    const channel = conversationChannelOf(row);
    const fromLink = linkMayAssign(channel)
      ? (phase: 'message' | 'routing') => assignFromChatLink(tx, { accountId, conversationId, messageId: input.messageId, phase,
          conversation: { channel, whatsapp_config_id: row.whatsapp_config_id, instagram_account_id: row.instagram_account_id, messenger_page_id: row.messenger_page_id } })
      : null;
    // A link set to 'always' takes the chat from its owner or a bot. A refusal (see below) undoes the pick; the chat then
    // goes on as if the link had none.
    if (fromLink) {
      await tx.$executeRaw`SAVEPOINT inbound_link`;
      try {
        const member = await fromLink('message');
        await tx.$executeRaw`RELEASE SAVEPOINT inbound_link`;
        if (member) {
          await ownerFromAssignment(tx, { accountId }, [conversationId], member);
          return { ...result, state: 'assigned', routedTo: member };
        }
      } catch (error) {
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT inbound_link`;
        if (!isAssigneeRefusal(error)) throw error;
      }
    }
    if (row.assigned_agent_id) {
      // It stays with them, also when they give it back later: the campaign had its turn.
      if (campaign) await claimCampaignReply(tx, campaign);
      return { ...result, state: 'assigned' };
    }

    if (result.botOwned && !row.bot_paused) {
      // No first-reply clock while a bot owns it; the trigger restarts it on hand-off.
      if (row.lifecycle_state !== 'bot')
        await tx.$executeRaw`UPDATE conversations SET lifecycle_state='bot',
            first_response_due_at=CASE WHEN first_responded_at IS NULL THEN NULL ELSE first_response_due_at END
          WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
      return { ...result, state: 'bot' };
    }
    if (row.lifecycle_state === 'bot')
      await tx.$executeRaw`UPDATE conversations SET lifecycle_state='requesting'
        WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid`;
    // Assigning now would silence the bots before they could read the voice note.
    if (aiTurn === 'transcribing') return { ...result, state: 'requesting' };
    // Assigning now would silence the AI before it answered. Its job comes back with aiTurn 'ended' when it does not.
    // Nor for a late voice note while a newer message waits for its answer (a STOP or START gets none, so it does not count).
    const aiMayAnswer = aiTurn === 'deferred' || (aiTurn === 'superseded' && await supersededByCustomer(tx, input));
    if (aiMayAnswer && await botsFirst()) return { ...result, state: 'requesting' };

    // The receipt time, like the away message: a delayed or retried job routes by when the customer wrote.
    const context = await inboundRuleContext(tx, accountId, row, { conversationId, contactId: input.contactId, text }, handled[0]?.received_at ?? now);
    return { ...result, ...await assignByRouting(tx, { accountId, conversationId, row, context, now, fromLink, campaign, aiMayAnswer }) };
  }, getWorkerPrisma());
}

/**
 * The replying member claims an unassigned open conversation. Runs as that
 * member (app role, agent+) right after their send. Returns true when it
 * assigned. The assignment notification skips the member's own action.
 */
export async function claimOnAgentReply(tenant: TenantContext, conversationId: string): Promise<boolean> {
  if (!tenant.userId || !tenant.role || tenant.role === 'viewer') return false;
  const { userId } = tenant;
  return withTenant(tenant, async (tx) => {
    const updated = await tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${userId}::uuid
    WHERE account_id=${tenant.accountId}::uuid AND id=${conversationId}::uuid AND assigned_agent_id IS NULL
      AND status<>'closed' AND lifecycle_state IN ('requesting','bot')`;
    if (updated) await ownerFromAssignment(tx, tenant, [conversationId], userId);
    return updated > 0;
  });
}

/** Resolve one batch of idle conversations. Worker only. Returns how many it resolved. */
export async function autoResolveIdle(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<number> {
  const settings = await readInboxSettings(tx, accountId);
  // The minutes are read only while the switch is on (inbox-settings.ts).
  const minutes = settings.auto_resolve_after_minutes ?? (settings.auto_resolve_after_hours ?? 0) * 60;
  if (!minutes) return 0;
  const cutoff = new Date(now.getTime() - minutes * 60_000);
  const tools = closeToolsEnabled();
  // Closing would end a repeat and stop a waiting reply, and a paused one (A04 218) with it.
  // Without the close tools a single waiting reply does not keep the chat open, as ever; what the schedule tools made does.
  const waits = tools ? Prisma.sql`s.status=ANY(${scheduleToolsEnabled() ? ['pending', 'sending', 'paused'] : ['pending', 'sending']}::text[])`
    : scheduleToolsEnabled() ? Prisma.sql`(s.status='paused' OR (s.repeat_rule IS NOT NULL AND s.status IN ('pending','sending')))` : null;
  const noReplyWaits = waits
    ? Prisma.sql`AND NOT EXISTS(SELECT 1 FROM scheduled_replies s WHERE s.account_id=o.account_id AND s.conversation_id=o.id AND ${waits})` : Prisma.empty;
  const notReopened = (alias: 'c' | 'o') => tools ? Prisma.sql`AND (${Prisma.raw(alias)}.reopened_at IS NULL OR ${Prisma.raw(alias)}.reopened_at < ${cutoff})` : Prisma.empty;
  // A customer waiting on a reply is never resolved, nor is a running flow. While a
  // bot owns the conversation its reply counts as the last word; once a person is
  // needed, bot messages (the away text, automations) are skipped, so a customer
  // answered only by a bot still counts as the last speaker. A campaign message that kept the chat down (backlog 71) is no word at all,
  // and a holding reply (A04) never is an answer. The outer conditions are
  // checked again on the locked row, for a message or a reopening that came meanwhile.
  return tx.$executeRaw`UPDATE conversations c SET lifecycle_state='resolved'
    WHERE c.account_id=${accountId}::uuid AND c.status<>'closed' AND c.last_message_at < ${cutoff} ${notReopened('c')}
      AND c.id IN (
        SELECT o.id FROM conversations o
        WHERE o.account_id=${accountId}::uuid AND o.lifecycle_state IN ('bot','requesting','assigned')
          AND o.last_message_at < ${cutoff} ${notReopened('o')}
          AND (SELECT m.sender_type FROM messages m WHERE m.account_id=o.account_id AND m.conversation_id=o.id
            AND (o.lifecycle_state='bot' OR m.sender_type<>'bot') AND m.interactive_payload->>'quiet' IS DISTINCT FROM 'true' AND ${Prisma.raw(notHolding('m'))}
            ORDER BY m.created_at DESC LIMIT 1) IS DISTINCT FROM 'customer'
          AND NOT EXISTS(SELECT 1 FROM flow_runs r WHERE r.account_id=o.account_id AND r.conversation_id=o.id AND r.status='active')
          ${noReplyWaits}
        ORDER BY o.last_message_at LIMIT ${AUTO_RESOLVE_BATCH})`;
}

export async function runAutoResolve(accountId: string, now: Date = new Date()): Promise<number> {
  return withTenant({ accountId, role: 'owner' }, (tx) => autoResolveIdle(tx, accountId, now), getWorkerPrisma());
}
