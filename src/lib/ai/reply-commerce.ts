// The AI sells from the catalogue (v1.5-f, AI_SELLING_ENABLED plus the agent's `selling` switch, WhatsApp only).
//
// The model picks shop items by the short ids this reply gave them (S1 to S6, customer-context.ts SellItem) and, for a
// cart, the quantities. Everything else is made here from the database: the product cards' catalogue ids, the product
// links and the cart link. A cart link is a storefront session seeded from the customer message, so a replayed turn
// finds the same session and URL and never resets a cart the customer has edited since. The plan only reads: the session
// is written at send time (openAiCart) and replaces other links only once Meta accepted (activateAiCart). openAiCart also queues an
// 'ai.cart_activate' job in its own transaction, before the send: if the worker dies after Meta accepted the link, or the activation
// fails, that job activates the cart once the reply's intent is accepted. A successful activation removes the job. Prices are never written by
// the model or carried in the link: the storefront reads them fresh at checkout.
//
// v1.5-g (AI_ORDER_TAKING_ENABLED and the agent's limit): a payment_link action takes the order at plan time and puts its
// Razorpay link in the text (planPaymentLink); every refusal falls back to the cart link (planCartLink).
//
// left-d (the workspace setting goods_orders_enabled): a payment_link for goods that ship becomes a summary with the full
// total and a confirm button instead of the cart link (goods-order.ts); only the customer's tap places that order.
//
// Never throws; logs reason codes only (never text, links or tokens). Nothing here sends (reply-send.ts does). The
// catalogue and storefront modules load only when a reply sells, so agent-assets.ts stays light for every other reply.

import type { PrismaClient } from '@prisma/client'
import type { CommerceMessage } from '@/lib/commerce/catalog-send'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant'
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry'
import type { AiCart, RichContext, RichPlan } from './agent-assets'
import { guardCustomerText, type UrlAllowlist } from './assist/guards'
import type { SellItem } from './customer-context'
import { logAiEvent } from './log'
import type { ReplyAction } from './reply-actions'
import { aiOrderTakingEnabled, aiSellingEnabled } from './rich-replies-flag'

export type CommerceAction = Extract<ReplyAction, { type: 'products' | 'cart_link' | 'payment_link' }>

export const isCommerceAction = (action: ReplyAction | null | undefined): action is CommerceAction =>
  action?.type === 'products' || action?.type === 'cart_link' || action?.type === 'payment_link'

/** The chosen items, in the model's order, or null when one id is not this reply's. */
export function chosenItems(action: CommerceAction, context: Pick<RichContext, 'items'> | null): SellItem[] | null {
  const ids = action.type === 'products' ? action.ids : action.items.map((i) => i.id)
  const items = ids.map((id) => context?.items?.find((i) => i.id === id))
  return items.every((i): i is SellItem => !!i) ? items : null
}

/** The visible text of a cart link plan: the bearer link never reaches the AI activity log. */
export const CART_LINK_SHOWN = '[Cart link]'
/** The same for a payment link plan (v1.5-g). */
export const PAYMENT_LINK_SHOWN = '[Payment link]'

/** The guarded text, or null when a guard refused it or would change it. */
function guarded(text: string, allow: UrlAllowlist, extraUrls: string[], healthWorkspace: boolean): string | null {
  const result = guardCustomerText(text, { allow: { ...allow, urls: [...allow.urls, ...extraUrls] }, healthWorkspace })
  return result.ok && result.text === text && !result.flags.length ? text : null
}

export const linkPlan = (text: string, fallbackText: string, visible = text): RichPlan & { kind: 'link' } =>
  ({ kind: 'link', text, fallbackText, options: [], asset: null, visible })

/**
 * The exact message for a products or cart_link action, or null: the plain text goes instead. `text` already passed the
 * output guards. A card that cannot go becomes the text with the product links; a cart that cannot be made (store
 * closed, an item no longer sellable) the same.
 */
export async function planCommerceReply(ctx: TenantContext, args: {
  action: CommerceAction
  context: RichContext
  text: string
  allow: UrlAllowlist
  healthWorkspace: boolean
  reply: { conversationId: string; contactId: string; inboundMessageId: string | null | undefined }
}, db?: PrismaClient): Promise<RichPlan | null> {
  const { action, context, text, allow, healthWorkspace, reply } = args
  const accountId = ctx.accountId
  try {
    if (!aiSellingEnabled() || context.channel !== 'whatsapp' || !context.selling || !context.items?.length || !reply.inboundMessageId) return null
    const inboundMessageId = reply.inboundMessageId
    const { COMMERCE_MESSAGE_LIMITS, commerceMessageRefusal } = await import('@/lib/commerce/catalog-send')
    const items = chosenItems(action, context)
    if (!items) {
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_unknown_item', accountId })
      return null
    }
    const urls = [...new Set(items.map((i) => i.productUrl))]
    const fallbackText = guarded(`${text}\n${urls.join('\n')}`, allow, urls, healthWorkspace)
    if (fallbackText === null) {
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_guard_blocked', accountId })
      return null
    }

    if (action.type === 'products') {
      const cards = items.filter((i): i is SellItem & { retailerId: string } => !!i.retailerId)
      if (!cards.length || text.length > COMMERCE_MESSAGE_LIMITS.body) return linkPlan(fallbackText, fallbackText)
      if (guarded(action.title, allow, [], healthWorkspace) === null) {
        logAiEvent({ feature: 'auto_reply', reason: 'commerce_guard_blocked', accountId })
        return null
      }
      const message: CommerceMessage = cards.length === 1
        ? { kind: 'product', product: { retailerId: cards[0].retailerId }, body: text }
        : { kind: 'product_list', header: action.title, body: text, sections: [{ title: '', products: cards.map((c) => ({ retailerId: c.retailerId })) }] }
      if (commerceMessageRefusal(message)) return linkPlan(fallbackText, fallbackText)
      return { kind: 'products', message, fallbackText, text, options: [], asset: null, visible: `${text}\n[Products: ${cards.map((c) => c.name).join(', ')}]` }
    }

    // One cart line per variant; the model's quantities, merged.
    const qty = new Map<string, number>()
    action.items.forEach((line, i) => qty.set(items[i].variantId, (qty.get(items[i].variantId) ?? 0) + line.qty))
    const lines = [...qty].map(([variantId, n]) => ({ variantId, qty: n }))
    const cartArgs = { lines, text, allow, healthWorkspace, reply: { ...reply, inboundMessageId }, fallbackText }
    if (action.type === 'payment_link') {
      if (!aiOrderTakingEnabled() || !context.orderTaking) return null
      return await planPaymentLink(ctx, { ...cartArgs, orderTaking: context.orderTaking }, db)
    }
    return await planCartLink(ctx, cartArgs, db)
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_plan_failed', accountId, error })
    return null
  }
}

interface CartLinkArgs {
  lines: { variantId: string; qty: number }[]
  text: string
  allow: UrlAllowlist
  healthWorkspace: boolean
  reply: { conversationId: string; contactId: string; inboundMessageId: string }
  /** The text with the product links: what goes when the cart cannot. */
  fallbackText: string
}

/**
 * The cart link plan for these lines (v1.5-f), or the product links when the store refuses the cart. Read only: the
 * session is made at send time (openAiCart). Never throws. Also the fallback of every payment link refusal (v1.5-g).
 */
async function planCartLink(ctx: TenantContext, args: CartLinkArgs, db?: PrismaClient): Promise<RichPlan> {
  const { lines, text, allow, healthWorkspace, reply, fallbackText } = args
  const accountId = ctx.accountId
  let cart: AiCart
  try {
    const [store, { StoreError }, { deriveStorefrontToken, storefrontUrl }] = await Promise.all([
      import('@/lib/commerce/storefront'), import('@/lib/commerce/store-settings'), import('@/lib/commerce/storefront-token'),
    ])
    try {
      // Read only: nothing is made, revoked or queued until the reply's own checks pass (openAiCart, at send time).
      cart = await withTenant({ accountId, role: 'owner' }, async (tx) => {
        await store.assertStoreOpenTx(tx, accountId, 'shop')
        const [conversation] = await tx.$queryRaw<{ contact_id: string; whatsapp_config_id: string | null }[]>`
          SELECT contact_id::text AS contact_id, whatsapp_config_id::text AS whatsapp_config_id FROM conversations
          WHERE account_id=${accountId}::uuid AND id=${reply.conversationId}::uuid`
        if (!conversation) throw new StoreError('not_found')
        const variants = await store.loadVariants(tx, accountId, lines.map((l) => l.variantId))
        if (lines.some((l) => { const v = variants.get(l.variantId); return !v || !v.sellable || v.priceMinor === null }))
          throw new StoreError('variant_unavailable')
        const sessionId = store.seededUuid(`storefront:ai:${accountId}:${reply.inboundMessageId}`)
        // A replay finds the session an earlier attempt made, with its own link.
        const existing = await store.loadSession(tx, accountId, sessionId)
        if (existing && existing.contact_id !== conversation.contact_id) throw new StoreError('conflict')
        return {
          sessionId, url: storefrontUrl(deriveStorefrontToken(sessionId, existing?.token_epoch ?? 1)), contactId: conversation.contact_id,
          conversationId: reply.conversationId, whatsappConfigId: conversation.whatsapp_config_id, lines, inboundMessageId: reply.inboundMessageId,
        }
      }, db ?? getWorkerPrisma())
    } catch (error) {
      logAiEvent({ feature: 'auto_reply', reason: error instanceof StoreError ? 'commerce_cart_refused' : 'commerce_plan_failed', accountId, error })
      return linkPlan(fallbackText, fallbackText)
    }
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_plan_failed', accountId, error })
    return linkPlan(fallbackText, fallbackText)
  }
  const url = cart.url
  const withCart = guarded(`${text}\n${url}`, allow, [url], healthWorkspace)
  if (withCart === null) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_guard_blocked', accountId })
    return linkPlan(fallbackText, fallbackText)
  }
  return { ...linkPlan(withCart, fallbackText, withCart.replace(url, CART_LINK_SHOWN)), cart }
}

/** The plan when the payment link of the order this reply took has an unclear outcome: a person takes the chat. */
export const HANDOFF_PLAN: RichPlan = { kind: 'handoff', reason: 'payment_unclear', text: '', options: [], asset: null, visible: '' }

/** PaymentLinkError codes after which a link may still exist or be made: unclear, never re-created blindly. */
const UNCLEAR_LINK_ERRORS: ReadonlySet<string> = new Set(['busy', 'provider_unreachable'])

/**
 * v1.5-g: the order this reply takes and its Razorpay payment link (the payment_link action). Steps:
 *  - Razorpay not connected: the cart link instead.
 *  - The order (manual-orders.ts createAiOrderTx, one worker transaction): seeded from the customer message, priced from the
 *    database, at most the agent's limit, holding stock for the store's hold time. A refusal (over the limit, out of stock,
 *    another live AI link in this chat, the store closed): the cart link.
 *  - The link (links.ts, reference ai_<digest> per customer message, so a replay finds it and never creates a second one),
 *    for the amount still due read back from the order, never the model's.
 *  - Created: the text with the link (the AI activity log stores "[Payment link]"), and the owner's follow-up is queued.
 *    Unclear (outcome unknown, a create in flight, Razorpay unreachable): the handoff plan; the order keeps its hold, the
 *    reconcile sweep and the expiry job settle it, and staff can send the link from the order. Refused for certain: the
 *    order is closed at once when Razorpay refused it (closeAiOrder: stock released, owners told; any other refusal leaves it to its
 *    hold, as checkout does), then the cart link. A replay that finds the
 *    order expired or cancelled: the cart link; paid: null, the plain text goes. A created link's order is closed again
 *    when its reply certainly does not go (closeAiOrderOfPlan, called by auto-reply.ts and reply-send.ts).
 * Never throws; logs reason codes only (never amounts, text, links or keys).
 */
async function planPaymentLink(ctx: TenantContext, args: CartLinkArgs & { orderTaking: NonNullable<RichContext['orderTaking']> }, db?: PrismaClient): Promise<RichPlan | null> {
  const { lines, text, allow, healthWorkspace, reply, fallbackText, orderTaking } = args
  const accountId = ctx.accountId
  const cartLink = () => planCartLink(ctx, args, db)
  const run = <T>(op: (tx: TenantTransaction) => Promise<T>) => withTenant({ accountId, role: 'owner' }, op, db ?? getWorkerPrisma())
  const links = await import('@/lib/payments/links')
  try {
    if (!await links.razorpayConnected(accountId)) {
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_order_not_connected', accountId })
      return cartLink()
    }
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_order_failed', accountId, error })
    return cartLink()
  }

  const [{ AiOrderRefusal, createAiOrderTx }, { StoreError }, { orderReference }, { getT }] = await Promise.all([
    import('@/lib/commerce/manual-orders'), import('@/lib/commerce/store-settings'), import('@/lib/commerce/storefront'), import('@/lib/i18n/translate'),
  ])
  let order: { orderId: string; status: string; due: number; currency: string; holdEnd: number; holdMinutes: number; contactId: string | null; conversationId: string | null }
  try {
    order = await run(async (tx) => {
      const { orderId } = await createAiOrderTx(tx, {
        accountId, conversationId: reply.conversationId, inboundMessageId: reply.inboundMessageId, lines, maxMinor: orderTaking.maxMinor, now: new Date(),
      })
      const [row] = await tx.$queryRaw<{ status: string; total_minor: bigint; amount_paid_minor: bigint | null; currency: string;
        reservation_expires_at: Date | null; contact_id: string | null; conversation_id: string | null; reservation_minutes: number | null }[]>`
        SELECT o.status, o.total_minor, o.amount_paid_minor, o.currency, o.reservation_expires_at, o.contact_id::text AS contact_id,
          o.conversation_id::text AS conversation_id,
          (SELECT reservation_minutes FROM commerce_settings WHERE account_id=o.account_id) AS reservation_minutes
        FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid`
      if (!row) throw new StoreError('not_found')
      return {
        orderId, status: row.status, due: Number(row.total_minor) - Number(row.amount_paid_minor ?? 0), currency: row.currency,
        holdEnd: row.reservation_expires_at?.getTime() ?? 0, holdMinutes: row.reservation_minutes ?? 15,
        contactId: row.contact_id, conversationId: row.conversation_id,
      }
    })
  } catch (error) {
    if (error instanceof AiOrderRefusal && error.code === 'needs_checkout' && orderTaking.goods === true) {
      const confirm = await (await import('./goods-order')).planGoodsConfirm(ctx, { lines, reply, orderTaking, fallbackText }, db)
      if (confirm) return confirm
    }
    const refused = error instanceof AiOrderRefusal || error instanceof StoreError
    logAiEvent({ feature: 'auto_reply', reason: refused ? `commerce_order_${error.code}` : 'commerce_order_failed', accountId, ...(refused ? {} : { error }) })
    return cartLink()
  }
  // A replay after the order was expired or cancelled (also by a reply that did not go): the cart link, so a text that
  // promises a link still carries one. Paid: nothing more to offer, the plain text goes.
  if (order.status === 'expired' || order.status === 'cancelled') return cartLink()
  if (order.status !== 'awaiting_payment' || order.due <= 0) return null

  // No link was made. Razorpay refused it (checkout's LINK_IMPOSSIBLE codes): the order is closed and owners are told.
  // Any other refusal (a reference or link conflict, a bad expiry, no target) leaves the order to its hold, as checkout does.
  const refusedForCertain = async (code: string) => {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_payment_link_refused', accountId })
    await closeAiOrder(accountId, order.orderId, code)
    return cartLink()
  }
  let link: Awaited<ReturnType<typeof links.createPaymentLinkRecord>>
  try {
    link = await links.createPaymentLinkRecord({
      accountId, actor: { kind: 'bot' }, amountMinor: order.due, currency: order.currency,
      description: getT('Storefront.payment')('linkDescription', { reference: orderReference(order.orderId) }),
      contactId: order.contactId, conversationId: order.conversationId, orderId: order.orderId,
      referenceId: links.aiPaymentReference(accountId, reply.inboundMessageId),
      expireBy: new Date(Math.max(order.holdEnd, Date.now() + links.MIN_EXPIRE_MINUTES * 60_000)),
    })
  } catch (error) {
    if (error instanceof links.PaymentLinkError && !UNCLEAR_LINK_ERRORS.has(error.code)) return refusedForCertain(error.code)
    // A create may have reached Razorpay: never made again here.
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_payment_link_unclear', accountId })
    return HANDOFF_PLAN
  }
  const status = link.link.status
  if (link.outcome === 'rejected' || status === 'failed') return refusedForCertain('provider_rejected')
  if (link.outcome === 'unknown' || status === 'unknown' || status === 'creating') {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_payment_link_unclear', accountId })
    return HANDOFF_PLAN
  }
  if (status !== 'created' && status !== 'partially_paid') return null
  const url = link.link.short_url
  // Made by this call: no earlier attempt can have sent it, so a reply that certainly does not go may close the order.
  const fresh = link.outcome === 'created'
  if (!url) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_payment_link_unclear', accountId })
    return HANDOFF_PLAN
  }
  const withLink = guarded(`${text}\n${url}`, allow, [url], healthWorkspace)
  if (withLink === null) {
    // The link certainly never goes: an order whose link this call made is closed at once (stock back, link cancelled).
    // A link found from an earlier attempt may already be with the customer: it stays. No follow-up is queued.
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_guard_blocked', accountId })
    if (fresh) await closeAiOrder(accountId, order.orderId)
    return cartLink()
  }
  if (orderTaking.followupText) {
    try {
      const { followupDelayMinutes, queueSalesFollowupTx } = await import('./sales-followup')
      await run((tx) => queueSalesFollowupTx(tx, accountId, { orderId: order.orderId, inboundMessageId: reply.inboundMessageId, agentId: orderTaking.agentId },
        new Date(Date.now() + followupDelayMinutes(order.holdMinutes) * 60_000)))
    } catch (error) {
      // The reply still goes; only the reminder is missing.
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_followup_queue_failed', accountId, error })
    }
  }
  const planned = linkPlan(withLink, fallbackText, withLink.replace(url, PAYMENT_LINK_SHOWN))
  return fresh ? { ...planned, aiOrderId: order.orderId } : planned
}

/**
 * v1.5-g: closes the order a payment link plan took when its reply certainly did not go (the slot was lost, the chat
 * changed hands, a check or Meta refused it; `reason` 'reply_not_sent'), or when Razorpay refused its link (`reason` the
 * PaymentLinkError code): stock released, the order expired, its link cancelled (checkout.ts closeAiOrder, idempotent,
 * skips a paid order), so the next request in the chat can take a new order. Never on an uncertain send.
 * Never throws; the hold still ends with its expiry job if this fails.
 */
export async function closeAiOrder(accountId: string, orderId: string, reason = 'reply_not_sent'): Promise<void> {
  try {
    const checkout = await import('@/lib/commerce/checkout')
    await checkout.closeAiOrder(accountId, orderId, reason)
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_order_close_failed', accountId, error })
  }
}

/** closeAiOrder for a plan, when it is a payment link plan. */
export async function closeAiOrderOfPlan(accountId: string, plan: RichPlan | null | undefined): Promise<void> {
  if (plan?.kind === 'link' && plan.aiOrderId) await closeAiOrder(accountId, plan.aiOrderId)
}

/**
 * Make the planned cart: the seeded session with its lines, at send time, after the reply's checks passed and just
 * before the provider call. The contact's other shop links stay open and no reminder is queued yet (activateAiCart does
 * both once Meta accepted). A replay finds the session it made and leaves its cart alone. Throws StoreError when the store
 * refuses or the link would differ from the planned one: then nothing was sent and the product links go instead.
 */
export async function openAiCart(accountId: string, cart: AiCart, db?: PrismaClient): Promise<void> {
  const store = await import('@/lib/commerce/storefront')
  const { StoreError } = await import('@/lib/commerce/store-settings')
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    await store.assertStoreOpenTx(tx, accountId, 'shop')
    const issued = await store.issueSessionTx(tx, accountId, {
      sessionId: cart.sessionId, contactId: cart.contactId, conversationId: cart.conversationId,
      whatsappConfigId: cart.whatsappConfigId, purpose: 'shop', source: 'ai', orderId: null,
      ttlHours: store.STOREFRONT_TTL.defaultHours, createdBy: null, keepOtherLinks: true,
    })
    if (issued.url !== cart.url) throw new StoreError('conflict')
    if (issued.created) {
      const session = await store.loadSession(tx, accountId, cart.sessionId)
      if (!session) throw new StoreError('not_found')
      await store.updateCartTx(tx, accountId, cart.sessionId, { expectedVersion: session.version, lines: cart.lines, queueReminder: false })
    }
    // The safety net, queued before the send (ids only). A few minutes late, so the reply's own activation normally removes it first.
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at,max_attempts)
      VALUES(${AI_CART_ACTIVATE_JOB},${accountId}::uuid,${JSON.stringify({ sessionId: cart.sessionId, contactId: cart.contactId,
        inboundMessageId: cart.inboundMessageId })}::jsonb,${aiCartActivateJobKey(cart.sessionId)},now() + interval '2 minutes',${LONG_RETRY_ATTEMPTS})
      ON CONFLICT(dedupe_key) DO NOTHING`
  }, db ?? getWorkerPrisma())
}

/** The job that activates an AI cart whose reply Meta accepted, when the reply's own activation did not happen or failed. */
export const AI_CART_ACTIVATE_JOB = 'ai.cart_activate'
export const aiCartActivateJobKey = (sessionId: string) => `ai-cart-activate:${sessionId}`

/**
 * Revoke the contact's shop links made before this one and queue the reminder (idempotent); then the safety-net job is not
 * needed. A session already revoked (a newer link replaced it) or ordered is left alone, and a newer link is never revoked,
 * so a late activation cannot undo a newer one. Throws.
 */
async function activateAiCartTx(tx: TenantTransaction, accountId: string, sessionId: string, contactId: string): Promise<void> {
  const store = await import('@/lib/commerce/storefront')
  const { queueAbandonedCartTx } = await import('@/lib/commerce/cart-followups')
  const session = await store.loadSession(tx, accountId, sessionId, true)
  if (session && !session.revoked_at && !session.order_id) {
    await store.revokeOtherShopLinksTx(tx, accountId, contactId, sessionId, true)
    if (store.sessionCart(session).length > 0) await queueAbandonedCartTx(tx, accountId, sessionId)
  }
  await tx.$executeRaw`DELETE FROM jobs WHERE dedupe_key=${aiCartActivateJobKey(sessionId)} AND status='pending'`
}

/**
 * Once Meta accepted the cart link: it becomes the contact's one live shop link and its abandoned-cart reminder is queued
 * (same dedupe as a staff link's). Never throws: the customer has the link either way. A failure is logged by code and rolls
 * back, so the 'ai.cart_activate' job openAiCart queued stays and tries again.
 */
export async function activateAiCart(accountId: string, cart: AiCart, db?: PrismaClient): Promise<void> {
  try {
    await withTenant({ accountId, role: 'owner' }, (tx) => activateAiCartTx(tx, accountId, cart.sessionId, cart.contactId), db ?? getWorkerPrisma())
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_cart_activate_failed', accountId, error })
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The 'ai.cart_activate' job: activate the cart once its reply's intent is accepted (a replay after a crash finds the intent
 * accepted and never sends, so this is the only activation then). Refused or never sent: nothing to do. Still dispatching or
 * unknown: throws, so the job tries again later (an admin's "It was sent" settles an unknown one). Throws when activation fails.
 */
export async function handleAiCartActivateJob(accountId: string, payload: Record<string, unknown>, db?: PrismaClient): Promise<void> {
  const { sessionId, contactId, inboundMessageId } = payload
  if (typeof sessionId !== 'string' || !UUID.test(sessionId) || typeof contactId !== 'string' || !UUID.test(contactId)
    || typeof inboundMessageId !== 'string' || !inboundMessageId || inboundMessageId.length > 256) throw new Error('Invalid ai.cart_activate payload')
  const { replyIntentKey } = await import('./reply-send')
  await withTenant({ accountId, role: 'owner' }, async (tx) => {
    const [intent] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM outbound_intents
      WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:${replyIntentKey(inboundMessageId)}`}`
    if (!intent || intent.status === 'failed') return
    if (intent.status !== 'accepted') throw new Error('The AI cart reply is not settled yet')
    await activateAiCartTx(tx, accountId, sessionId, contactId)
  }, db ?? getWorkerPrisma())
}
