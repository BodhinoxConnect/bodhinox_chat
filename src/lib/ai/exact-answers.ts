// Exact answers (ie-h, AI_EXACT_ANSWERS_ENABLED): a Q&A knowledge source the workspace marked "send this answer word for
// word". Before the AI writes a reply, auto-reply.ts asks findExactAnswers whether the customer's message is one of the
// saved questions (exact-match.ts); if so deliverExactAnswer sends the stored text through the AI reply's own senders,
// under the same reply slot and ownership checks, and no model is called. Server only. Nothing here logs content.
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant } from '@/lib/db/tenant'
import { LIMIT_CEILINGS } from '@/lib/billing/entitlements-catalogue'
import { cleanChatText } from '@/lib/webchat/config'
import type { databaseAdmin } from './admin-client'
import type { AgentChannel } from './agents'
import { releaseAi, type AiReservation } from './budget'
import { quotedKnowledge, type ReplyContext } from './agent-profile'
import { aiExactAnswersEnabled } from './exact-answers-flag'
import { EXACT_ANSWER_MAX_TEXT, matchExactAnswers, type ExactPair, type ScoredPair } from './exact-match'
import type { PreparedInstagramAiReply } from './instagram-send'
import type { PreparedMessengerAiReply } from './messenger-send'
import { newRequestKey } from '@/lib/billing/usage-ledger'
import { citationOf, type ScoredKnowledge, type ScoredKnowledgeChunk } from './knowledge'
import { parseQaDocument, qaDocument } from './knowledge-sources'
import { logAiEvent } from './log'
import { replyIntentKey, sendWhatsAppReply } from './reply-send'
import { sendWebchatAiReply, WebchatAiRefusal } from './webchat-send'

/** Pairs read per message: as many as a workspace can hold, so none is silently left out. */
const MAX_PAIRS = LIMIT_CEILINGS.knowledge_sources
/** WhatsApp's text limit; a longer answer cannot go as written. */
const WHATSAPP_MAX_TEXT = 4096

/**
 * The workspace's exact answers that may go to customers. A source that is re-indexing, or whose indexing failed, still
 * counts: matching reads the stored text, not the index. Only a disabled one is left out.
 */
export async function loadExactPairs(accountId: string, db = getWorkerPrisma()): Promise<ExactPair[]> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<
    { source_id: string; document_id: string; alt_questions: string[] | null; content: string }[]>`
    SELECT s.id::text AS source_id, d.id::text AS document_id, s.alt_questions, d.content
    FROM ai_knowledge_sources s JOIN ai_knowledge_documents d ON d.account_id=s.account_id AND d.source_id=s.id
    WHERE s.account_id=${accountId}::uuid AND s.exact_answer AND s.qa AND s.kind='text'
      AND s.customer_facing AND s.min_role='agent' AND s.status<>'disabled'
    ORDER BY s.created_at, s.id LIMIT ${MAX_PAIRS}`, db)
  return rows.flatMap((row) => {
    const qa = parseQaDocument(row.content)
    return qa?.question && qa.answer
      ? [{ sourceId: row.source_id, documentId: row.document_id, question: qa.question, alternates: row.alt_questions ?? [], answer: qa.answer }]
      : []
  })
}

/** The exact answer to `text` and the nearest other pairs, or null (switch off, nothing to compare, or a failed read). Never throws. */
export async function findExactAnswers(accountId: string, text: string): Promise<{ match: ScoredPair | null; near: ScoredPair[] } | null> {
  if (!aiExactAnswersEnabled() || !text.trim() || text.length > EXACT_ANSWER_MAX_TEXT) return null
  try {
    return matchExactAnswers(text, await loadExactPairs(accountId))
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'exact_answer_lookup_failed', accountId, error })
    return null
  }
}

/**
 * What the prompt quotes: a matched pair that could not be sent as written first, then the retrieved knowledge, then
 * the near pairs in whatever room is left, so a pair that only shares filler words pushes nothing out. The match
 * evidence is that of the retrieved knowledge alone: pairs neither raise nor lower the confidence score.
 */
export function quotedWithExact(scored: ScoredKnowledge, exact: { match: ScoredPair | null; near: ScoredPair[] } | null, context: ReplyContext | null) {
  const plain = quotedKnowledge(scored, context)
  if (!exact) return plain
  const found = new Set(scored.chunks.map((c) => c.source_id))
  const chunksOf = (pairs: ScoredPair[]): ScoredKnowledgeChunk[] => pairs.filter(({ pair }) => !found.has(pair.sourceId)).map(({ pair: p }) => ({
    id: `exact:${p.sourceId}`, content: qaDocument(p.question, p.answer), document_id: p.documentId, source_id: p.sourceId,
    title: p.question.slice(0, 200), source_url: null,
  }))
  const [first, last] = [chunksOf(exact.match ? [exact.match] : []), chunksOf(exact.near)]
  if (!first.length && !last.length) return plain
  const quoted = quotedKnowledge({
    ...scored,
    chunks: [...first, ...scored.chunks, ...last],
    citations: [...first.map(citationOf), ...(scored.citations ?? []), ...last.map(citationOf)],
  }, context)
  return { ...quoted, retrieval: plain.retrieval }
}

export type ExactDelivery =
  /** The answer cannot go on this channel as written: nothing was released or claimed, and the AI answers as usual. */
  | { kind: 'fallthrough' }
  | { kind: 'sent'; text: string }
  | {
    kind: 'skipped'
    reason: 'claim_failed' | 'slot_lost' | 'stale' | 'number_disconnected' | 'channel_off'
    /** The caller runs its "AI is unavailable" hand-over. */
    unavailable: boolean
    /** The chat stopped being the AI's: the caller works out why. */
    staleCheck: boolean
  }

/**
 * Sends a stored answer instead of an AI reply: the same reply slot, last ownership check, senders and idempotency keys,
 * so one customer message still gets at most one message. The plan's hold is given back (no provider was called). Any
 * other failure is thrown to the caller, which records it as it does for an AI reply.
 */
export async function deliverExactAnswer(args: {
  accountId: string
  userId: string
  conversationId: string
  contactId: string
  inboundMessageId: string | undefined
  /** Sent word for word: the owner's own text, so no reformatting and no model-output guards. */
  answer: string
  channel: AgentChannel
  maxReplies: number
  db: ReturnType<typeof databaseAdmin>
  instagramSend: typeof import('./instagram-send') | null
  /** v2.3-g: the Messenger sender for a Messenger chat, else null. */
  messengerSend: typeof import('./messenger-send') | null
  reservation: AiReservation
  /** left-e: website chat only: refuse while a flow run is active, as the AI reply does (webchat-send). */
  refuseWhileFlowRuns: boolean
  /** The conversation while the AI still owns it, else null. */
  eligible: () => Promise<unknown | null>
  /** The sender's last ownership check refused. */
  onStale: () => void
  /** A reply slot was taken: the caller gives it back when the answer waits for a limit instead (backlog 262). */
  onSlotClaimed: () => void
  /** The provider accepted the message (a later failure still means the customer got it). */
  onSent: (text: string) => void
}): Promise<ExactDelivery> {
  const { accountId, conversationId, contactId, inboundMessageId, answer, instagramSend, messengerSend } = args
  const skipped = (reason: Extract<ExactDelivery, { kind: 'skipped' }>['reason'], unavailable: boolean, staleCheck = false): ExactDelivery =>
    ({ kind: 'skipped', reason, unavailable, staleCheck })

  let prepared: PreparedInstagramAiReply | null = null
  let messengerPrepared: PreparedMessengerAiReply | null = null
  if (args.channel === 'webchat') {
    if (cleanChatText(answer) === null) return { kind: 'fallthrough' }
  } else if (instagramSend) {
    try {
      prepared = await instagramSend.prepareInstagramAiReply(accountId, conversationId, answer)
    } catch (error) {
      const code = instagramSend.instagramRefusalCode(error)
      if (code === 'invalid_request') return { kind: 'fallthrough' }
      // Nothing more happens for this message, so the hold must not stay behind.
      await releaseAi(args.reservation)
      if (!code) throw error
      console.info('[ai auto-reply] skipped', { reason: code })
      return skipped(code === 'instagram_window_closed' ? 'stale' : 'number_disconnected', false)
    }
  } else if (messengerSend) {
    try {
      messengerPrepared = await messengerSend.prepareMessengerAiReply(accountId, conversationId, answer)
    } catch (error) {
      const code = messengerSend.messengerRefusalCode(error)
      if (code && messengerSend.messengerTextRefused(code)) return { kind: 'fallthrough' }
      await releaseAi(args.reservation)
      if (!code) throw error
      console.info('[ai auto-reply] skipped', { reason: code })
      return skipped(messengerSend.messengerSkipReason(code), false)
    }
  } else if (answer.length > WHATSAPP_MAX_TEXT) return { kind: 'fallthrough' }

  await releaseAi(args.reservation)
  const { data: claimed, error: claimError } = await args.db.rpc('claim_ai_reply_slot', {
    conversation_id: conversationId, max_replies: args.maxReplies,
  })
  if (claimError) {
    console.error('[ai auto-reply] claim_ai_reply_slot failed', { code: (claimError as { code?: string }).code ?? null })
    return skipped('claim_failed', true)
  }
  if (claimed !== true) return skipped('slot_lost', true)
  args.onSlotClaimed()
  if (!await args.eligible()) return skipped('stale', false, true)
  const beforeSend = async () => {
    if (!await args.eligible()) {
      args.onStale()
      throw new Error('AI conversation eligibility changed before sending')
    }
  }

  if (args.channel === 'webchat') {
    try {
      await sendWebchatAiReply({ accountId, conversationId, contactId, text: answer, key: `ai:${inboundMessageId ?? ''}`, beforeSend,
        refuseWhileFlowRuns: args.refuseWhileFlowRuns })
    } catch (error) {
      if (!(error instanceof WebchatAiRefusal)) throw error
      console.info('[ai auto-reply] skipped', { reason: `webchat_${error.code}` })
      return skipped('stale', false)
    }
    args.onSent(answer)
  } else if (instagramSend && prepared) {
    await instagramSend.sendInstagramAiReply(prepared, { beforeSend, onSent: () => args.onSent(answer) })
  } else if (messengerSend && messengerPrepared) {
    try {
      await messengerSend.sendMessengerAiReply(messengerPrepared, { key: replyIntentKey(inboundMessageId ?? newRequestKey()), beforeSend, onSent: () => args.onSent(answer) })
    } catch (error) {
      const code = messengerSend.messengerRefusalCode(error)
      if (!code) throw error
      console.info('[ai auto-reply] skipped', { reason: code })
      return skipped(messengerSend.messengerSkipReason(code), false)
    }
  } else {
    await sendWhatsAppReply({
      accountId, userId: args.userId, conversationId, contactId, inboundMessageId, text: answer, plan: null, beforeSend, onSent: args.onSent,
    })
  }
  return { kind: 'sent', text: answer }
}
