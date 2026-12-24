// v1.5-g: the one follow-up of an order the AI took (AI_ORDER_TAKING_ENABLED and the agent's sales_followup_text).
//
// Queued by reply-commerce.ts when the payment link was created and the agent has a follow-up text: job 'ai.sales_followup',
// dedupe ai-fu:<order>, half the store's hold time later (10 to 120 minutes). The job first decides in one worker
// transaction whether to send (followupSkip, pure): only for an AI order still awaiting payment, its link still open, the
// reply that carried the link accepted by Meta, no newer customer message, the chat still the AI's, inside the 24-hour
// window, the contact not opted out or blocked, and the agent still has a text. Then it sends once: the owner's text with
// the link on its own line, as plain WhatsApp text under the outbound intent ai-followup:<order>; the same decision is read
// again just before the provider call (beforeSend), and a change stands the send down. An unclear send stays in
// "Needs review" and is never sent again. Outside the window it is skipped, never sent as a template.
//
// Logs carry codes only (never text, links or amounts).

import type { PrismaClient } from '@prisma/client'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantTransaction } from '@/lib/db/tenant'
import { logAiEvent } from './log'
import { aiOrderTakingEnabled } from './rich-replies-flag'

export const AI_SALES_FOLLOWUP_JOB = 'ai.sales_followup'
export const aiSalesFollowupJobKey = (orderId: string) => `ai-fu:${orderId}`
export const aiFollowupIntentKey = (orderId: string) => `ai-followup:${orderId}`

/** Half the store's hold, at least 10 and at most 120 minutes: the link is still payable when the reminder lands. */
export function followupDelayMinutes(holdMinutes: number): number {
  return Math.min(120, Math.max(10, Math.floor((Number.isFinite(holdMinutes) ? holdMinutes : 0) / 2)))
}

/** The window the follow-up is sent in: a customer message less than 23 hours ago (Meta's 24 hours, with a margin). */
const WINDOW_MS = 23 * 60 * 60_000

export type FollowupSkip = 'switch_off' | 'not_ai_order' | 'order_not_awaiting' | 'link_not_open' | 'reply_not_sent' | 'customer_replied'
  | 'taken_over' | 'window_closed' | 'consent' | 'no_text'

export interface FollowupFacts {
  switchOn: boolean
  order: { source: string; status: string } | null
  link: { status: string; createdAt: Date; shortUrl: string | null } | null
  /** The status of the reply's outbound intent (ai-reply:<inbound>), or null when it was never claimed. */
  replyIntent: string | null
  /** The newest customer message in the chat. */
  lastCustomerAt: Date | null
  conversation: { assigned: boolean; botPaused: boolean; aiDisabled: boolean; spam: boolean } | null
  /** consentRefusal (order-followup.ts) for any opt-out or block. */
  consent: string | null
  followupText: string | null
  now: Date
}

/** Why the follow-up does not go, or null to send it. */
export function followupSkip(f: FollowupFacts): FollowupSkip | null {
  if (!f.switchOn) return 'switch_off'
  if (!f.order || f.order.source !== 'ai') return 'not_ai_order'
  if (f.order.status !== 'awaiting_payment') return 'order_not_awaiting'
  if (!f.link || f.link.status !== 'created' || !f.link.shortUrl) return 'link_not_open'
  if (f.replyIntent !== 'accepted') return 'reply_not_sent'
  if (f.lastCustomerAt && f.lastCustomerAt.getTime() > f.link.createdAt.getTime()) return 'customer_replied'
  const c = f.conversation
  if (!c || c.assigned || c.botPaused || c.aiDisabled || c.spam) return 'taken_over'
  if (!f.lastCustomerAt || f.now.getTime() - f.lastCustomerAt.getTime() >= WINDOW_MS) return 'window_closed'
  if (f.consent) return 'consent'
  if (!f.followupText?.trim()) return 'no_text'
  return null
}

export interface SalesFollowupPayload { orderId: string; inboundMessageId: string; agentId: string }

/** Queue the follow-up in the caller's transaction (ids only); a replay finds it queued. */
export async function queueSalesFollowupTx(tx: TenantTransaction, accountId: string, p: SalesFollowupPayload, runAt: Date): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${AI_SALES_FOLLOWUP_JOB},${accountId}::uuid,${JSON.stringify(p)}::jsonb,${aiSalesFollowupJobKey(p.orderId)},${runAt}::timestamptz)
    ON CONFLICT(dedupe_key) DO NOTHING`
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type Plan =
  | { kind: 'skip'; reason: FollowupSkip | 'already_sent' | 'outcome_unknown' }
  | { kind: 'send'; contactId: string; conversationId: string; text: string }

/**
 * The 'ai.sales_followup' job. Returns the outcome code ('sent', a skip code, 'already_sent', 'outcome_unknown' or
 * 'provider_rejected'). Throws only when a read fails before anything was claimed (the job retries).
 */
export async function handleSalesFollowupJob(accountId: string, payload: Record<string, unknown>, now = new Date(), db?: PrismaClient): Promise<string> {
  const { orderId, inboundMessageId, agentId } = payload
  if (typeof orderId !== 'string' || !UUID.test(orderId) || typeof agentId !== 'string' || !UUID.test(agentId)
    || typeof inboundMessageId !== 'string' || !inboundMessageId || inboundMessageId.length > 256) throw new Error('Invalid ai.sales_followup payload')
  // Off: nothing is read, nothing goes.
  if (!aiOrderTakingEnabled()) return done(accountId, 'switch_off')
  const [{ aiPaymentReference }, { replyIntentKey }, { consentRefusal }, { spamProtectionEnabled }] = await Promise.all([
    import('@/lib/payments/links'), import('./reply-send'), import('@/lib/commerce/order-followup'), import('@/lib/inbox/spam/config'),
  ])
  const decide = async (tx: TenantTransaction): Promise<Plan> => {
    const [order] = await tx.$queryRaw<{ source: string; status: string; contact_id: string | null; conversation_id: string | null }[]>`
      SELECT source, status, contact_id::text AS contact_id, conversation_id::text AS conversation_id FROM orders
      WHERE account_id=${accountId}::uuid AND id=${orderId}::uuid`
    const [link] = order ? await tx.$queryRaw<{ status: string; created_at: Date; short_url: string | null }[]>`
      SELECT status, created_at, short_url FROM payment_links
      WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND reference_id=${aiPaymentReference(accountId, inboundMessageId)}` : []
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${replyIntentKey(inboundMessageId)}`}`
    const [conv] = order?.conversation_id ? await tx.$queryRaw<{ assigned: boolean; bot_paused: boolean; ai_off: boolean; spam: boolean; last_customer_at: Date | null }[]>`
      SELECT c.assigned_agent_id IS NOT NULL AS assigned, c.bot_paused, c.ai_autoreply_disabled AS ai_off, c.spam_at IS NOT NULL AS spam,
        (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.sender_type='customer') AS last_customer_at
      FROM conversations c WHERE c.account_id=${accountId}::uuid AND c.id=${order.conversation_id}::uuid` : []
    const [contact] = order?.contact_id ? await tx.$queryRaw<{ blocked_at: Date | null; opted_out_at: Date | null }[]>`
      SELECT blocked_at, opted_out_at FROM contacts WHERE account_id=${accountId}::uuid AND id=${order.contact_id}::uuid` : []
    const [agent] = await tx.$queryRaw<{ sales_followup_text: string | null }[]>`
      SELECT sales_followup_text FROM ai_agents WHERE account_id=${accountId}::uuid AND id=${agentId}::uuid`
    const skip = followupSkip({
      switchOn: true,
      order: order ?? null,
      link: link ? { status: link.status, createdAt: link.created_at, shortUrl: link.short_url } : null,
      replyIntent: intent?.status ?? null,
      lastCustomerAt: conv?.last_customer_at ?? null,
      conversation: conv ? { assigned: conv.assigned, botPaused: conv.bot_paused, aiDisabled: conv.ai_off, spam: spamProtectionEnabled() && conv.spam } : null,
      // Any opt-out or block, as for the store's other reminders.
      consent: contact ? consentRefusal(contact, new Date(0)) : 'contact_missing',
      followupText: agent?.sales_followup_text ?? null,
      now,
    })
    if (skip) return { kind: 'skip', reason: skip }
    return { kind: 'send', contactId: order!.contact_id!, conversationId: order!.conversation_id!, text: `${agent!.sales_followup_text!.trim()}\n${link!.short_url}` }
  }
  const plan = await withTenant({ accountId, role: 'owner' }, async (tx): Promise<Plan> => {
    // An earlier attempt already claimed the send: its intent decides, never a fresh plan.
    const [own] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${aiFollowupIntentKey(orderId)}`}`
    if (own?.status === 'accepted') return { kind: 'skip', reason: 'already_sent' }
    if (own) return { kind: 'skip', reason: 'outcome_unknown' }
    return decide(tx)
  }, db ?? getWorkerPrisma())
  if (plan.kind === 'skip') return done(accountId, plan.reason)

  const [{ dispatchOnce, NotDispatchedError, refusedBeforeProvider, UncertainDispatchError }, { engineSendText }, { createAdminClient }, { resolveAuditUserId }, { MetaApiError }, { isConsentSuppressed }] = await Promise.all([
    import('@/lib/jobs/dispatch'), import('@/lib/automations/meta-send'), import('@/lib/data/admin'), import('@/lib/api/v1/contacts'),
    import('@/lib/whatsapp/meta-api'), import('@/lib/whatsapp/bot-pause-error'),
  ])
  const userId = await resolveAuditUserId(createAdminClient({ accountId, role: 'owner' }), accountId)
  // The last check, just before the provider call (also on the sender's second attempt): the same decision read again,
  // so a customer who paid or wrote, or a member who took the chat, meanwhile gets nothing.
  let stoodDown: string | null = null
  const beforeSend = async () => {
    const again = await withTenant({ accountId, role: 'owner' }, decide, db ?? getWorkerPrisma())
    if (again.kind === 'skip' || again.text !== plan.text || again.conversationId !== plan.conversationId || again.contactId !== plan.contactId) {
      stoodDown = again.kind === 'skip' ? again.reason : 'changed'
      throw new NotDispatchedError('The AI sales follow-up is no longer due')
    }
  }
  try {
    await dispatchOnce(accountId, aiFollowupIntentKey(orderId), () => engineSendText({
      accountId, userId, conversationId: plan.conversationId, contactId: plan.contactId, text: plan.text, beforeSend,
    }))
  } catch (error) {
    if (stoodDown) return done(accountId, stoodDown)
    // Kept for review, never sent again.
    if (error instanceof UncertainDispatchError) return done(accountId, 'outcome_unknown')
    // Certainly not sent (refused before the provider, opted out, Meta's 4xx): finished, not a failed job.
    if (refusedBeforeProvider(error) || isConsentSuppressed(error) || (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500)) {
      return done(accountId, 'provider_rejected')
    }
    throw error
  }
  return done(accountId, 'sent')
}

function done(accountId: string, reason: string): string {
  logAiEvent({ feature: 'auto_reply', reason: `sales_followup_${reason}`, accountId })
  return reason
}
