import { databaseAdmin } from './admin-client'
import { aiUnavailableReason, loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledgeScored } from './knowledge'
import { KNOWLEDGE_REPLY_CANDIDATES } from './defaults'
import { earlierProductText, loadCustomerContext, loadCustomerContextForReply, loadPublicCatalogueContext } from './customer-context'
import { generateReply } from './generate'
import { toInstagramText, toWhatsAppText } from './whatsapp-format'
import { buildAgentSystemPrompt, loadAgentProfileTx, loadReplyContextTokens, matchHandoffKeyword, type AgentProfile } from './agent-profile'
import { agentProfileFor, pickAgent, type AgentChannel } from './agents'
import { assessConfidence, noKnowledgeHandoff, type RetrievalScores } from './confidence'
import { recordUnanswered } from './unanswered'
import { buildHandoffSummary, HANDOFF_INTERRUPTED_SUMMARY, pauseConversationForStaff, type HandoffGuardReason } from './handoff'
import { logAiEvent } from './log'
import { deliverExactAnswer, findExactAnswers, quotedWithExact } from './exact-answers'
import { aiFallbackMessageEnabled } from './fallback-flag'
import { resolveHoldingMessage } from './holding-message'
import { classifySensitive, hasUncoveredScript } from './safety/sensitive'
import { guardCustomerText, isHealthWorkspace, redactChat, urlAllowlist } from './assist/guards'
import { promptCharsOf, usageLog } from './usage'
import { AiWorkspaceCapError, chatTokenEstimate, failAi, releaseAi, reserveAi, settleAi, type AiReservation } from './budget'
import { latestUserMessage, recentCustomerText } from './query'
import { recordDailySkip, recordReplyEvent, type ReplyEventInput } from './reply-events'
import type { ConfidenceReason } from './confidence'
import type { DailySkipReason, ReplyEventOutcome, ReplyEventReason } from './reply-event-codes'
import { voiceRepliesEnabled } from './voice-flag'
import { aiOrderTakingEnabled } from './rich-replies-flag'
import { aiCrmReadEnabled, aiDealStagesEnabled } from './crm-reply-flags'
import { newestVoiceForAi } from './voice-transcripts'
import { getSessionWindow } from '@/lib/inbox/session'
import { spamProtectionEnabled } from '@/lib/inbox/spam/config'
import {
  conversationNumberDisconnected,
  conversationNumberOnPhoneApp,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import type { PreparedInstagramAiReply } from './instagram-send'
import { messengerAutomationRefusal } from '@/lib/messenger/automation'
import { messengerAutomationEnabled } from '@/lib/messenger/config'
import type { AiConfig } from './types'
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error'
import { automatedConsentRefusal } from '@/lib/contacts/send-suppression'
import { aiOnPhoneAppNumbersEnabled, phoneAppReplyPaused } from './phone-app'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { chatPausedUntil, heldByLimit, RATE_PAUSE_MS } from '@/lib/instagram/send-limits'
import { instagramLimitProtectionEnabled } from '@/lib/instagram/config'
import { PlanLimitError } from '@/lib/billing/entitlements'
import { planIncludes } from '@/lib/billing/feature-gate'
import { newRequestKey } from '@/lib/billing/usage-ledger'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { UncertainDispatchError } from '@/lib/jobs/dispatch'
import { enqueueJob } from '@/lib/jobs/queue'
import { campaignReplyRoutingEnabled } from '@/lib/broadcasts/reply-routing-flag'
import { chatSourceTrackingEnabled } from '@/lib/chat-links/config'
import { teamToolsEnabled } from '@/lib/inbox/team-tools'
import { isTypedStoryReply } from '@/lib/instagram/ai-readable'
import { isWebchat, WEBCHAT_UNSUPPORTED } from '@/lib/webchat/channel-guard'
import { webchatAiEnabled, webchatFlowsEnabled } from '@/lib/webchat/config'
import { limitWebchatAi } from '@/lib/webchat/limits'
import { sendWebchatAiReply, WebchatAiRefusal, webchatAiReady, webchatFlowRunActive, webchatInputTooLong } from './webchat-send'
import { assetText, choseFile, choseTemplate, loadRichContext, planReply, richPromptSection, type RichPlan } from './agent-assets'
import { FileNotSentError, replyIntentKey, sendWhatsAppReply, TemplateConsentError } from './reply-send'
import { closeAiOrderOfPlan } from './reply-commerce'
import type { TapRow } from './goods-order'

/** The delayed retry of an inbound the account-wide AI rate limit deferred. */
export const AI_AUTO_REPLY_RETRY_JOB = 'ai.auto_reply_retry'
/** Deferred retries per inbound before it is left for a person, as before. */
export const MAX_RATE_LIMIT_RETRIES = 5
/**
 * Customer message types the agent can read; media and locations after a text never supersede it. The one exception is a
 * written-out voice note handed to the AI reply (v1.5-b, newestVoiceForAi), which counts like a text.
 * story_reply (Instagram): only a typed reply counts; an emoji reaction to a story never supersedes a text.
 * Contact cards (A02) are stored as interactive and are nothing to answer: the query leaves them out.
 */
const AI_READABLE_TYPES = ['text', 'interactive', 'template', 'story_reply']
const readableRow = (row: { content_type?: string | null; content_text?: string | null }) =>
  row.content_type !== 'story_reply' || isTypedStoryReply(row.content_type, row.content_text)

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
  /** The webhook worker already checked which deterministic responders matched. */
  routingChecked?: boolean
  /** An opted-in flow needs a human when AI cannot answer. */
  requireHandoffOnUnavailable?: boolean
  /** Set by the rate-limit retry job: how many times this inbound was deferred. */
  retryAttempt?: number
  /** Backlog 262: how often this inbound waited for Instagram to lift a limit. Not counted as a retry; the 24-hour window ends it. */
  limitWaits?: number
  /** The inbound's messages.id. Required to defer it: the retry job runs under
   *  that message's inbound stage checkpoint, so it is never sent twice. */
  inboundRowId?: string
  /** Set by the webhook worker: wait AI_BURST_WAIT_MS for the customer's next
   *  message before answering, so a burst of short messages gets one reply. */
  waitForBurst?: boolean
  /** Told the activity-log outcome this dispatch recorded (none when it stood down before the gate). */
  onRecorded?: (outcome: ReplyEventOutcome, reason: ReplyEventReason,
    /** The customer got the agent's hand-over message, or may have (v1.5-c). */
    messaged: boolean) => void
}

/**
 * The AI meter's key for an inbound message (one meter per stored message). A WhatsApp or Instagram id is the
 * platform's; a website chat's is the browser's own choice (wc_<client id>), unique only within its conversation
 * (idx_messages_conversation_message_id), so its key also carries the server's conversation id: an id reused in
 * another conversation meters afresh instead of replaying the first one's usage.
 */
export function inboundAiSourceKey(inboundMessageId: string, webchatConversationId: string | null): string {
  return webchatConversationId ? `inbound:webchat:${webchatConversationId}:${inboundMessageId}` : `inbound:${inboundMessageId}`
}

/** The delayed AI reply to the newest message of a burst. */
export const AI_AUTO_REPLY_BURST_JOB = 'ai.auto_reply_burst'
/** How long the agent waits for more messages before it answers. */
export const AI_BURST_WAIT_MS = 7_000
/** What dispatchInboundToAiReply returns when it queued the burst wait instead of answering. */
export const AI_REPLY_DEFERRED = 'deferred'

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → no reply):
 *   - AI off / auto-reply disabled for the account (a 'skipped' activity row
 *     ai_off, channel_off or not_configured, at most once a day per thread)
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * Delayed jobs and model calls must still belong to the active customer
 * session and stand down if a human takes ownership while they run.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<typeof AI_REPLY_DEFERRED | void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
    routingChecked,
    requireHandoffOnUnavailable,
    retryAttempt = 0,
  } = args
  // v1.1-c: read once; off keeps the blanket phone-app rule and never reads the per-chat pause.
  const phoneAppAi = aiOnPhoneAppNumbersEnabled()
  // v1.5-b: read once; off never looks for voice notes.
  const voiceOn = voiceRepliesEnabled()
  let voiceInbound = false

  let db: ReturnType<typeof databaseAdmin>
  try {
    db = databaseAdmin({ accountId, userId: configOwnerUserId, role: 'owner' })
  } catch (error) {
    console.error('[ai auto-reply] client initialization failed', { error: error instanceof Error ? error.name : 'unknown' })
    return
  }
  const readConversation = () => aiOwnedConversation(db, accountId, conversationId, contactId)
  // Ownership checks are repeated after generation and immediately before send.
  // A newer customer message the agent can read supersedes this one (with an
  // inbound id; otherwise the conversation's customer timestamp decides). A
  // photo, voice note or location sent after the text does not: the text
  // still gets its answer.
  let observedCustomerTimestamp: string | undefined
  // v2.3-g: a Messenger chat: one answer per message, so the AI stands down while a flow run is active, up to the send itself. Not set
  // when that flow handed this turn to the AI (requireHandoffOnUnavailable): its run stays active and sends nothing for this message.
  let messengerFlowGuard = false
  const eligible = async () => {
    const conversation = await readConversation()
    if (!conversation || (!inboundMessageId && observedCustomerTimestamp && conversation.last_customer_message_at !== observedCustomerTimestamp)) return null
    if (inboundMessageId) {
      type Row = { message_id: string | null; content_type?: string | null; content_text?: string | null }
      const newest = () => db.from('messages').select('message_id, content_type, content_text')
        .eq('conversation_id', conversationId).eq('sender_type', 'customer').in('content_type', AI_READABLE_TYPES)
        .is('interactive_payload->>contacts', null)
        .order('created_at', { ascending: false }).order('arrival_sequence', { ascending: false })
      let { data: latest, error } = await newest().limit(1).maybeSingle() as { data: Row | null; error: unknown }
      if (!error && latest && !readableRow(latest)) {
        // An emoji reaction to a story is newest: the newest readable message among the last few decides.
        const recent = await newest().limit(5) as { data: Row[] | null; error: unknown }
        error = recent.error
        latest = (recent.data ?? []).find(readableRow) ?? null
      }
      if (error) return null
      if (voiceOn && (!latest || latest.message_id)) {
        // A voice note handed to the AI reply is newest when nothing typed came after it. A failed read: not eligible.
        try {
          const voice = await newestVoiceForAi(accountId, conversationId, latest?.message_id ?? null)
          if (voice) latest = { message_id: voice }
          voiceInbound = voice === inboundMessageId
        } catch (voiceError) {
          logAiEvent({ feature: 'auto_reply', reason: 'voice_lookup_failed', accountId, error: voiceError })
          return null
        }
      }
      if (latest?.message_id !== inboundMessageId) return null
    }
    if (messengerFlowGuard && await webchatFlowRunActive(accountId, conversationId)) return null
    return conversation
  }
  const pauseForHuman = async (summary: string, handoffAgentId?: string | null) => {
    const current = await eligible()
    if (!current) return
    await pauseConversationForStaff(db, {
      accountId, conversationId, contactId, summary, handoffAgentId,
      observedCustomerAt: current.last_customer_message_at,
    })
  }
  const unavailable = async (summary = 'AI agent handed off: AI assistance is unavailable. A human should review the latest customer message.') => {
    if (requireHandoffOnUnavailable) await pauseForHuman(summary)
  }

  // The AI activity log: exactly one row per dispatch that passed the first
  // eligibility check, written at its terminal point (best-effort, never throws).
  const started = Date.now()
  const event: Omit<ReplyEventInput, 'outcome' | 'reason'> = {
    accountId, conversationId, contactId, inboundMessageId: inboundMessageId ?? null,
  }
  let recorded = false
  // Set when the agent's hand-over message went out, or may have (v1.5-c).
  let handoffMessaged = false
  const record = async (outcome: ReplyEventOutcome, reason: ReplyEventReason, extra: Partial<ReplyEventInput> = {}) => {
    if (recorded) return
    recorded = true
    args.onRecorded?.(outcome, reason, handoffMessaged)
    await recordReplyEvent({ ...event, ...extra, outcome, reason, latencyMs: Date.now() - started })
  }
  // Why a reply was dropped after the gate: the owner answered from the phone app (switch on), or 'stale'.
  const staleReason = async (): Promise<ReplyEventReason> =>
    phoneAppAi && await phoneAppReplyPaused(accountId, conversationId) ? 'phone_app_reply' : 'stale'
  let gatePassed = false
  // A reply slot was taken for this message; given back when the reply waits for a limit instead (backlog 262).
  let slotClaimed = false
  // Set when the sender's last ownership check refuses, so the catch below records 'stale'.
  let staleBeforeSend = false
  // Set once Meta accepted the reply: a later failure (saving it locally) still means the customer got it.
  let sentReply: { text: string; reason: ReplyEventReason } | null = null
  // The conversation's channel, from its row (never the caller): Instagram replies use the Instagram sender.
  let instagram = false
  // v1.5-i: a website chat (WEBCHAT_AI_ENABLED): stored by the website chat sender, never a WhatsApp or Instagram call.
  let webchat = false
  // v2.3-g: a Messenger chat: plain text through the Messenger sender only.
  let messengerSend: typeof import('./messenger-send') | null = null
  let webchatFlowGuard = false
  // Set when the model call itself failed (provider down, bad key, timeout).
  let modelFailed = false
  // The configured handoff person, once the config is read.
  let handoffAgentId: string | null | undefined
  const sendHoldingMessage = async () => {
    try {
      // Sent once when the AI fails to answer, before the chat goes to a person: the workspace's own
      // holding message, or the standard one in the workspace language (never throws).
      const text = await resolveHoldingMessage(accountId)
      const stillOwned = async () => { if (!await eligible()) throw new Error('AI conversation eligibility changed before sending') }
      await stillOwned()
      if (webchat) {
        // Website chat: stored once, keyed by the inbound message. A refusal (widget off, chat gone) stores nothing.
        try {
          await sendWebchatAiReply({ accountId, conversationId, contactId, text, key: `ai-hold:${inboundMessageId ?? ''}`, beforeSend: stillOwned,
            refuseWhileFlowRuns: webchatFlowGuard })
        } catch (error) {
          if (!(error instanceof WebchatAiRefusal)) throw error
          console.info('[ai auto-reply] holding message skipped', { reason: `webchat_${error.code}` })
        }
        return
      }
      if (instagramSend) {
        // Instagram: the same window and account checks as a reply. A refusal
        // (window closed, account gone) is a skip with its reason code.
        let prepared: PreparedInstagramAiReply
        try {
          prepared = await instagramSend.prepareInstagramAiReply(accountId, conversationId, text)
        } catch (error) {
          const code = instagramSend.instagramRefusalCode(error)
          if (!code) throw error
          console.info('[ai auto-reply] holding message skipped', { reason: code })
          return
        }
        await instagramSend.sendInstagramAiReply(prepared, { beforeSend: stillOwned })
        return
      }
      if (messengerSend) {
        try {
          await messengerSend.sendMessengerAiReply(await messengerSend.prepareMessengerAiReply(accountId, conversationId, text),
            { key: `ai-hold:${inboundMessageId ?? newRequestKey()}`, beforeSend: stillOwned })
        } catch (error) {
          const code = messengerSend.messengerRefusalCode(error)
          if (!code) throw error
          console.info('[ai auto-reply] holding message skipped', { reason: code })
        }
        return
      }
      await engineSendText({
        accountId, userId: configOwnerUserId, conversationId, contactId,
        text, aiGenerated: true, beforeSend: stillOwned,
      })
    } catch (holdError) {
      console.error('[ai auto-reply] holding message failed', { error: holdError instanceof Error ? holdError.name : 'unknown' })
    }
  }
  let instagramSend: typeof import('./instagram-send') | null = null
  // The thread's Instagram target once the account and window were checked (for the typing indicator).
  let instagramReady: Awaited<ReturnType<typeof import('./instagram-send').assertInstagramAiReady>> | null = null

  try {
    const config = await loadAiConfig(db, accountId)
    handoffAgentId = config?.handoffAgentId
    // Each channel has its own switch (checked below, from the conversation row).
    if (!config || !anyAutoReplyOn(config)) {
      // The activity log says why the AI stayed quiet (once a day per thread), for a thread it would own.
      const reason: DailySkipReason | null = config ? 'channel_off' : await aiUnavailableReason(db, accountId)
      const conv = reason ? await eligible() : null
      await unavailable()
      if (conv && reason) await recordDailySkip({ accountId, conversationId, contactId, reason })
      return
    }
    // A plan without AI replies is treated like AI switched off: the message is already stored and routed.
    if (!(await planIncludes(accountId, 'ai_assistant'))) {
      console.info('[ai auto-reply] skipped', { reason: 'plan_feature' })
      const conv = await eligible()
      await unavailable()
      // The AI activity log says why, for a thread the agent would otherwise have answered.
      if (conv && autoReplyOn(config, conv.channel)) await record('skipped', 'plan_feature')
      return
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = routingChecked ? { data: [] } : await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) {
      // Logged only for a thread the agent would otherwise have answered.
      if (await eligible()) await record('skipped', 'automation_active')
      return
    }

    const conv = await eligible()
    if (!conv) {
      // v1.1-c: the owner answered this chat from the phone app, so the AI stands down. Logged only
      // where the AI would otherwise answer: WhatsApp AI replies on (the pause is WhatsApp-only)
      // and the AI not switched off in this chat.
      if (phoneAppAi && config.autoReplyEnabled && await phoneAppReplyPaused(accountId, conversationId, { aiOnInChat: true })) {
        await record('skipped', 'phone_app_reply')
      }
      return
    }
    instagram = conv.channel === 'instagram'
    webchat = isWebchat(conv.channel)
    const messenger = conv.channel === 'messenger'
    const whatsapp = !instagram && !webchat && !messenger
    const channel: AgentChannel = webchat ? 'webchat' : instagram ? 'instagram' : messenger ? 'messenger' : 'whatsapp'
    if (!autoReplyOn(config, conv.channel)) {
      // Website chat without its switches (v1.5-i) has no AI; recorded with the existing 'channel_off' reason. Ids only.
      if (isWebchat(conv.channel)) console.info('[ai auto-reply] skipped', { reason: WEBCHAT_UNSUPPORTED, accountId, conversationId })
      await unavailable()
      await recordDailySkip({ accountId, conversationId, contactId, reason: 'channel_off' })
      return
    }
    gatePassed = true
    // v1.5-i: the chat's widget still serves and has AI replies on (its own switch and daily cap).
    const webchatReady = webchat ? await webchatAiReady(accountId, conversationId) : null
    if (webchat && !webchatReady) {
      console.info('[ai auto-reply] skipped', { reason: WEBCHAT_UNSUPPORTED, accountId, conversationId })
      await unavailable()
      await recordDailySkip({ accountId, conversationId, contactId, reason: 'channel_off' })
      return
    }
    // left-e: a flow is talking in this chat, so the inbox AI stands down (a burst queued before the flow started ends here).
    // A flow that handed this turn to the AI (requireHandoffOnUnavailable) is let through: its run stays active on the menu and sends nothing for this message.
    webchatFlowGuard = webchat && webchatFlowsEnabled() && !requireHandoffOnUnavailable
    if (webchatFlowGuard && await webchatFlowRunActive(accountId, conversationId)) { await record('skipped', 'automation_active'); return }
    // v2.3-g: Messenger: the same for its flows, then what may answer there now and the Page, its token and the window, before any model call.
    if (messenger) {
      if (!requireHandoffOnUnavailable && await webchatFlowRunActive(accountId, conversationId)) { await record('skipped', 'automation_active'); return }
      messengerFlowGuard = !requireHandoffOnUnavailable
      messengerSend = await import('./messenger-send')
      try {
        await messengerSend.assertMessengerAiReady(accountId, conversationId)
      } catch (error) {
        const code = messengerSend.messengerRefusalCode(error)
        if (!code) throw error
        console.info('[ai auto-reply] skipped', { reason: code })
        await record('skipped', messengerSend.messengerSkipReason(code))
        return
      }
    }
    // The thread's number was disconnected: replies are refused, never sent from
    // another number. Stand down quietly (no handoff, no LLM call); the reason
    // code is logged, never the content.
    if (whatsapp && await conversationNumberDisconnected(db, accountId, conversationId)) {
      console.info('[ai auto-reply] skipped', { reason: 'whatsapp_number_disconnected' })
      await record('skipped', 'number_disconnected')
      return
    }
    // The number is also used in the WhatsApp Business phone app: the owner may answer
    // from the phone, so the AI stays quiet (logged once a day per thread). With
    // AI_ON_PHONE_APP_NUMBERS_ENABLED the AI answers there instead and stands down per
    // chat while a reply from the phone app keeps it paused (checked at the gate above,
    // after generation and in the sender's last check before the send).
    if (whatsapp && !phoneAppAi && await conversationNumberOnPhoneApp(accountId, conversationId)) {
      await unavailable()
      await recordDailySkip({ accountId, conversationId, contactId, reason: 'phone_app_number' })
      return
    }
    // Instagram: the account, its token and permission, and the window, before any model call.
    if (instagram) {
      // Loaded only for Instagram threads, so the WhatsApp path's module graph is unchanged.
      instagramSend = await import('./instagram-send')
      try {
        instagramReady = await instagramSend.assertInstagramAiReady(accountId, conversationId)
      } catch (error) {
        const code = instagramSend.instagramRefusalCode(error)
        if (!code) throw error
        console.info('[ai auto-reply] skipped', { reason: code })
        await record('skipped', code === 'instagram_window_closed' ? 'stale' : 'number_disconnected')
        return
      }
    }
    // Exactly one agent answers: the conversation's previous agent when it is
    // still on for this channel, hour and the conversation's number or Instagram
    // account, else the first eligible agent (one chosen for that account first).
    // Not best-effort: a failed read throws (an agent that is off never answers).
    const pick = await pickAgent(accountId, channel, conversationId)
    if (pick.kind === 'none' && pick.accountOff) {
      // The AI is switched off for this number or Instagram account, or no agent was chosen for this Page (AI → Channels):
      // the same once-a-day channel_off row as a switched-off channel, before any wait.
      await unavailable()
      await recordDailySkip({ accountId, conversationId, contactId, reason: 'channel_off' })
      return
    }
    observedCustomerTimestamp = conv.last_customer_message_at
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) { await unavailable(); await record('skipped', 'reply_cap'); return }
    // Customers type in fragments ("hi", "i want", "to know about..."). Answer
    // once: a delayed job re-runs this dispatch for the inbound after a short
    // wait. A message arriving meanwhile queues its own job, and eligible()
    // drops this one then, so the newest message answers every turn since the
    // last reply. A failed enqueue answers now, as before.
    if (args.waitForBurst && retryAttempt === 0 && await deferForBurst(args)) return AI_REPLY_DEFERRED

    const readsVoice = voiceOn && (voiceInbound || (pick.kind === 'agent' && pick.agent.answer_voice_notes === true))
    const messages = readsVoice
      ? await buildConversationContext(db, conversationId, undefined, { voiceAccountId: accountId, claimedOnly: true })
      : await buildConversationContext(db, conversationId)
    if (messages.length === 0) { await unavailable(); await record('skipped', 'no_messages'); return }
    // The workspace's agent profile (setup wizard). Missing or unreadable
    // means the defaults: no keywords, no turn limit.
    const profile = await loadProfile(accountId)
    // Agents exist but none is on now (pick, read before the gate below): a person answers.
    if (pick.kind === 'none') {
      console.info('[ai auto-reply] skipped', { reason: 'no_agent' })
      await unavailable()
      await record('skipped', 'no_agent')
      return
    }
    // v1.5-i: a visitor cannot spend the workspace's AI credits: long messages, and the visitor, widget and daily limits,
    // stop here, after the burst wait (so its re-run counts once), after the agent pick (a turn no agent answers uses no
    // limit) and before any credit or model call. Every customer turn since the last reply goes into the prompt, so the
    // newest turn and all of them together are measured. No hand-off: inbox routing has already queued the chat for a person.
    if (webchatReady) {
      if (webchatInputTooLong(messages)) { await unavailable(); await record('skipped', 'message_too_long'); return }
      if (await limitWebchatAi(webchatReady.widgetId, conversationId, webchatReady.dailyCap)) {
        await unavailable()
        // Once per conversation per day: a scripted visitor past the cap cannot flood the activity log.
        await recordDailySkip({ accountId, conversationId, contactId, reason: 'webchat_limit' })
        return
      }
    }
    const agent = pick.kind === 'agent' ? pick.agent : null
    event.agentId = agent?.id ?? null
    // The default agent replies with the workspace profile exactly as before.
    const agentProfile = agent ? agentProfileFor(profile, agent) : profile
    const rules = agentProfile?.handoff_rules
    const question = latestUserMessage(messages)
    event.customerText = question
    // Routing checks every customer turn since the last reply, so a burst
    // ("<health question>", then "hello??") is still routed to staff.
    const recent = recentCustomerText(messages)
    // The agent's own choices for a hand-over (v1.5-c): undefined while the switch is off.
    const fallback = aiFallbackMessageEnabled() ? rules : undefined
    // `unknown`: the agent does not know the answer. Only that sends the agent's hand-over message, or a safety reason
    // when the agent is set to. A safety hand-over always goes to the person in the AI settings (qualified staff).
    const handOff = async (reason?: HandoffGuardReason, opts: { unknown?: boolean } = {}) => {
      const summary = buildHandoffSummary({ messages, replyCount: conv.ai_reply_count ?? 0, reason })
      if (!fallback) return pauseForHuman(summary, config.handoffAgentId)
      if (opts.unknown || (reason && fallback.handoff_message_on_sensitive)) {
        const { sendHandoffMessageOnce } = await import('./handoff-message')
        const sent = await sendHandoffMessageOnce({
          accountId, userId: configOwnerUserId, conversationId, contactId, inboundMessageId, rules: fallback, instagramSend, messengerSend, webchat,
          stillOwned: async () => { if (!await eligible()) throw new Error('AI conversation eligibility changed before sending') },
        })
        handoffMessaged = sent !== 'not_sent'
      }
      const { resolveHandoffTarget } = await import('./handoff-target')
      const target = reason ? config.handoffAgentId
        : await resolveHandoffTarget({ accountId, conversationId, contactId, rules: fallback, workspaceAgentId: config.handoffAgentId })
      // The customer was told that a person will reply, so the chat is paused even when they wrote again meanwhile.
      // A chat a person took, paused or moved to Spam is still left alone (pauseConversationForStaff).
      if (handoffMessaged) await pauseConversationForStaff(db, { accountId, conversationId, contactId, summary, handoffAgentId: target })
      else await pauseForHuman(summary, target)
    }
    // Operator handoff rules run before any model call: a keyword in the
    // customer's message, or the AI has already replied enough times.
    if (rules && matchHandoffKeyword(recent, rules)) {
      console.info('[ai auto-reply] handed off', { reason: 'handoff_keyword' })
      await handOff()
      await record('handed_off', 'handoff_keyword')
      return
    }
    if (rules && rules.max_turns_before_handoff > 0 && (conv.ai_reply_count ?? 0) >= rules.max_turns_before_handoff) {
      console.info('[ai auto-reply] handed off', { reason: 'max_turns' })
      await handOff()
      await record('handed_off', 'max_turns')
      return
    }
    // A health or safety-sensitive question goes to qualified staff, before
    // any model call (the existing handoff: summary note plus assignment).
    if (classifySensitive(recent).sensitive) {
      logAiEvent({ feature: 'auto_reply', reason: 'sensitive_topic', accountId })
      await handOff('sensitive_topic')
      await record('handed_off', 'sensitive_topic')
      return
    }

    // left-d: a tap on the AI's own "Yes, confirm" button places the order it names (goods-order.ts): no model call and no
    // AI credit. A failed read throws (recorded below), so the model never answers a confirm tap by accident.
    if (whatsapp && inboundMessageId && aiOrderTakingEnabled()) {
      const { data: rows, error: tapError } = await db.from('messages')
        .select('message_id, sender_type, interactive_reply_id, content_type, content_text, created_at, deleted_by_customer_at')
        .eq('account_id', accountId).eq('conversation_id', conversationId)
        .order('created_at', { ascending: false }).order('arrival_sequence', { ascending: false }).limit(20)
      if (tapError) throw new Error('AI order tap lookup failed')
      const goodsOrder = await import('./goods-order')
      // Also a tap just before the words this reply answers ("Yes, confirm", then "ok"): the tap's own reply stood down for them.
      // Any other words ("no, cancel") are not a tap: the model reads them below.
      const tap = goodsOrder.findGoodsOrderTap((rows ?? []) as TapRow[], inboundMessageId)
      const orderTaking = tap
        ? (await loadRichContext({ accountId, role: 'owner' }, agent, channel, getWorkerPrisma(), contactId))?.orderTaking : undefined
      // With the workspace setting off, the tap is plain text for the model, like the AI's other buttons.
      if (tap && orderTaking?.goods) {
        // The tap makes a real order, and a summary places only one: everything that can refuse the reply goes first, so a
        // refused tap leaves the summary usable.
        if (!await eligible()) { await record('skipped', await staleReason()); return }
        const { data: slot, error: slotError } = await db.rpc('claim_ai_reply_slot',
          { conversation_id: conversationId, max_replies: config.autoReplyMaxPerConversation })
        if (slotError || slot !== true) {
          if (slotError) console.error('[ai auto-reply] claim_ai_reply_slot failed', { code: (slotError as { code?: string }).code ?? null })
          await unavailable()
          await record('skipped', slotError ? 'claim_failed' : 'slot_lost')
          return
        }
        const plan = await goodsOrder.planGoodsOrderTap({ accountId, role: 'owner' },
          { tap, orderTaking, reply: { conversationId, contactId, inboundMessageId } }, getWorkerPrisma())
        if (plan.kind === 'handoff') { await handOff(undefined, { unknown: true }); await record('handed_off', 'payment_unclear'); return }
        // From here only a chat the AI no longer owns stops the answer. A newer message ("ok") does not: the order exists,
        // so the customer gets its link, and the newer message its own reply.
        if (!await readConversation()) { await closeAiOrderOfPlan(accountId, plan); await record('skipped', await staleReason()); return }
        const sent = await sendWhatsAppReply({
          accountId, userId: configOwnerUserId, conversationId, contactId, inboundMessageId, text: plan.text, plan,
          beforeSend: async () => {
            if (!await readConversation()) { staleBeforeSend = true; throw new Error('AI conversation eligibility changed before sending') }
          },
          onSent: (text) => { sentReply = { text, reason: 'answered' } },
        })
        await record('replied', 'answered', { replyText: sent })
        return
      }
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → the
    // inbound is retried by a delayed job after the window (eligible()
    // drops it then if a newer message or a person took over); after
    // MAX_RATE_LIMIT_RETRIES it is left for a person, as before.
    // Backlog 262: Instagram limits the account. Before the model, so a wait costs nothing.
    const paused = instagram ? await chatPausedUntil(accountId, conversationId) : null
    if (paused) {
      if (await deferRateLimited(args, retryAttempt, paused.getTime(), true)) {
        await record('skipped', 'rate_limited_retry')
        return
      }
      await unavailable()
      await record('skipped', 'rate_limited')
      return
    }
    const acctLimit = await checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      logAiEvent({ feature: 'auto_reply', reason: 'rate_limited', accountId })
      if (await deferRateLimited(args, retryAttempt, acctLimit.reset)) {
        await record('skipped', 'rate_limited_retry')
        return
      }
      await unavailable()
      await record('skipped', 'rate_limited')
      return
    }

    // The plan's monthly AI credits (one per reply, then AI packs) and tokens,
    // and the workspace's own monthly token cap (when it pauses the AI), held
    // for this inbound message (one meter per message, however often it is
    // replayed): when used up, the provider is not called and the chat is
    // handed to the team (always for the plan: "the AI pauses and hands chats
    // to your team until you top up"). The token hold is the conversation plus
    // the output cap; it settles to the actual usage.
    let reservation: AiReservation
    try {
      reservation = await reserveAi(accountId, inboundMessageId ? inboundAiSourceKey(inboundMessageId, webchat ? conversationId : null) : newRequestKey(),
        { site: 'auto_reply', tokens: chatTokenEstimate(config.systemPrompt ?? '', messages), workspaceCap: true, keySource: config.keySource }, getWorkerPrisma())
    } catch (error) {
      if (!(error instanceof PlanLimitError)) throw error
      const workspaceCap = error instanceof AiWorkspaceCapError
      const reason = workspaceCap ? 'workspace_ai_cap' : 'plan_ai_limit'
      console.info('[ai auto-reply] skipped', { reason })
      if (workspaceCap) await unavailable(WORKSPACE_CAP_SUMMARY)
      else await pauseForHuman(PLAN_CREDITS_SUMMARY)
      await record('skipped', reason)
      return
    }

    // ie-h (AI_EXACT_ANSWERS_ENABLED; off: null, without a query): a saved question gets its stored answer word for word,
    // after every gate above and in place of the AI reply. An answer the channel cannot carry falls through to the AI below.
    // It must answer everything since the last reply, so every such turn is compared, not only the newest few in `recent`.
    const exact = await findExactAnswers(accountId, recentCustomerText(messages, messages.length))
    let typingShown = false
    if (exact?.match) {
      const { pair, score } = exact.match
      // As before an AI reply: this also marks the customer's message as read.
      if (inboundMessageId && whatsapp) {
        await showTypingIndicator(db, accountId, conversationId, inboundMessageId)
        typingShown = true
      }
      const result = await deliverExactAnswer({
        accountId, userId: configOwnerUserId, conversationId, contactId, inboundMessageId, answer: pair.answer, channel,
        maxReplies: config.autoReplyMaxPerConversation, db, instagramSend, messengerSend, reservation, eligible,
        refuseWhileFlowRuns: webchatFlowGuard,
        onStale: () => { staleBeforeSend = true },
        onSent: (sent) => { sentReply = { text: sent, reason: 'exact_answer' } },
      })
      if (result.kind === 'sent') {
        await record('replied', 'exact_answer', { replyText: result.text, confidence: score, sources: [{ document_id: pair.documentId, title: pair.question }] })
        return
      }
      if (result.kind === 'skipped') {
        if (result.unavailable) await unavailable()
        await record('skipped', result.staleCheck ? await staleReason() : result.reason)
        return
      }
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    // WhatsApp only: the indicator is a WhatsApp Cloud API call.
    if (inboundMessageId && whatsapp && !typingShown) {
      await showTypingIndicator(db, accountId, conversationId, inboundMessageId)
    }
    // Instagram: "typing..." once, fire and forget (short timeout, no retry, never fails the reply).
    if (instagramSend && instagramReady) void instagramSend.sendInstagramAiTyping(instagramReady)

    // Stage 5 (5G): the workspace's Instagram goals. With none set (the
    // default) nothing changes. Lead details in this message are captured
    // first; a declined lead goal set to hand off goes to a person.
    let goalGuidance: { instructions: string; allowedUrls: string[] } | null = null
    if (instagram) {
      const { instagramAutoReplyGoals } = await import('./goals')
      const goals = await instagramAutoReplyGoals({
        accountId, conversationId, contactId, inboundMessageId: inboundMessageId ?? null, latestText: question,
      })
      if (goals.kind === 'handoff') {
        await releaseAi(reservation)
        await handOff()
        await record('handed_off', 'model_handoff')
        return
      }
      if (goals.kind === 'instructions') goalGuidance = goals
    }

    // Ground the reply in the account's knowledge base (best-effort). The
    // search reads every customer turn since the last reply, so a question
    // split over two messages ("Do you deliver to Pune?", "and how much?")
    // still finds its page. Turns already answered are left out: their
    // matches would lift the confidence score of an unrelated new question.
    const scored = await retrieveKnowledgeScored(
      db,
      accountId,
      config,
      recent,
      KNOWLEDGE_REPLY_CANDIDATES,
      'customer',
    )
    // "Hand off when nothing in knowledge matched": no model call, so the hold is released.
    // A saved question that matched but could not be sent as written counts as knowledge; a merely near one does not.
    if (noKnowledgeHandoff(rules, scored.chunks.length + (exact?.match ? 1 : 0))) {
      await releaseAi(reservation)
      await noteUnanswered(accountId, question, conversationId, contactId)
      await handOff(undefined, { unknown: true })
      await record('handed_off', 'no_knowledge')
      return
    }
    // Live shop records for this customer (products matching their message, their own orders
    // and bookings), quoted as data in the prompt. Best-effort: a failed read never costs the reply.
    // v1.5-d: buttons, lists and the agent's allowed messages. Null, without a query, unless the switch and the agent's own are on.
    const allowedRich = await loadRichContext({ accountId, role: 'owner' }, agent, channel, getWorkerPrisma(), contactId)
    // v1.5-e: when files may be sent too, the products' photos come with their lines. v1.5-f: when the agent may sell,
    // the shop items (S1 to S6) too.
    // v1.5-i: a website visitor is anonymous: the public catalogue only, never a contact's orders or bookings.
    const { block: customerData, photos, items } = webchat
      ? { block: await loadPublicCatalogueContext(accountId, question), photos: [], items: [] }
      : allowedRich?.media || allowedRich?.selling
      ? await loadCustomerContextForReply(accountId, contactId, conversationId, question, earlierProductText(messages),
        { photos: !!allowedRich.media, items: !!allowedRich.selling })
      : { block: await loadCustomerContext(accountId, contactId, question), photos: [], items: [] }
    const rich = allowedRich && (photos.length || items.length)
      ? { ...allowedRich, ...(photos.length ? { photos } : {}), ...(items.length ? { items } : {}) } : allowedRich

    // v3.4-d: ticked fields of the outside CRM with the deal's stage, and the deal steps this reply may take. Loaded only while their switch
    // is on, best-effort, and never for a website visitor. A step needs the inbound's id: it is taken once per customer message.
    const crmRecords = !webchat && aiCrmReadEnabled()
      ? await (await import('./crm-reply-context')).loadCrmForReply(accountId, contactId, conversationId) : null
    const dealSteps = !webchat && inboundMessageId && aiDealStagesEnabled()
      ? await (await import('./deal-moves')).loadDealMoves(accountId, contactId) : null

    // Platform rules first, then the operator's profile, then knowledge
    // quoted as untrusted reference material (see agent-profile.ts).
    // A goal's guidance joins the operator instructions (never customer text).
    const goalText = goalGuidance?.instructions ?? null
    const promptProfile = agentProfile && goalText
      ? { ...agentProfile, instructions: [agentProfile.instructions?.trim() || config.systemPrompt?.trim() || '', goalText].filter(Boolean).join('\n\n') }
      : agentProfile
    // The plan's per-reply budget (ai_context_tokens): the conversation first, then as much knowledge as fits.
    const contextTokens = await loadReplyContextTokens({ accountId, role: 'owner' }, getWorkerPrisma())
    const context = contextTokens === null ? null : { tokens: contextTokens, history: messages }
    // Sources and confidence evidence cover only the excerpts the prompt quotes.
    const { knowledge, retrieval, citations } = quotedWithExact(scored, exact, context)
    const systemPrompt = buildAgentSystemPrompt(promptProfile, {
      mode: 'auto_reply',
      knowledge,
      context,
      legacyPrompt: goalText && !agentProfile ? [config.systemPrompt?.trim(), goalText].filter(Boolean).join('\n\n') : config.systemPrompt,
      agent: agent && !agent.is_default ? { name: agent.name, role: agent.role } : null,
      customerData,
      channel,
      ...(rich ? { richReplies: richPromptSection(rich) } : {}),
      ...(dealSteps ? { dealSteps: dealSteps.rule } : {}),
      ...(crmRecords ? { crmRecords: crmRecords.section } : {}),
    })

    // Personal data in customer messages is masked before it leaves for the provider.
    event.provider = config.provider
    event.model = config.model
    event.sources = citations ?? []
    let generated: Awaited<ReturnType<typeof generateReply>>
    try {
      generated = await generateReply({
        config,
        systemPrompt,
        messages: redactChat(messages).messages,
      })
    } catch (error) {
      modelFailed = true
      await failAi(reservation, error, promptCharsOf(systemPrompt, messages))
      throw error
    }
    const { text: rawText, handoff, noAnswer, usage } = generated

    // Settle the AI message and the tokens spent on the account's BYO key
    // (with the ai_usage_log row), whatever happens next: the provider call
    // happened either way. settleAi never throws.
    const log = usageLog({
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
      estimate: { promptChars: promptCharsOf(systemPrompt, messages), outputChars: rawText.length },
    })
    await settleAi(reservation, { tokens: log.totalTokens, log })
    Object.assign(event, { promptTokens: log.promptTokens, completionTokens: log.completionTokens, totalTokens: log.totalTokens })

    if (!await eligible()) { await record('skipped', await staleReason()); return }

    // Both control phrases are stripped (parseGeneration and
    // assessConfidence) before anything can be sent.
    const action = rich ? generated.action ?? null : null
    const confidence = assessConfidence({
      // The model only chose an allowed message: that message's own words are checked, and go as text if it cannot.
      reply: rawText || assetText(action, rich),
      handoff,
      noAnswer,
      retrieval,
      threshold: autoReplyThreshold(rules?.confidence_threshold ?? 0, retrieval),
    })
    event.confidence = confidence.score
    // Chat-ready text: one copy of a repeated answer, and the channel's own
    // formatting instead of markdown: WhatsApp's marks, or plain text on
    // Instagram, website chat and Messenger (guards below then check the final text).
    let text = !whatsapp ? toInstagramText(confidence.text) : toWhatsAppText(confidence.text)
    const lowConfidence = confidence.reason === 'low_score' && (rules?.on_low_confidence ?? false)
    const handingOff = !confidence.confident && (confidence.reason !== 'low_score' || lowConfidence)
    // The question the agent could not answer goes to the Learnings list
    // (stored, never logged).
    if (handingOff) await noteUnanswered(accountId, question, conversationId, contactId)

    let plan: RichPlan | null = null
    if (!handingOff) {
      // Output guards: no medical advice, no claim that a payment, refund,
      // attendance, shipment or delivery happened, no unreadable script for a
      // health-type workspace, and only allowed links. A blocked answer is
      // never sent; the conversation goes to a human instead.
      const health = hasUncoveredScript(text) ? await healthWorkspace(accountId, profile) : false
      const allow = urlAllowlist({ citations, profile, legacyPrompt: config.systemPrompt })
      const allowed = goalGuidance?.allowedUrls.length ? { ...allow, urls: [...allow.urls, ...goalGuidance.allowedUrls] } : allow
      const guarded = guardCustomerText(text, { allow: allowed, healthWorkspace: health })
      if (!guarded.ok) {
        logAiEvent({ feature: 'auto_reply', reason: 'guard_blocked', accountId, flags: guarded.flags })
        await handOff('guard_blocked')
        await record('handed_off', 'guard_blocked', { guardFlags: guarded.flags })
        return
      }
      text = guarded.text
      event.guardFlags = guarded.flags
      // v3.4-d: the stage of the deal is for the AI only. An answer that tells it is withheld, like the ones above.
      const stages = [...(crmRecords?.stage ? [crmRecords.stage] : []), ...(dealSteps?.stages ?? [])]
      if (stages.length && (await import('./crm-reply-context')).tellsStage(`${text}\n${action ? JSON.stringify(action) : ''}`, stages)) {
        logAiEvent({ feature: 'auto_reply', reason: 'deal_stage_told', accountId })
        await handOff('guard_blocked')
        await record('handed_off', 'guard_blocked')
        return
      }
      if (!text.trim()) { await handOff('guard_blocked'); await record('handed_off', 'guard_blocked'); return }
      if (rich && action) {
        plan = await planReply({ accountId, role: 'owner' }, {
          action, context: rich, text, allow: allowed, healthWorkspace: () => healthWorkspace(accountId, profile),
          reply: { conversationId, contactId, inboundMessageId },
        }, getWorkerPrisma())
      }
      // v1.5-g: the payment link of the order this reply took has an unclear outcome: nothing is sent, a person takes over.
      if (plan?.kind === 'handoff') { await handOff(undefined, { unknown: true }); await record('handed_off', 'payment_unclear'); return }
      // The model wrote only the block for a file or photo that cannot go now: its name alone would mean nothing to the customer.
      if (!plan && !rawText && choseFile(action, rich)) { await handOff('guard_blocked'); await record('handed_off', 'guard_blocked'); return }
    }

    if (handingOff) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent. With the v1.5-c switch on, the agent may
      // first send its hand-over message and choose who gets the chat.
      await handOff(undefined, { unknown: true })
      await record('handed_off', CONFIDENCE_HANDOFF_REASON[confidence.reason])
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed', { code: (claimErr as { code?: string }).code ?? null })
      await closeAiOrderOfPlan(accountId, plan)
      await unavailable()
      await record('skipped', 'claim_failed')
      return
    }
    // v1.5-g: the reply certainly does not go, so the order a payment link plan took is closed (closeAiOrderOfPlan).
    if (claimed !== true) { await closeAiOrderOfPlan(accountId, plan); await unavailable(); await record('skipped', 'slot_lost'); return }
    slotClaimed = true

    if (!await eligible()) { await closeAiOrderOfPlan(accountId, plan); await record('skipped', await staleReason()); return }
    // The sender repeats this after credentials/recipient lookup and on retries.
    const beforeSend = async () => {
      if (!await eligible()) {
        staleBeforeSend = true
        throw new Error('AI conversation eligibility changed before sending')
      }
    }

    const repliedReason: ReplyEventReason = confidence.confident ? 'answered' : 'answered_low_confidence'
    let visible = plan?.kind === 'instagram' || plan?.kind === 'webchat' ? plan.visible : text
    const onSent = (sent: string) => { sentReply = { text: sent, reason: repliedReason } }
    if (webchat) {
      // v1.5-i: stored once, keyed by the inbound message (a replayed job stores nothing more); chips ride on the answer.
      try {
        await sendWebchatAiReply({
          accountId, conversationId, contactId, text: plan?.kind === 'webchat' ? plan.text : text,
          ...(plan?.kind === 'webchat' ? { chips: plan.titles } : {}), key: `ai:${inboundMessageId ?? ''}`, beforeSend,
          refuseWhileFlowRuns: webchatFlowGuard,
        })
      } catch (error) {
        if (!(error instanceof WebchatAiRefusal)) throw error
        console.info('[ai auto-reply] skipped', { reason: `webchat_${error.code}` })
        if (error.code === 'invalid') { await handOff('guard_blocked'); await record('handed_off', 'guard_blocked'); return }
        await record('skipped', 'stale')
        return
      }
      onSent(visible)
    } else if (instagramSend) {
      // The Instagram sender: window, account and the 1000-byte limit, checked
      // before the send (a refusal is a certain "not sent").
      let prepared: PreparedInstagramAiReply
      try {
        // The answering agent's own buttons ride on the answer (the model's instead, when it offered some); never on a holding or handoff message.
        prepared = await instagramSend.prepareInstagramAiReply(accountId, conversationId, text,
          { quickReplies: plan?.kind === 'instagram' ? plan.titles : agent?.instagram_quick_replies ?? [] })
      } catch (error) {
        const code = instagramSend.instagramRefusalCode(error)
        if (!code) throw error
        console.info('[ai auto-reply] skipped', { reason: code })
        // An answer over Instagram's text limit is withheld, like a guarded one: a person answers.
        if (code === 'invalid_request') { await handOff('guard_blocked'); await record('handed_off', 'guard_blocked'); return }
        await record('skipped', code === 'instagram_window_closed' ? 'stale' : 'number_disconnected')
        return
      }
      await instagramSend.sendInstagramAiReply(prepared, { beforeSend, onSent: () => onSent(visible) })
    } else if (messengerSend) {
      // v2.3-g: one outbound intent keyed by the customer's message: an unclear send is kept for "Needs review", never repeated.
      try {
        await messengerSend.sendMessengerAiReply(await messengerSend.prepareMessengerAiReply(accountId, conversationId, text),
          { key: replyIntentKey(inboundMessageId ?? newRequestKey()), beforeSend, onSent: () => onSent(visible) })
      } catch (error) {
        const code = messengerSend.messengerRefusalCode(error)
        if (!code) throw error
        console.info('[ai auto-reply] skipped', { reason: code })
        // Too long for Messenger: withheld, like a guarded answer, and a person answers.
        if (messengerSend.messengerTextRefused(code)) { await handOff('guard_blocked'); await record('handed_off', 'guard_blocked'); return }
        await record('skipped', messengerSend.messengerSkipReason(code))
        return
      }
    } else {
      try {
        visible = await sendWhatsAppReply({
          accountId, userId: configOwnerUserId, conversationId, contactId, inboundMessageId, text, plan, beforeSend, onSent,
          textFromTemplate: !rawText && choseTemplate(action, rich),
          textFromFile: !rawText && choseFile(action, rich),
        })
      } catch (error) {
        if (!(error instanceof TemplateConsentError || error instanceof FileNotSentError)) throw error
        // The contact opted out meanwhile and the answer was only a template, or the file the answer was only the name of
        // was refused: withheld, and a person answers.
        await handOff('guard_blocked')
        await record('handed_off', 'guard_blocked')
        return
      }
    }
    // v3.4-d: the reply certainly went out (onSent), so the one step the model named among those it was offered is taken now.
    const step = sentReply ? dealSteps?.offers.find((offer) => offer.id === generated.dealStep) : undefined
    if (step && inboundMessageId) {
      await (await import('./deal-moves')).takeDealStep({ accountId, conversationId, contactId, inboundMessageId, offer: step })
    }
    await record('replied', repliedReason, { replyText: visible })
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed', { error: err instanceof Error ? err.name : 'unknown' })
    const reply = sentReply as { text: string; reason: ReplyEventReason } | null
    // Refused only because Instagram limits the account: certainly not sent, so it is tried again later (backlog 262).
    if (instagram && !reply && heldByLimit(err)) {
      const paused = await chatPausedUntil(accountId, conversationId).catch(() => null)
      if (await deferRateLimited(args, retryAttempt, paused?.getTime() ?? Date.now() + RATE_PAUSE_MS, true)) {
        if (slotClaimed) await giveBackReplySlot(accountId, conversationId)
        await record('skipped', 'rate_limited_retry')
        return
      }
    }
    // The model failed (provider down, bad key, timeout) on a chat the AI owns
    // (WhatsApp or Instagram): the customer is not left in silence. One holding
    // message (no reply was sent or started, so it never follows an uncertain
    // send), then the chat goes to a person.
    if (modelFailed) {
      await sendHoldingMessage()
      try {
        await pauseForHuman('AI agent handed off: the AI reply failed and the customer was told the team will reply. A human should review the latest customer message.', handoffAgentId)
      } catch (handoffError) {
        console.error('[ai auto-reply] failure handoff failed', { error: handoffError instanceof Error ? handoffError.name : 'unknown' })
      }
    }
    try { await unavailable() } catch (handoffError) {
      console.error('[ai auto-reply] unavailable handoff failed', { error: handoffError instanceof Error ? handoffError.name : 'unknown' })
    }
    // Never the error message: a reason code only. An agent pausing the bot
    // during the send is an ownership change, like the sender's last check.
    if (!gatePassed) return
    if (reply) await record('replied', reply.reason, { replyText: reply.text })
    else if (staleBeforeSend || err instanceof BotRepliesPausedError) await record('skipped', await staleReason())
    else await record('error', 'dispatch_failed')
  }
}

/**
 * The conversation when the AI may answer in it: no person owns it, it is not in
 * Spam (spam-a: a queued reply stops before the model call), the bot is on, the 24-hour window is open (the same window on WhatsApp, Instagram and Messenger) and the
 * contact did not opt out of every automated message, on Messenger: of Messenger (v2.3-g).
 */
async function aiOwnedConversation(db: ReturnType<typeof databaseAdmin>, accountId: string, conversationId: string, contactId: string) {
  const columns = 'assigned_agent_id, ai_autoreply_disabled, ai_reply_count, bot_paused, last_customer_message_at, channel'
  const { data, error } = await db.from('conversations')
    .select(spamProtectionEnabled() ? `${columns}, spam_at` : columns)
    .eq('id', conversationId).eq('account_id', accountId).eq('contact_id', contactId).maybeSingle()
  if (error || !data || data.assigned_agent_id || data.bot_paused || data.ai_autoreply_disabled || (spamProtectionEnabled() && data.spam_at)) return null
  if (!getSessionWindow(data.last_customer_message_at, Date.now()).active) {
    // Reason code only: an Instagram thread past its window gets nothing automated.
    if (data.channel === 'instagram') console.info('[ai auto-reply] skipped', { reason: 'instagram_window_closed' })
    return null
  }
  // v1.1-i: opted out of every automated message (WhatsApp only), so no model call and no hand-off.
  if (await automatedConsentRefusal(accountId, { conversationId }, 'automated')) {
    console.info('[ai auto-reply] skipped', { reason: 'contact_opted_out' })
    return null
  }
  // `contactId` is the chat's own now: a chat that moved to another contact was not found above.
  if (data.channel === 'messenger' && await messengerAutomationRefusal(accountId, contactId)) return null
  return data
}

/** Whether the AI answers on any channel at all. */
const anyAutoReplyOn = (config: AiConfig): boolean => (['whatsapp', 'instagram', 'webchat', 'messenger'] satisfies AgentChannel[]).some((channel) => autoReplyOn(config, channel))

/**
 * The auto-reply switch for a conversation's channel (legacy rows without a channel are WhatsApp). A website chat needs
 * WEBCHAT_AI_ENABLED and the workspace's website chat switch (v1.5-i); the widget's own switch is checked after the gate.
 */
export const autoReplyOn = (config: AiConfig, channel: unknown): boolean =>
  isWebchat(channel) ? webchatAiEnabled() && config.webchatAutoReplyEnabled === true
    // v2.3-g: the Page's own choice of an agent is read with the agents (pickAgentTx).
    : channel === 'messenger' ? messengerAutomationEnabled() && config.messengerAutoReplyEnabled === true : channel === 'instagram' ? config.instagramAutoReplyEnabled === true : config.autoReplyEnabled

/**
 * A photo, voice note, video, document or location the agent cannot read,
 * in a conversation it would otherwise answer: one 'skipped / media_only'
 * ('voice_unreadable' for a voice note without clear words, 'voice_superseded' for one a newer text replaced, v1.5-b) activity-log row, so the owner can see why the AI stayed quiet. Nothing is
 * sent and nothing is handed off (the inbox lifecycle already queues the
 * conversation for a person). Best-effort: never throws, logs reason codes only.
 */
export async function recordUnreadableInbound(args: Pick<DispatchArgs, 'accountId' | 'conversationId' | 'contactId' | 'configOwnerUserId' | 'inboundMessageId'>,
  reason: 'media_only' | 'voice_unreadable' | 'voice_superseded' = 'media_only'): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId, inboundMessageId } = args
  try {
    const db = databaseAdmin({ accountId, userId: configOwnerUserId, role: 'owner' })
    const config = await loadAiConfig(db, accountId)
    if (!config || !anyAutoReplyOn(config)) return
    const conversation = await aiOwnedConversation(db, accountId, conversationId, contactId)
    if (!conversation || !autoReplyOn(config, conversation.channel)) return
    // v1.5-i: a website chat whose widget has AI replies off (or no longer serves) would never be answered: no row.
    if (isWebchat(conversation.channel) && !(await webchatAiReady(accountId, conversationId))) return
    await recordReplyEvent({ accountId, conversationId, contactId, inboundMessageId: inboundMessageId ?? null, outcome: 'skipped', reason })
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'media_only_record_failed', accountId, error })
  }
}

/**
 * Queue the delayed retry of a rate-limited inbound, run just after the
 * limiter's window resets. The job key uses our own message row id: on the
 * website chat the message id is chosen by the visitor's browser. True when queued; false when there is nothing to
 * retry against (no inbound ids), the retries are used up, or the enqueue
 * failed (logged as a reason code only).
 */
async function deferRateLimited(args: DispatchArgs, attempt: number, resetAt: number, limited = false): Promise<boolean> {
  if (!args.inboundMessageId || !args.inboundRowId || (!limited && attempt >= MAX_RATE_LIMIT_RETRIES)) return false
  const next = limited ? attempt : attempt + 1
  const limitWaits = (args.limitWaits ?? 0) + (limited ? 1 : 0)
  const delayMs = Math.max(5_000, resetAt - Date.now()) + Math.floor(Math.random() * 5_000)
  try {
    await enqueueJob(AI_AUTO_REPLY_RETRY_JOB, {
      conversationId: args.conversationId,
      contactId: args.contactId,
      configOwnerUserId: args.configOwnerUserId,
      inboundMessageId: args.inboundMessageId,
      messageId: args.inboundRowId,
      requireHandoffOnUnavailable: args.requireHandoffOnUnavailable === true,
      attempt: next,
      ...(limitWaits ? { limitWaits } : {}),
    }, {
      tenantId: args.accountId,
      runAt: new Date(Date.now() + delayMs),
      dedupeKey: `ai-autoreply-retry:${args.inboundRowId}:${next}${limitWaits ? `:${limitWaits}` : ''}`,
      maxAttempts: 3,
    })
    return true
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'retry_enqueue_failed', accountId: args.accountId, error })
    return false
  }
}

/** The reply a claimed slot was for certainly did not go and is tried again later (backlog 262), when it takes a slot again. */
async function giveBackReplySlot(accountId: string, conversationId: string): Promise<void> {
  await withTenant({ accountId, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE conversations SET ai_reply_count=ai_reply_count-1
    WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid AND ai_reply_count>0`, getWorkerPrisma())
    .catch((error: unknown) => logAiEvent({ feature: 'auto_reply', reason: 'slot_not_returned', accountId, error }))
}

/**
 * Queue the burst wait: the same dispatch, AI_BURST_WAIT_MS from now, keyed by
 * our own message row id (as deferRateLimited). True when
 * queued; false without inbound ids or when the enqueue failed (logged as a
 * reason code only), and the caller answers straight away.
 */
async function deferForBurst(args: DispatchArgs): Promise<boolean> {
  if (!args.inboundMessageId || !args.inboundRowId) return false
  try {
    await enqueueJob(AI_AUTO_REPLY_BURST_JOB, {
      conversationId: args.conversationId,
      contactId: args.contactId,
      configOwnerUserId: args.configOwnerUserId,
      inboundMessageId: args.inboundMessageId,
      messageId: args.inboundRowId,
      requireHandoffOnUnavailable: args.requireHandoffOnUnavailable === true,
    }, {
      tenantId: args.accountId,
      runAt: new Date(Date.now() + AI_BURST_WAIT_MS),
      dedupeKey: `ai-autoreply-burst:${args.inboundRowId}`,
      maxAttempts: 3,
    })
    return true
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'burst_enqueue_failed', accountId: args.accountId, error })
    return false
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The job payload's ids, or an error naming the job. */
function inboundJobIds(payload: Record<string, unknown>, job: string) {
  const { conversationId, contactId, configOwnerUserId, inboundMessageId, messageId } = payload
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)
    || typeof contactId !== 'string' || !UUID.test(contactId)
    || typeof configOwnerUserId !== 'string' || !UUID.test(configOwnerUserId)
    || typeof messageId !== 'string' || !UUID.test(messageId)
    || typeof inboundMessageId !== 'string' || !inboundMessageId || inboundMessageId.length > 256) throw new Error(`Invalid AI auto-reply ${job} payload`)
  return { conversationId, contactId, configOwnerUserId, inboundMessageId, messageId }
}

/**
 * The 'ai.auto_reply_burst' job: answer the inbound after the burst wait. The
 * dispatch runs under the inbound's stage checkpoint `ai_reply_burst` (a
 * re-leased job never sends twice) and drops itself when a newer message came
 * in. What the webhook worker did after an immediate reply happens here
 * instead: an answered chat is marked as bot-owned (no first-reply clock), and
 * a chat the AI left for a person gets the away message when it is out of
 * hours (the same once-only `away_message` stage), unless the agent's hand-over
 * message went out or may have (v1.5-c): one message is enough. A superseded or failed
 * dispatch does neither: the newer message's job, or the holding message, speaks.
 * A chat from a tracked link that let the AI go first is then given to the link's person, else to the contact's owner.
 */
export async function handleAutoReplyBurstJob(accountId: string, payload: Record<string, unknown>, assertLease: () => void = () => {}, lastAttempt = false): Promise<void> {
  const ids = inboundJobIds(payload, 'burst')
  const { runInboundStage } = await import('@/lib/whatsapp/ingest')
  const result = await runInboundStage(accountId, ids.messageId, 'ai_reply_burst', async () => {
    let recorded: AiTurn = null
    await dispatchInboundToAiReply({
      accountId, conversationId: ids.conversationId, contactId: ids.contactId,
      configOwnerUserId: ids.configOwnerUserId, inboundMessageId: ids.inboundMessageId,
      inboundRowId: ids.messageId,
      routingChecked: true,
      requireHandoffOnUnavailable: payload.requireHandoffOnUnavailable === true,
      onRecorded: (outcome, reason, messaged) => { recorded = { outcome, reason, ...(messaged ? { messaged: true as const } : {}) } },
    })
    return recorded as AiTurn
  }, assertLease).catch(routeThenRethrow(accountId, ids, 'ai_reply_burst', lastAttempt))
  if (result?.outcome !== 'replied') await routeAfterAiTurn(accountId, ids, result)
  if (!result || result.reason === 'stale' || result.outcome === 'error') return
  // Backlog 262: the answer still comes, so nobody is away.
  if (result.reason === 'rate_limited_retry' && instagramLimitProtectionEnabled()) return
  const input = { accountId, conversationId: ids.conversationId, contactId: ids.contactId, messageId: ids.messageId }
  if (result.outcome === 'replied') {
    // Routing text is not needed: a chat the AI answered returns before any routing rule.
    const { applyInboundLifecycle } = await import('@/lib/inbox/lifecycle')
    await applyInboundLifecycle({ ...input, text: '' })
    return
  }
  if (result.messaged) return
  const { sendAwayMessage } = await import('@/lib/inbox/away-message')
  await runInboundStage(accountId, ids.messageId, 'away_message', () => sendAwayMessage({ ...input, userId: ids.configOwnerUserId }), assertLease)
}

type AiTurn = { outcome: ReplyEventOutcome; reason: ReplyEventReason; messaged?: true } | null

/**
 * The AI's turn ended without an answer: a chat whose tracked link (v1.3-k), campaign (backlog 71) or contact's owner (A03) waited for
 * it now goes to that person or the routing rules. The lifecycle leaves every other chat alone, also one a newer message took over. Not while the
 * rate-limit retry still has to answer. Local and idempotent, so a repeated job needs no checkpoint.
 */
async function routeAfterAiTurn(accountId: string, ids: { conversationId: string; contactId: string; messageId: string }, turn: AiTurn): Promise<void> {
  if (!(chatSourceTrackingEnabled() || campaignReplyRoutingEnabled() || teamToolsEnabled()) || turn?.reason === 'rate_limited_retry') return
  const { applyInboundLifecycle } = await import('@/lib/inbox/lifecycle')
  await applyInboundLifecycle({ accountId, conversationId: ids.conversationId, contactId: ids.contactId, messageId: ids.messageId, text: '', aiTurn: 'ended' })
}

/**
 * A worker that stopped after the agent's hand-over message (v1.5-c) but before the pause: the customer was told that a
 * person will reply, or may have been, so the chat is paused now. Why the AI stood down is not known any more, so the
 * person in the AI settings gets it. A chat that is already paused or taken is left alone. Never throws.
 */
async function pauseAfterInterruptedHandoff(accountId: string, ids: { conversationId: string; contactId: string; inboundMessageId: string }): Promise<void> {
  if (!aiFallbackMessageEnabled()) return
  try {
    const { handoffIntentKey } = await import('./handoff-message')
    const [handoff] = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{ agent_id: string | null }[]>`
      SELECT (SELECT handoff_agent_id::text FROM ai_configs WHERE account_id=${accountId}::uuid LIMIT 1) AS agent_id
      FROM outbound_intents WHERE account_id=${accountId}::uuid AND status IN ('accepted','unknown','dispatching')
        AND idempotency_key=${`${accountId}:${handoffIntentKey(ids.inboundMessageId)}`}`, getWorkerPrisma())
    if (!handoff) return
    await pauseConversationForStaff(databaseAdmin({ accountId, role: 'owner' }), {
      accountId, conversationId: ids.conversationId, contactId: ids.contactId, summary: HANDOFF_INTERRUPTED_SUMMARY, handoffAgentId: handoff.agent_id,
    })
  } catch (error) {
    logAiEvent({ feature: 'handoff', reason: 'pause_failed', accountId, error })
  }
}

/**
 * An AI send with an unclear result is never repeated, so a person takes the chat; so does a job that failed before any send on its
 * last attempt (A03, while its switch is on), as no other run would route the chat. Not when an earlier attempt finished the AI's
 * `stage` with an answer, or with a retry that still has to answer. The error still goes on to Needs review.
 */
const routeThenRethrow = (accountId: string, ids: { conversationId: string; contactId: string; messageId: string; inboundMessageId: string }, stage: string, lastAttempt: boolean) =>
  async (error: unknown): Promise<never> => {
    if (error instanceof UncertainDispatchError) {
      await pauseAfterInterruptedHandoff(accountId, ids)
      await routeAfterAiTurn(accountId, ids, null)
    } else if (lastAttempt && teamToolsEnabled()) {
      const { completedInboundStage } = await import('@/lib/whatsapp/ingest')
      const done = await completedInboundStage<AiTurn>(accountId, ids.messageId, stage)
      if (done?.result?.outcome !== 'replied') await routeAfterAiTurn(accountId, ids, done?.result ?? null)
    }
    throw error
  }

/**
 * The 'ai.auto_reply_retry' job: re-run the dispatch for the deferred inbound.
 * It runs under the inbound's stage checkpoint `ai_reply_retry:<attempt>`, so a
 * job leased again after a crash or an expired lease mid-send stops for
 * reconciliation instead of sending the reply a second time.
 */
export async function handleAutoReplyRetryJob(accountId: string, payload: Record<string, unknown>, assertLease: () => void = () => {}, lastAttempt = false): Promise<void> {
  const { conversationId, contactId, configOwnerUserId, inboundMessageId, messageId } = inboundJobIds(payload, 'retry')
  const { attempt, limitWaits = 0 } = payload
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < (limitWaits ? 0 : 1) || attempt > MAX_RATE_LIMIT_RETRIES
    || typeof limitWaits !== 'number' || !Number.isInteger(limitWaits) || limitWaits < 0) throw new Error('Invalid AI auto-reply retry payload')
  const { runInboundStage } = await import('@/lib/whatsapp/ingest')
  const stage = `ai_reply_retry:${attempt}${limitWaits ? `:${limitWaits}` : ''}`
  const result = await runInboundStage(accountId, messageId, stage, async () => {
    let recorded: AiTurn = null
    await dispatchInboundToAiReply({
      accountId, conversationId, contactId, configOwnerUserId, inboundMessageId,
      inboundRowId: messageId,
      routingChecked: true,
      requireHandoffOnUnavailable: payload.requireHandoffOnUnavailable === true,
      retryAttempt: attempt,
      limitWaits,
      onRecorded: (outcome, reason) => { recorded = { outcome, reason } },
    })
    return recorded as AiTurn
  }, assertLease).catch(routeThenRethrow(accountId, { conversationId, contactId, messageId, inboundMessageId }, stage, lastAttempt))
  if (result?.outcome !== 'replied') await routeAfterAiTurn(accountId, { conversationId, contactId, messageId }, result)
}

/** The internal note staff see when the workspace's monthly AI token cap stopped a reply. */
export const PLAN_CREDITS_SUMMARY = "AI agent handed off: the plan's AI credits are used up. A human should review the latest customer message."
export const WORKSPACE_CAP_SUMMARY ="AI agent handed off: this workspace's monthly AI token cap is reached. A human should review the latest customer message."

/** The activity-log reason for a handoff decided by assessConfidence. */
const CONFIDENCE_HANDOFF_REASON: Record<ConfidenceReason, ReplyEventReason> = {
  low_score: 'low_confidence',
  handoff: 'model_handoff',
  no_answer: 'no_answer',
  empty: 'empty_reply',
  // Not reached (an answered turn is never handed off); kept so every reason maps.
  answered: 'low_confidence',
}

/**
 * The profile's threshold. Without retrieval evidence (no knowledge
 * base, or nothing matched) a threshold above 0.5 could never pass, so
 * it is capped there: the model's own control phrases decide.
 */
export function autoReplyThreshold(threshold: number, retrieval: RetrievalScores | null): number {
  const t = Number.isFinite(threshold) ? Math.min(1, Math.max(0, threshold)) : 0
  const evidence = Boolean(retrieval && ((retrieval.semanticDistances?.length ?? 0) + (retrieval.lexicalRanks?.length ?? 0)))
  return evidence ? t : Math.min(t, 0.5)
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof databaseAdmin>,
  accountId: string,
  conversationId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    // The number the inbound arrived on: the conversation's number.
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
      conversationId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing)', { error: err instanceof Error ? err.name : 'unknown' })
  }
}

/** Health-type workspace (fail closed: true when it cannot be read). */
export async function healthWorkspace(accountId: string, profile: AgentProfile | null): Promise<boolean> {
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => isHealthWorkspace(tx, accountId, profile), getWorkerPrisma())
  } catch {
    return true
  }
}

/** The agent profile, read with the worker role. Best-effort: null on any failure. */
async function loadProfile(accountId: string): Promise<AgentProfile | null> {
  try {
    return await withTenant({ accountId, role: 'owner' }, (tx) => loadAgentProfileTx(tx, accountId), getWorkerPrisma())
  } catch (err) {
    console.warn('[ai auto-reply] agent profile unavailable (using defaults):', err instanceof Error ? err.name : 'unknown')
    return null
  }
}

/**
 * Record the customer's question for the Learnings list. Best-effort:
 * a failure never blocks the handoff. The question is customer content,
 * so only the error name is logged.
 */
async function noteUnanswered(accountId: string, question: string, conversationId: string, contactId: string): Promise<void> {
  if (!question.trim()) return
  try {
    await withTenant({ accountId, role: 'owner' },
      (tx) => recordUnanswered(tx, { accountId, question, conversationId, contactId }), getWorkerPrisma())
  } catch (err) {
    console.warn('[ai auto-reply] recording an unanswered question failed:', err instanceof Error ? err.name : 'unknown')
  }
}
