// 'ai.voice_followup' (v1.5-b): the bots' turn for a customer voice note no flow, automation or menu took, once it is written
// out (or three minutes passed). The text counts as if it was typed: keyword flows, then keyword automations, then the AI, and
// the first that answers ends it. Each runs under the note's own inbound stage checkpoint, so a repeated job never sends twice
// and an unclear send goes to Needs review. Then comes what the inbound job held back: routing and the away message. A person
// who took the chat or wrote in it, a paused bot or a newer typed message means no bot answers. Logs hold codes and ids only.

import { customKeywords, workerConsentSettings } from '@/lib/contacts/channel-consent'
import type { CustomConsentKeywords } from '@/lib/contacts/consent'
import { whatsappConsentSettingsEnabled, workerWhatsAppConsentSettings } from '@/lib/contacts/consent-settings'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { pauseActive } from '@/lib/inbox/pause-state'
import { spamProtectionEnabled } from '@/lib/inbox/spam/config'
import { UncertainDispatchError } from '@/lib/jobs/dispatch'
import { logAiEvent } from './log'
import { parseVoiceFollowUpPayload, type VoiceFollowUpPayload } from './transcribe/job-contract'
import { transcriptsAvailable } from './transcribe/repo'
import { voiceRepliesEnabled } from './voice-flag'
import { usableTranscript } from './voice-note'
import { markForAiReply } from './voice-transcripts'

const WINDOW_MS = 24 * 3_600_000

export interface VoiceState {
  receivedAt: Date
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
  /** The customer typed or tapped something after the note: that message is answered instead. */
  newerTyped: boolean
  /** A team member wrote after the note. */
  newerTeam: boolean
  /** Anything newer from the customer or the team. */
  newerAny: boolean
  transcriptStatus: string | null
  /** The text the bots may act on (usableTranscript); null when there is none. */
  spoken: string | null
}

export type VoiceOutcome = 'gone' | 'stand_down' | 'unreadable' | 'ready'

/** What to do with the note; a null state is a message or chat that is missing, deleted or another workspace's. */
export function voiceOutcome(state: VoiceState | null, now: Date = new Date()): VoiceOutcome {
  if (!state || state.blocked || state.spam || state.status === 'closed' || now.getTime() - state.receivedAt.getTime() >= WINDOW_MS) return 'gone'
  if (state.assigned || state.paused || state.newerTyped || state.newerTeam || !state.available
    || (state.channel === 'instagram' && state.instagramOptedOut)) return 'stand_down'
  return state.transcriptStatus === 'ready' && state.spoken ? 'ready' : 'unreadable'
}

interface Row {
  created_at: Date; channel: string | null; contact_id: string; status: string; spam_at: Date | null
  blocked_at: Date | null; instagram_opted_out_at: Date | null; assigned: boolean
  bot_paused: boolean; bot_paused_until: Date | null; newer_typed: boolean; newer_team: boolean; newer_any: boolean
  transcript_status: string | null; text: string | null
}

/** The note, its chat and what came after it. The contact is the chat's own, so a merge in between is followed. */
async function readState(accountId: string, { conversationId, messageId }: VoiceFollowUpPayload): Promise<VoiceState | null> {
  const loaded = await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [row] = await tx.$queryRaw<Row[]>`
      SELECT m.created_at, c.channel, c.contact_id::text AS contact_id, c.status, c.spam_at, ct.blocked_at, ct.instagram_opted_out_at,
        c.assigned_agent_id IS NOT NULL AS assigned, c.bot_paused, c.bot_paused_until, tr.status AS transcript_status, tr.text,
        COALESCE(n.typed, false) AS newer_typed, COALESCE(n.team, false) AS newer_team, COALESCE(n.any_message, false) AS newer_any
      FROM messages m
      JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id
      JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      LEFT JOIN message_transcripts tr ON tr.account_id=m.account_id AND tr.message_id=m.id
      LEFT JOIN LATERAL (
        SELECT bool_or(x.sender_type='customer' AND x.content_type IN ('text','interactive','interactive_reply','template','story_reply')) AS typed,
          bool_or(x.sender_type='agent') AS team, true AS any_message
        FROM messages x WHERE x.account_id=m.account_id AND x.conversation_id=m.conversation_id AND x.sender_type IN ('customer','agent')
          AND x.content_type<>'system' AND (x.created_at,x.arrival_sequence) > (m.created_at,m.arrival_sequence)
        HAVING count(*) > 0) n ON true
      WHERE m.account_id=${accountId}::uuid AND m.id=${messageId}::uuid AND m.conversation_id=${conversationId}::uuid
        AND m.sender_type='customer' AND m.content_type='audio' AND m.deleted_by_customer_at IS NULL AND m.deleted_in_phone_app_at IS NULL`
    return row ? { row, available: voiceRepliesEnabled() && await transcriptsAvailable(tx, accountId) } : null
  }, getWorkerPrisma())
  if (!loaded) return null
  const { row, available } = loaded
  const channel = row.channel ?? 'whatsapp'
  return {
    receivedAt: row.created_at, channel, contactId: row.contact_id, status: row.status,
    spam: spamProtectionEnabled() && row.spam_at !== null, blocked: row.blocked_at !== null,
    instagramOptedOut: row.instagram_opted_out_at !== null, assigned: row.assigned, paused: pauseActive(row), available,
    newerTyped: row.newer_typed, newerTeam: row.newer_team, newerAny: row.newer_any, transcriptStatus: row.transcript_status,
    spoken: row.transcript_status === 'ready' ? usableTranscript(row.text, await ownConsentWords(accountId, channel)) : null,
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

/** Keyword flows, keyword automations, then the AI: the first that takes the text ends it. True when the AI answers in its burst job. */
async function runBots(accountId: string, input: VoiceFollowUpPayload, state: VoiceState, spoken: string, stage: Stage): Promise<boolean> {
  const { conversationId, messageId, inboundMessageId, configOwnerUserId } = input
  const { contactId } = state
  const channel = state.channel === 'instagram' ? 'instagram' as const : 'whatsapp' as const
  const { dispatchInboundToFlows } = await import('@/lib/flows/engine')
  const flow = await stage('voice_flow', () => dispatchInboundToFlows({
    accountId, userId: configOwnerUserId, contactId, conversationId,
    message: { kind: 'text', text: spoken, meta_message_id: inboundMessageId },
    isFirstInboundMessage: false, isNewContact: false, spoken: true,
  }))
  if (flow?.consumed) return false
  const { runAutomationsForTrigger } = await import('@/lib/automations/engine')
  const matched = await stage('voice_keyword', () => runAutomationsForTrigger({
    accountId, channel, triggerType: 'keyword_match', contactId, context: { message_text: spoken, conversation_id: conversationId },
  }))
  if (matched !== false) return false

  const { dispatchInboundToAiReply, recordUnreadableInbound } = await import('./auto-reply')
  const { pickAgent } = await import('./agents')
  const ids = { accountId, conversationId, contactId, configOwnerUserId, inboundMessageId }
  const pick = await pickAgent(accountId, channel, conversationId)
  if (pick.kind !== 'agent' || pick.agent.answer_voice_notes !== true) {
    await stage('ai_media_skip', () => recordUnreadableInbound(ids))
    return false
  }
  // From here the note counts as a message the AI can read: it replaces an earlier text, and a newer message replaces it.
  await markForAiReply(accountId, messageId)
  return await stage('voice_ai', () => dispatchInboundToAiReply({
    ...ids, inboundRowId: messageId, routingChecked: true, requireHandoffOnUnavailable: input.requireHandoffOnUnavailable, waitForBurst: true,
  })) === 'deferred'
}

export async function handleVoiceFollowUpJob(accountId: string, payload: Record<string, unknown>, assertLease: () => void = () => {}): Promise<void> {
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
  // Routing rules may match the spoken words.
  const route = (deferred: boolean) => applyInboundLifecycle({
    accountId, conversationId, contactId, messageId, text: state.spoken ?? '', ...(deferred ? { aiTurn: 'deferred' as const } : {}),
  })

  let deferred = false
  if (outcome === 'unreadable') {
    const { recordUnreadableInbound } = await import('./auto-reply')
    await stage('ai_media_skip', () => recordUnreadableInbound({
      accountId, conversationId, contactId, configOwnerUserId, inboundMessageId: input.inboundMessageId }, 'voice_unreadable'))
  } else if (outcome === 'ready' && state.spoken) {
    try {
      deferred = await runBots(accountId, input, state, state.spoken, stage)
    } catch (error) {
      // An unclear send is never repeated, so a person gets the chat now. The error still goes on to Needs review.
      if (error instanceof UncertainDispatchError) await route(false)
      throw error
    }
  }

  const lifecycle = await route(deferred)
  if (deferred || state.assigned || state.newerAny || lifecycle.botOwned || lifecycle.botReplied) return
  const { sendAwayMessage } = await import('@/lib/inbox/away-message')
  await stage('away_message', () => sendAwayMessage({ accountId, userId: configOwnerUserId, conversationId, contactId, messageId }))
}
