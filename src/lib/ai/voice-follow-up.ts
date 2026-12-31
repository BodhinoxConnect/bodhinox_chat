// 'ai.voice_followup' (v1.5-b): the bots' turn for a customer voice note no flow, automation or menu took, once it is written
// out (or three minutes passed). The text counts as if it was typed: keyword flows, then keyword automations, then the AI, and
// the first that answers ends it. Each runs under the note's own inbound stage checkpoint, so a repeated job never sends twice
// and an unclear send goes to Needs review. Then comes what the inbound job held back: routing and the away message. A person
// who took the chat or wrote in it, a paused bot or a newer typed message means no bot answers. A sensitive question goes to
// staff, as for typed text. Logs hold codes and ids only.

import { customKeywords, workerConsentSettings } from '@/lib/contacts/channel-consent'
import type { CustomConsentKeywords } from '@/lib/contacts/consent'
import { whatsappConsentSettingsEnabled, workerWhatsAppConsentSettings } from '@/lib/contacts/consent-settings'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { isTypedStoryReply } from '@/lib/instagram/ai-readable'
import { pauseActive } from '@/lib/inbox/pause-state'
import { spamProtectionEnabled } from '@/lib/inbox/spam/config'
import { teamToolsEnabled } from '@/lib/inbox/team-tools'
import { UncertainDispatchError } from '@/lib/jobs/dispatch'
import { logAiEvent } from './log'
import type { ReplyEventOutcome } from './reply-event-codes'
import { routeSensitiveInbound } from './route-to-staff'
import { parseVoiceFollowUpPayload, type VoiceFollowUpPayload } from './transcribe/job-contract'
import { transcriptsAvailable } from './transcribe/repo'
import { voiceRepliesEnabled } from './voice-flag'
import { usableTranscript } from './voice-note'
import { markForAiReply } from './voice-transcripts'

const WINDOW_MS = 24 * 3_600_000

export interface VoiceState {
  receivedAt: Date
  /** The customer deleted the note: no bot and no away message, but the chat held back for it is still routed. */
  deleted: boolean
  channel: string
  contactId: string
  status: string
  spam: boolean
  blocked: boolean
  instagramOptedOut: boolean
  assigned: boolean
  paused: boolean
  /** The switches and the workspace still allow it. */
  available: boolean
  /** The customer typed or tapped something after the note: that message is answered instead. An emoji reaction to a story is not. */
  newerTyped: boolean
  /** A newer voice note was written out first and handed to the bots: its own turn decides who gets the chat. */
  newerVoice: boolean
  /** A team member wrote after the note. */
  newerTeam: boolean
  /** Anything newer from the customer or the team. */
  newerAny: boolean
  transcriptStatus: string | null
  /** The text the bots may act on (usableTranscript); null when there is none. */
  spoken: string | null
}

export type VoiceOutcome = 'gone' | 'deleted' | 'stand_down' | 'unreadable' | 'ready'

/** What to do with the note; a null state is a message or chat that is missing or another workspace's. */
export function voiceOutcome(state: VoiceState | null, now: Date = new Date()): VoiceOutcome {
  if (!state || state.blocked || state.spam || state.status === 'closed' || now.getTime() - state.receivedAt.getTime() >= WINDOW_MS) return 'gone'
  if (state.deleted) return 'deleted'
  if (state.assigned || state.paused || state.newerTyped || state.newerTeam || !state.available
    || state.channel === 'messenger'
    || (state.channel === 'instagram' && state.instagramOptedOut)) return 'stand_down'
  return state.transcriptStatus === 'ready' && state.spoken ? 'ready' : 'unreadable'
}

interface Row {
  created_at: Date; deleted: boolean; channel: string | null; contact_id: string; status: string; spam_at: Date | null
  blocked_at: Date | null; instagram_opted_out_at: Date | null; assigned: boolean
  bot_paused: boolean; bot_paused_until: Date | null; newer_typed: boolean; newer_voice: boolean; newer_team: boolean; newer_any: boolean
  newer_stories: (string | null)[] | null
  transcript_status: string | null; text: string | null
}

/** The note, its chat and what came after it. The contact is the chat's own, so a merge in between is followed. */
async function readState(accountId: string, { conversationId, messageId }: VoiceFollowUpPayload): Promise<VoiceState | null> {
  const loaded = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`
      SELECT m.created_at, (m.deleted_by_customer_at IS NOT NULL OR m.deleted_in_phone_app_at IS NOT NULL) AS deleted, c.channel, c.contact_id::text AS contact_id, c.status, c.spam_at, ct.blocked_at, ct.instagram_opted_out_at,
        c.assigned_agent_id IS NOT NULL AS assigned, c.bot_paused, c.bot_paused_until, tr.status AS transcript_status, tr.text,
        COALESCE(n.typed, false) AS newer_typed, COALESCE(n.voice, false) AS newer_voice, n.stories AS newer_stories, COALESCE(n.team, false) AS newer_team, COALESCE(n.any_message, false) AS newer_any
      FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      LEFT JOIN message_transcripts tr ON tr.account_id=m.account_id AND tr.message_id=m.id
      LEFT JOIN LATERAL (
        SELECT bool_or(x.sender_type='customer' AND x.content_type IN ('text','interactive','interactive_reply','template')
            AND (x.interactive_payload->'contacts') IS NULL) AS typed,
          array_agg(x.content_text) FILTER (WHERE x.sender_type='customer' AND x.content_type='story_reply') AS stories,
          bool_or(x.sender_type='customer' AND x.content_type='audio' AND x.deleted_by_customer_at IS NULL AND x.deleted_in_phone_app_at IS NULL
            AND COALESCE(xt.for_ai_reply AND xt.status='ready', false)) AS voice,
          bool_or(x.sender_type='agent') AS team, true AS any_message
        FROM messages x LEFT JOIN message_transcripts xt ON xt.account_id=x.account_id AND xt.message_id=x.id
        WHERE x.account_id=m.account_id AND x.conversation_id=m.conversation_id AND x.sender_type IN ('customer','agent')
          AND x.content_type<>'system' AND (x.created_at,x.arrival_sequence) > (m.created_at,m.arrival_sequence)
        HAVING count(*) > 0) n ON true
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.conversation_id=${conversationId}::uuid
        AND m.sender_type='customer' AND m.content_type='audio'`
    return row ? { row, available: voiceRepliesEnabled() && await transcriptsAvailable(tx, accountId) } : null
  }, getWorkerPrisma())
  if (!loaded) return null
  const { row, available } = loaded
  const channel = row.channel ?? 'whatsapp'
  return {
    receivedAt: row.created_at, deleted: row.deleted, channel, contactId: row.contact_id, status: row.status,
    spam: spamProtectionEnabled() && row.spam_at !== null, blocked: row.blocked_at !== null,
    instagramOptedOut: row.instagram_opted_out_at !== null, assigned: row.assigned, paused: pauseActive(row), available,
    newerTyped: row.newer_typed || (row.newer_stories ?? []).some((text) => isTypedStoryReply('story_reply', text)), newerVoice: row.newer_voice, newerTeam: row.newer_team, newerAny: row.newer_any, transcriptStatus: row.transcript_status,
    spoken: row.transcript_status === 'ready' && !row.deleted ? usableTranscript(row.text, await ownConsentWords(accountId, channel)) : null,
  }
}

/** The workspace's own STOP and START words on this channel, as for a typed message. */
async function ownConsentWords(accountId: string, channel: string): Promise<CustomConsentKeywords | null> {
  if (channel === 'instagram') return customKeywords(await workerConsentSettings(accountId))
  if (!whatsappConsentSettingsEnabled()) return null
  const own = await workerWhatsAppConsentSettings(accountId)
  return { optOut: own.opt_out_keywords, optIn: own.opt_in_keywords }
}

type Stage = <T>(name: string, action: () => Promise<T>) => Promise<T>

/**
 * How the bots' turn ended. deferred: the AI answers in its burst job; answered: a flow took it, or the AI answered at once;
 * failed: the AI tried and could not, and the customer may have the holding message; unanswered: anything else (a keyword
 * automation that matched too: the lifecycle sees its own messages).
 */
type Turn = 'deferred' | 'answered' | 'failed' | 'unanswered'

/**
 * Keyword flows, keyword automations, then the AI: the first that takes the text ends it. A note any of them took counts as a
 * message the AI can read (markForAiReply), so an AI answer still waiting for an earlier text stands down, as after a typed message.
 */
async function runBots(accountId: string, input: VoiceFollowUpPayload, state: VoiceState, spoken: string, stage: Stage): Promise<Turn> {
  const { conversationId, messageId, inboundMessageId, configOwnerUserId } = input
  const { contactId } = state
  const channel = state.channel === 'instagram' ? 'instagram' as const : 'whatsapp' as const
  const taken = () => markForAiReply(accountId, messageId, { answered: true })
  // An unclear send may have reached the customer, so the note counts as taken then too.
  const ask: Stage = (name, action) => stage(name, action).catch(async (error: unknown) => {
    if (error instanceof UncertainDispatchError) await taken()
    throw error
  })
  const { dispatchInboundToFlows } = await import('@/lib/flows/engine')
  const flow = await ask('voice_flow', () => dispatchInboundToFlows({
    accountId, userId: configOwnerUserId, contactId, conversationId,
    message: { kind: 'text', text: spoken, meta_message_id: inboundMessageId },
    isFirstInboundMessage: false, isNewContact: false, spoken: true,
  }))
  if (flow?.consumed) {
    await taken()
    return 'answered'
  }
  const { runAutomationsForTrigger } = await import('@/lib/automations/engine')
  const matched = await ask('voice_keyword', () => runAutomationsForTrigger({
    accountId, channel, triggerType: 'keyword_match', contactId, context: { message_text: spoken, conversation_id: conversationId },
  }))
  if (matched !== false) {
    await taken()
    return 'unanswered'
  }

  const { dispatchInboundToAiReply, recordUnreadableInbound } = await import('./auto-reply')
  const { pickAgent } = await import('./agents')
  const ids = { accountId, conversationId, contactId, configOwnerUserId, inboundMessageId }
  const pick = await pickAgent(accountId, channel, conversationId)
  if (pick.kind !== 'agent' || pick.agent.answer_voice_notes !== true) {
    await stage('ai_media_skip', () => recordUnreadableInbound(ids))
    return 'unanswered'
  }
  // From here the note replaces an earlier text, and a newer message replaces it.
  await markForAiReply(accountId, messageId)
  return stage('voice_ai', async (): Promise<Turn> => {
    let ended: ReplyEventOutcome | undefined
    const result = await dispatchInboundToAiReply({
      ...ids, inboundRowId: messageId, routingChecked: true, requireHandoffOnUnavailable: input.requireHandoffOnUnavailable, waitForBurst: true,
      onRecorded: (outcome) => { ended = outcome },
    })
    return result === 'deferred' ? 'deferred' : ended === 'replied' ? 'answered' : ended === 'error' ? 'failed' : 'unanswered'
  })
}

export async function handleVoiceFollowUpJob(accountId: string, payload: Record<string, unknown>, assertLease: () => void = () => {}, lastAttempt = false): Promise<void> {
  const input = parseVoiceFollowUpPayload(payload)
  if (!input) {
    logAiEvent({ feature: 'auto_reply', reason: 'invalid_voice_payload', accountId })
    return
  }
  const { conversationId, messageId, configOwnerUserId } = input
  const state = await readState(accountId, input)
  const outcome = voiceOutcome(state)
  if (!state || outcome === 'gone') return
  const { contactId } = state
  const { runInboundStage } = await import('@/lib/whatsapp/ingest')
  const { applyInboundLifecycle } = await import('@/lib/inbox/lifecycle')
  const stage: Stage = (name, action) => runInboundStage(accountId, messageId, name, action, assertLease)
  // Routing rules may match the spoken words. A newer message with a turn of its own: that turn decides who gets the chat, and an
  // AI answer may be the one to it.
  const route = (turn: Turn) => applyInboundLifecycle({
    accountId, conversationId, contactId, messageId, text: state.spoken ?? '',
    ...(turn === 'deferred' ? { aiTurn: 'deferred' as const } : state.newerTyped || state.newerVoice ? { aiTurn: 'superseded' as const } : turn === 'answered' ? {} : { aiTurn: 'unanswered' as const }),
  })
  // Only a row in the AI activity log.
  const logSkip = async (reason: 'voice_unreadable' | 'voice_superseded') => {
    const { recordUnreadableInbound } = await import('./auto-reply')
    await stage('ai_media_skip', () => recordUnreadableInbound({
      accountId, conversationId, contactId, configOwnerUserId, inboundMessageId: input.inboundMessageId }, reason))
  }

  let turn: Turn = 'unanswered'
  // A typed message since then got the bots' turn instead of the note; nothing else stood in the way.
  const superseded = outcome === 'stand_down' && voiceOutcome({ ...state, newerTyped: false }) === 'ready'
  try {
    if (outcome === 'unreadable') await logSkip('voice_unreadable')
    else if (superseded) await logSkip('voice_superseded')
    else if (outcome === 'ready' && state.spoken) turn = await runBots(accountId, input, state, state.spoken, stage)
  } catch (error) {
    // An unclear send is never repeated, and nothing runs after the last attempt (A03), so a person gets the chat now. The error
    // still goes on to Needs review. Not when an earlier attempt finished the AI's stage: it answered, or its own job still will.
    if (error instanceof UncertainDispatchError) await route('unanswered')
    else if (lastAttempt && teamToolsEnabled()) {
      const { completedInboundStage } = await import('@/lib/whatsapp/ingest')
      const done = await completedInboundStage<Turn>(accountId, messageId, 'voice_ai')
      if (done?.result !== 'answered' && done?.result !== 'deferred') await route('unanswered')
    }
    throw error
  }

  const lifecycle = await route(turn)
  if (outcome !== 'deleted' && turn !== 'deferred' && turn !== 'failed' && !state.assigned && !state.newerAny && !lifecycle.botOwned && !lifecycle.botReplied) {
    const { sendAwayMessage } = await import('@/lib/inbox/away-message')
    await stage('away_message', () => sendAwayMessage({ accountId, userId: configOwnerUserId, conversationId, contactId, messageId }))
  }
  // Last and whoever answered, as for typed text (inbound-actions): a sensitive question pauses the bots for staff. A queued
  // AI answer then stands down. Never throws and sends nothing.
  const { spoken } = state
  if (spoken && (outcome === 'ready' || superseded))
    await stage('ai_route_staff', () => routeSensitiveInbound({ accountId, conversationId, contactId, configOwnerUserId, text: spoken }))
}
