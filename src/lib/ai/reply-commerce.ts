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
import { aiSellingEnabled } from './rich-replies-flag'

export type CommerceAction = Extract<ReplyAction, { type: 'products' | 'cart_link' }>

export const isCommerceAction = (action: ReplyAction | null | undefined): action is CommerceAction =>
  action?.type === 'products' || action?.type === 'cart_link'

/** The chosen items, in the model's order, or null when one id is not this reply's. */
export function chosenItems(action: CommerceAction, context: Pick<RichContext, 'items'> | null): SellItem[] | null {
  const ids = action.type === 'products' ? action.ids : action.items.map((i) => i.id)
  const items = ids.map((id) => context?.items?.find((i) => i.id === id))
  return items.every((i): i is SellItem => !!i) ? items : null
}

/** The visible text of a cart link plan: the bearer link never reaches the AI activity log. */
export const CART_LINK_SHOWN = '[Cart link]'

/** The guarded text, or null when a guard refused it or would change it. */
function guarded(text: string, allow: UrlAllowlist, extraUrls: string[], healthWorkspace: boolean): string | null {
  const result = guardCustomerText(text, { allow: { ...allow, urls: [...allow.urls, ...extraUrls] }, healthWorkspace })
  return result.ok && result.text === text && !result.flags.length ? text : null
}

const linkPlan = (text: string, fallbackText: string, visible = text): RichPlan & { kind: 'link' } =>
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
    const [{ COMMERCE_MESSAGE_LIMITS, commerceMessageRefusal }, store, { StoreError }, { deriveStorefrontToken, storefrontUrl }] = await Promise.all([
      import('@/lib/commerce/catalog-send'), import('@/lib/commerce/storefront'), import('@/lib/commerce/store-settings'),
      import('@/lib/commerce/storefront-token'),
    ])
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
    let cart: AiCart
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
          conversationId: reply.conversationId, whatsappConfigId: conversation.whatsapp_config_id, lines, inboundMessageId: reply.inboundMessageId!,
        }
      }, db ?? getWorkerPrisma())
    } catch (error) {
      logAiEvent({ feature: 'auto_reply', reason: error instanceof StoreError ? 'commerce_cart_refused' : 'commerce_plan_failed', accountId, error })
      return linkPlan(fallbackText, fallbackText)
    }
    const url = cart.url
    const withCart = guarded(`${text}\n${url}`, allow, [url], healthWorkspace)
    if (withCart === null) {
      logAiEvent({ feature: 'auto_reply', reason: 'commerce_guard_blocked', accountId })
      return linkPlan(fallbackText, fallbackText)
    }
    return { ...linkPlan(withCart, fallbackText, withCart.replace(url, CART_LINK_SHOWN)), cart }
  } catch (error) {
    logAiEvent({ feature: 'auto_reply', reason: 'commerce_plan_failed', accountId, error })
    return null
  }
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
      whatsappConfigId: cart.whatsappConfigId, purpose: 'shop', orderId: null,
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
