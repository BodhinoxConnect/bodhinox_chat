// left-d: the AI takes an order for goods that ship, in two steps (AI_ORDER_TAKING_ENABLED, the agent's limit, and the
// workspace setting goods_orders_enabled; WhatsApp only).
//
//   1. planGoodsConfirm   a payment_link action whose cart ships becomes a summary with the full total, shipping included,
//                         and a "Yes, confirm" button. Only when the customer's delivery address is known and a shipping
//                         rate serves it; otherwise null, and the cart link goes as before. openAiGoodsOrder stores the cart
//                         and address as a storefront session just before the send. No order is made, no stock is held.
//   2. planGoodsOrderTap  only a tap on that button (the id Meta's webhook stored, never typed text) places the order,
//                         through checkout's own placeOrder, and answers with the order page, where the customer pays.
//                         Words typed after the tap stop it unless they only agree or say thanks (findGoodsOrderTap).
//
// The total is always the checkout code's. The button id carries the total the customer was shown only so that placeOrder can
// refuse when it is no longer right; the id is no credential, so the session must also be this chat's and this contact's.
// One order per summary: the session id is seeded from the customer message, and a session places one order.
// Every text here is the server's own (never the model's) and never says paid, confirmed, shipped or delivered.
//
// Nothing here sends (reply-send.ts does). Logs carry reason codes only, never text, amounts, addresses or links. The commerce
// modules load only when needed, so a reply that takes no order stays light.

import type { PrismaClient } from '@prisma/client'
import type { StorefrontAddress } from '@/lib/commerce/storefront'
import { getWorkerPrisma } from '@/lib/db/prisma'
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant'
import { formatMoney } from '@/lib/format/money'
import { getT } from '@/lib/i18n/translate'
import { validateInteractivePayload, type InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import type { AiGoodsOrder, RichContext, RichPlan } from './agent-assets'
import { logAiEvent } from './log'
import { CART_LINK_SHOWN, HANDOFF_PLAN, linkPlan, PAYMENT_LINK_SHOWN } from './reply-commerce'

type OrderTaking = NonNullable<RichContext['orderTaking']>
interface Reply { conversationId: string; contactId: string; inboundMessageId: string }

/** The confirm button's id: the session and the total the customer was shown, in minor units. */
export const GOODS_ORDER_TAP = /^ai:order:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,15})$/
export const goodsOrderTapId = (sessionId: string, totalMinor: number): string => `ai:order:${sessionId}:${totalMinor}`

export interface GoodsOrderTap { sessionId: string; totalMinor: number }
export function parseGoodsOrderTapId(id: string | null | undefined): GoodsOrderTap | null {
  const match = id ? GOODS_ORDER_TAP.exec(id) : null
  if (!match) return null
  const totalMinor = Number(match[2])
  return Number.isSafeInteger(totalMinor) ? { sessionId: match[1], totalMinor } : null
}

export interface TapRow {
  message_id: string | null; sender_type: string; interactive_reply_id: string | null; created_at: string | Date; deleted_by_customer_at?: string | Date | null
  content_type?: string | null; content_text?: string | null
}
/** A tap this long before the message being answered no longer counts. */
const TAP_BEFORE_TEXT_MS = 15 * 60_000

/** The only words that may follow a confirm tap without being read: plain agreement and thanks (English, Hindi, Hinglish). */
const PLAIN_YES = new Set(['ok', 'okay', 'okk', 'okie', 'k', 'yes', 'yess', 'yeah', 'yep', 'yup', 'ya', 'sure', 'confirm', 'confirmed', 'done', 'great', 'perfect',
  'thanks', 'thank you', 'thankyou', 'thx', 'haan', 'han', 'haa', 'ha', 'haanji', 'ji', 'theek hai', 'thik hai', 'shukriya', 'dhanyavad', 'dhanyawad',
  'हाँ', 'हां', 'हा', 'जी', 'ओके', 'ठीक है', 'धन्यवाद', 'शुक्रिया', '👍', '👌', '🙏', '✅'].map((words) => words.normalize('NFKC')))

/** True when the whole text is words of PLAIN_YES ("Ok, thank you!"). Any other word, and a question mark, is for the AI to read. */
export function isPlainYes(text: string | null | undefined): boolean {
  const words = (text ?? '').normalize('NFKC').toLowerCase().replace(/[\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, '').replace(/[👍👌🙏✅]/gu, ' $& ')
    .split(/[\s.,!।]+/u).filter(Boolean)
  if (!words.length) return false
  for (let i = 0; i < words.length; i++) {
    if (PLAIN_YES.has(words[i])) continue
    if (!PLAIN_YES.has(`${words[i]} ${words[i + 1]}`)) return false
    i++
  }
  return true
}

/**
 * The confirm tap a reply to `inboundMessageId` answers: that message itself, or the newest button the customer tapped just
 * before it with nothing from the business in between (customers tap, then type "ok"). A newer tap on another button wins.
 * Everything the customer sent after the tap must be a plain yes or thanks: "no, cancel", "make it 1 not 2", a photo or a
 * message they deleted is null, so the AI reads it and no order is placed; the button still works for a new tap.
 * `rows` are the chat's newest messages, newest first.
 */
export function findGoodsOrderTap(rows: readonly TapRow[], inboundMessageId: string): GoodsOrderTap | null {
  const at = rows.findIndex((r) => r.sender_type === 'customer' && r.message_id === inboundMessageId)
  if (at < 0) return null
  if (rows[at].interactive_reply_id) return parseGoodsOrderTapId(rows[at].interactive_reply_id)
  const answered = new Date(rows[at].created_at).getTime()
  for (const row of rows.slice(at)) {
    if (row.sender_type !== 'customer' || !(answered - new Date(row.created_at).getTime() <= TAP_BEFORE_TEXT_MS)) return null
    if (row.deleted_by_customer_at) return null
    if (row.interactive_reply_id) return parseGoodsOrderTapId(row.interactive_reply_id)
    if (row.content_type !== 'text' || !isPlainYes(row.content_text)) return null
  }
  return null
}

/** An ordinary AI button (ai-tap.ts): the model reads its label as typed text. */
const CHANGE_ID = 'ai:b2'
const LINE_NAME_MAX = 60
/** An address form sent in the chat longer ago than this is not used (addresses saved in the shop account have no limit). */
const ADDRESS_MESSAGE_DAYS = 30
/** What the AI activity log keeps instead of the customer's name, city and PIN. */
const ADDRESS_SHOWN = '[Delivery address]'

const load = async () => {
  const [store, settings, token] = await Promise.all([
    import('@/lib/commerce/storefront'), import('@/lib/commerce/store-settings'), import('@/lib/commerce/storefront-token'),
  ])
  return { store, StoreError: settings.StoreError, sessionUrl: (id: string, epoch: number) => token.storefrontUrl(token.deriveStorefrontToken(id, epoch)) }
}
const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>, db?: PrismaClient) =>
  withTenant({ accountId, role: 'owner' }, op, db ?? getWorkerPrisma())
const log = (accountId: string, code: string, error?: unknown) =>
  logAiEvent({ feature: 'auto_reply', reason: `commerce_goods_${code}`, accountId, ...(error === undefined ? {} : { error }) })

/** The session one customer message's summary uses (another seed than the AI cart link's). */
export async function goodsOrderSessionId(accountId: string, inboundMessageId: string): Promise<string> {
  const { seededUuid } = await import('@/lib/commerce/storefront')
  return seededUuid(`storefront:ai-order:${accountId}:${inboundMessageId}`)
}

/** Checkout's limit for an address line (parseAddress). */
const LINE_MAX = 200

/** The fields of Meta's address form (India only; inbound-structured.ts) as a checkout address, still to be checked by parseAddress. */
export function addressFromMetaForm(values: Record<string, unknown>, contactPhone: string | null): unknown {
  const v = (key: string) => (typeof values[key] === 'string' && (values[key] as string).trim() ? (values[key] as string).trim() : null)
  const join = (...keys: string[]) => keys.map(v).filter(Boolean).join(', ')
  const unit = ['house_number', 'floor_number', 'tower_number', 'building_name']
  // Never cut: a form too long for line 1 moves its street to line 2, and one that still does not fit is refused by parseAddress.
  const oneLine = join(...unit, 'address')
  const [line1, line2] = oneLine.length <= LINE_MAX ? [oneLine, v('landmark_area')] : [join(...unit), join('address', 'landmark_area') || null]
  return {
    name: v('name'), phone: v('phone_number') ?? contactPhone, line1, line2, city: v('city'), state: v('state'), state_code: null, postal_code: v('in_pin_code'),
    country: 'IN', instructions: null,
  }
}

/**
 * Where this customer wants the goods: the newer of the last address form they sent in this chat (30 days) and their newest
 * saved address in the shop. Null (the cart link goes, where they choose) when there is none, when checkout would refuse the
 * newer one (an older address is not what they asked for), or when another address of theirs would look the same in the
 * summary, which shows only name, city and PIN.
 */
export async function loadDeliveryAddressTx(tx: TenantTransaction, accountId: string, contactId: string, conversationId: string): Promise<StorefrontAddress | null> {
  const { parseAddress } = await import('@/lib/commerce/storefront')
  const [shared] = await tx.$queryRaw<{ address: unknown; phone: string | null; at: Date }[]>`
    SELECT m.interactive_payload->'address' AS address, k.phone, m.created_at AS at
    FROM messages m
    JOIN conversations c ON c.account_id=m.account_id AND c.id=m.conversation_id AND c.contact_id=${contactId}::uuid
    JOIN contacts k ON k.account_id=c.account_id AND k.id=c.contact_id
    WHERE m.account_id=${accountId}::uuid AND m.conversation_id=${conversationId}::uuid AND m.sender_type='customer'
      AND m.content_type='interactive' AND m.interactive_payload ? 'address'
      AND m.created_at > now() - make_interval(days => ${ADDRESS_MESSAGE_DAYS}::int)
    ORDER BY m.created_at DESC, m.arrival_sequence DESC LIMIT 1`
  const saved = await tx.$queryRaw<(Record<string, unknown> & { at: Date })[]>`
    SELECT name, phone, line1, line2, city, state, state_code, postal_code, country, instructions, updated_at AS at
    FROM shop_customer_addresses WHERE account_id=${accountId}::uuid AND contact_id=${contactId}::uuid
    ORDER BY updated_at DESC, id LIMIT 50`
  const parsed = (value: unknown) => { try { return parseAddress(value) } catch { return null } }
  const known = saved.map((row) => ({ at: row.at, address: parsed(row) }))
  if (shared?.address && typeof shared.address === 'object')
    known.push({ at: shared.at, address: parsed(addressFromMetaForm(shared.address as Record<string, unknown>, shared.phone)) })
  const chosen = known.sort((a, b) => b.at.getTime() - a.at.getTime())[0]?.address
  if (!chosen) return null
  const plain = (...parts: (string | null)[]) => parts.map((p) => (p ?? '').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '')).join('|')
  const shown = (a: StorefrontAddress) => plain(a.name, a.city, a.postal_code)
  const street = (a: StorefrontAddress) => plain(`${a.line1}${a.line2 ?? ''}`)
  return known.some(({ address: a }) => a && shown(a) === shown(chosen) && street(a) !== street(chosen)) ? null : chosen
}

/** Why there is no summary: the cart link goes instead. */
class GoodsRefusal extends Error {
  constructor(readonly code: string) { super(code); this.name = 'GoodsRefusal' }
}

/**
 * Step 1: the summary with the confirm button for a cart checkout would ship, or null (the cart link goes). Read only: the
 * session is written at send time (openAiGoodsOrder). Never throws.
 */
export async function planGoodsConfirm(ctx: TenantContext, args: {
  lines: { variantId: string; qty: number }[]
  reply: Reply
  orderTaking: OrderTaking
  /** The reply's text with the product links, already guarded. */
  fallbackText: string
}, db?: PrismaClient): Promise<RichPlan | null> {
  const { lines, reply, orderTaking, fallbackText } = args
  const accountId = ctx.accountId
  try {
    const [{ store, StoreError }, { extrasNotRequired }, { loadBuyerSettingsTx }, sessionId] = await Promise.all([
      load(), import('@/lib/commerce/manual-orders'), import('@/lib/commerce/buyer-settings'), goodsOrderSessionId(accountId, reply.inboundMessageId),
    ])
    const now = new Date()
    try {
      return await worker(accountId, async (tx) => {
        await store.assertStoreOpenTx(tx, accountId, 'shop')
        const [conversation] = await tx.$queryRaw<{ contact_id: string | null; whatsapp_config_id: string | null }[]>`
          SELECT contact_id::text AS contact_id, whatsapp_config_id::text AS whatsapp_config_id FROM conversations
          WHERE account_id=${accountId}::uuid AND id=${reply.conversationId}::uuid`
        if (!conversation?.contact_id || conversation.contact_id !== reply.contactId) throw new GoodsRefusal('contact_not_found')
        if (await otherAiOrderTx(tx, accountId, reply.conversationId, sessionId)) throw new GoodsRefusal('order_exists')
        const address = await loadDeliveryAddressTx(tx, accountId, reply.contactId, reply.conversationId)
        if (!address) throw new GoodsRefusal('no_address')

        const { result } = await store.quoteSessionTx(tx, accountId, {
          id: sessionId, token_epoch: 1, contact_id: reply.contactId, conversation_id: reply.conversationId,
          whatsapp_config_id: conversation.whatsapp_config_id, purpose: 'shop',
          expires_at: new Date(now.getTime() + store.STOREFRONT_TTL.defaultHours * 3_600_000), revoked_at: null, order_id: null,
          cart: lines.map((l) => ({ variant_id: l.variantId, qty: l.qty })), address, coupon_code: null, payment_method: 'online',
          delivery_method: 'ship', use_store_credit: false, use_points: false, extras: null, version: 1,
        }, { now })
        if (!result.ok) throw new GoodsRefusal(result.code)
        const quote = result.quote
        if (quote.digitalOnly || !quote.shipping || quote.totalMinor <= 0 || quote.payableMinor !== quote.totalMinor) throw new GoodsRefusal('needs_checkout')
        if (!extrasNotRequired(await loadBuyerSettingsTx(tx, accountId), now, true)) throw new GoodsRefusal('extras_required')
        // The agent's limit counts what the customer pays, shipping included.
        if (quote.totalMinor > orderTaking.maxMinor) throw new GoodsRefusal('over_limit')
        const variants = await store.loadVariants(tx, accountId, lines.map((l) => l.variantId))
        if (lines.some((l) => { const v = variants.get(l.variantId); return !v || (v.trackInventory && v.available !== null && v.available < l.qty) }))
          throw new GoodsRefusal('out_of_stock')
        const existing = await store.loadSession(tx, accountId, sessionId)
        if (existing && (existing.contact_id !== reply.contactId || existing.order_id)) throw new GoodsRefusal('session_used')

        const t = getT('Storefront.payment')
        const money = (minor: number) => formatMoney(minor, quote.currency, { locale: 'en' })
        const itemLines = quote.lines.map((l) => {
          const choice = Object.values(l.optionValues).filter(Boolean).join(' / ')
          const name = (choice ? `${l.productName} (${choice})` : l.productName).replace(/\s+/g, ' ').trim().slice(0, LINE_NAME_MAX)
          const line = t('aiConfirmLine', { qty: l.qty, name })
          return l.gift ? `${line} ${t('aiConfirmGift')}` : line
        })
        const bodyWith = (deliverTo: string) => [
          t('aiConfirmIntro'), ...itemLines,
          quote.shippingMinor > 0 ? t('aiConfirmShipping', { amount: money(quote.shippingMinor) }) : t('aiConfirmShippingFree'),
          t('aiConfirmTotal', { amount: money(quote.totalMinor) }), deliverTo, t('aiConfirmAsk'),
        ].join('\n')
        // The short form only (as the shop's "use my last address"): never the street or phone.
        const body = bodyWith(t('aiConfirmAddress', { name: address.name, city: address.city, postalCode: address.postal_code }))
        const options = [t('aiConfirmYes'), t('aiConfirmChange')]
        const payload: InteractiveMessagePayload = {
          kind: 'buttons', body, buttons: [{ id: goodsOrderTapId(sessionId, quote.totalMinor), title: options[0] }, { id: CHANGE_ID, title: options[1] }],
        }
        if (!validateInteractivePayload(payload).ok) throw new GoodsRefusal('summary_too_long')
        return {
          kind: 'interactive' as const, payload, asset: null, text: body, options, visible: `${bodyWith(ADDRESS_SHOWN)}\n\nOptions: ${options.join(', ')}`,
          goodsOrder: {
            sessionId, contactId: reply.contactId, conversationId: reply.conversationId, whatsappConfigId: conversation.whatsapp_config_id,
            lines, address, totalMinor: quote.totalMinor, inboundMessageId: reply.inboundMessageId, fallbackText,
          },
        }
      }, db)
    } catch (error) {
      if (error instanceof GoodsRefusal || error instanceof StoreError) log(accountId, error.code)
      else log(accountId, 'plan_failed', error)
      return null
    }
  } catch (error) {
    log(accountId, 'plan_failed', error)
    return null
  }
}

/** One live AI order per chat: another one still awaiting payment (not this session's own). */
async function otherAiOrderTx(tx: TenantTransaction, accountId: string, conversationId: string, sessionId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<unknown[]>`SELECT 1 AS found FROM orders
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND source='ai' AND status='awaiting_payment'
      AND storefront_session_id IS DISTINCT FROM ${sessionId}::uuid LIMIT 1`
  return rows.length > 0
}

/**
 * True when a newer summary of this chat already led to an order, in any status: by its button, or on the page it opened. The
 * tapped summary is then an older cart. Other shop links do not count, so a page order is matched to the summary's seeded id.
 */
async function supersededTx(tx: TenantTransaction, accountId: string, conversationId: string, sessionId: string): Promise<boolean> {
  const newer = await tx.$queryRaw<{ id: string; source: string }[]>`SELECT s.id::text AS id, o.source FROM orders o
    JOIN storefront_sessions s ON s.account_id=o.account_id AND s.order_id=o.id AND s.purpose='shop'
    WHERE o.account_id=${accountId}::uuid AND o.conversation_id=${conversationId}::uuid
      AND s.created_at > (SELECT t.created_at FROM storefront_sessions t WHERE t.account_id=${accountId}::uuid AND t.id=${sessionId}::uuid)`
  if (!newer.length || newer.some((s) => s.source === 'ai')) return newer.length > 0
  const asked = await tx.$queryRaw<{ message_id: string }[]>`SELECT message_id FROM messages
    WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND sender_type='customer' AND message_id IS NOT NULL
      AND created_at > (SELECT t.created_at - interval '1 day' FROM storefront_sessions t WHERE t.account_id=${accountId}::uuid AND t.id=${sessionId}::uuid)
    ORDER BY created_at DESC LIMIT 1000`
  const summaries = new Set(await Promise.all(asked.map((m) => goodsOrderSessionId(accountId, m.message_id))))
  return newer.some((s) => summaries.has(s.id))
}

/**
 * placeOrder locks the contact, not the chat, so two summaries of one chat tapped at the same moment can both place. Under the
 * chat's lock, an order that finds another one closes itself in the same transaction, so exactly one stays. True when closed.
 */
async function closeIfSecondTx(tx: TenantTransaction, accountId: string, conversationId: string, sessionId: string, orderId: string): Promise<boolean> {
  await tx.$queryRaw`SELECT 1 AS locked FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid FOR UPDATE`
  if (!await otherAiOrderTx(tx, accountId, conversationId, sessionId)) return false
  const { closeUnpaidOrderTx } = await import('@/lib/commerce/checkout')
  return !!await closeUnpaidOrderTx(tx, accountId, orderId, 1, 'ai_reply_not_sent', null)
}

/**
 * Store the cart and address the summary shows, after the reply's last check and just before the provider call. Written again
 * on a replay, so the session always matches the message being sent. The contact's other shop links stay open and nothing is
 * queued. Throws StoreError when the shop refuses, or when the session already placed its order: then nothing was sent.
 */
export async function openAiGoodsOrder(accountId: string, order: AiGoodsOrder, db?: PrismaClient): Promise<void> {
  const { store, StoreError } = await load()
  await worker(accountId, async (tx) => {
    await store.assertStoreOpenTx(tx, accountId, 'shop')
    await store.issueSessionTx(tx, accountId, {
      sessionId: order.sessionId, contactId: order.contactId, conversationId: order.conversationId, whatsappConfigId: order.whatsappConfigId,
      purpose: 'shop', source: 'ai', orderId: null, ttlHours: store.STOREFRONT_TTL.defaultHours, createdBy: null, keepOtherLinks: true,
    })
    const session = await store.loadSession(tx, accountId, order.sessionId)
    if (!session) throw new StoreError('not_found')
    if (session.order_id) throw new StoreError('conflict')
    await store.updateCartTx(tx, accountId, order.sessionId, { expectedVersion: session.version, lines: order.lines, queueReminder: false })
    await store.setAddressTx(tx, accountId, order.sessionId, { expectedVersion: session.version + 1, address: order.address })
  }, db)
}

/** placeOrder refusals after which the summary itself is dead; any other refusal lets the customer finish on the page. */
const DEAD_SESSION: ReadonlySet<string> = new Set(['session_expired', 'not_found', 'checkout_disabled', 'store_not_configured'])

/**
 * Step 2: the customer tapped "Yes, confirm". Places the session's order once, for exactly the total they were shown, and
 * returns what to answer: the order page to pay on, the same page for a repeated tap, the page as a cart when something
 * changed (price, stock, limits), or a short text. The hand-over plan when the outcome is unknown: a person takes over and
 * nothing is tried again (a later tap finds the order, if one was made). Never throws.
 */
export async function planGoodsOrderTap(ctx: TenantContext, args: { tap: GoodsOrderTap; orderTaking: OrderTaking; reply: Reply },
  db?: PrismaClient): Promise<RichPlan> {
  const { tap, orderTaking, reply } = args
  const accountId = ctx.accountId
  try {
    const { store, StoreError, sessionUrl } = await load()
    const t = getT('Storefront.payment')
    const say = (key: string, values?: Record<string, string>) => { const text = t(key, values); return linkPlan(text, text) }
    const withUrl = (text: string, url: string, shown: string) => linkPlan(`${text}\n${url}`, t('aiOrderNotSent'), `${text}\n${shown}`)
    /** The answer for a session that already placed its order (a second tap, or a replay of the first). */
    const placed = (orderId: string, status: string | undefined, url: string): RichPlan => {
      const reference = store.orderReference(orderId)
      if (status === 'awaiting_payment') return withUrl(t('aiOrderAlready', { reference }), url, PAYMENT_LINK_SHOWN)
      return !status || status === 'expired' || status === 'cancelled' ? say('aiOrderExpired') : say('aiOrderDone', { reference })
    }

    const { session, status, other, superseded } = await worker(accountId, async (tx) => {
      const session = await store.loadSession(tx, accountId, tap.sessionId)
      return {
        session,
        status: session?.order_id ? (await store.loadOrder(tx, accountId, session.order_id))?.status : undefined,
        other: await otherAiOrderTx(tx, accountId, reply.conversationId, tap.sessionId),
        superseded: !!session && !session.order_id && await supersededTx(tx, accountId, reply.conversationId, tap.sessionId),
      }
    }, db)
    // The id is no credential: the session must be this chat's and this contact's.
    if (!session || session.purpose !== 'shop' || session.contact_id !== reply.contactId || session.conversation_id !== reply.conversationId) {
      log(accountId, 'tap_unknown')
      return say('aiOrderExpired')
    }
    const url = sessionUrl(session.id, session.token_epoch)
    if (session.order_id) return placed(session.order_id, status, url)
    const now = new Date()
    if (session.revoked_at || session.expires_at.getTime() <= now.getTime()) return say('aiOrderExpired')
    // The customer has ordered from a newer summary: this older cart is not placed too, nor offered on the page.
    if (superseded) return say(other ? 'aiOrderOther' : 'aiOrderExpired')

    /** The same cart as a link: the page shows what changed and the customer finishes there. */
    const finishHere = (code: string): RichPlan => {
      log(accountId, `tap_${code}`)
      return {
        ...withUrl(t('aiOrderFinishHere'), url, CART_LINK_SHOWN),
        cart: {
          sessionId: session.id, url, contactId: reply.contactId, conversationId: reply.conversationId, whatsappConfigId: session.whatsapp_config_id,
          lines: store.sessionCart(session), inboundMessageId: reply.inboundMessageId,
        },
      }
    }
    if (tap.totalMinor > orderTaking.maxMinor) return finishHere('over_limit')
    if (other) return say('aiOrderOther')
    // They opened the page (a finish-here link) and chose cash or another delivery there: they finish there too.
    if (session.payment_method !== 'online' || session.delivery_method !== 'ship') return finishHere('changed')

    let order: { orderId: string; created: boolean }
    try {
      const { placeOrder } = await import('@/lib/commerce/checkout')
      order = await placeOrder(accountId, session.id, {
        expectedVersion: session.version, expectedTotalMinor: tap.totalMinor,
        clientRequestId: store.seededUuid(`ai-order-place:${accountId}:${session.id}`), source: 'ai',
      }, now)
    } catch (error) {
      if (!(error instanceof StoreError)) throw error
      if (!DEAD_SESSION.has(error.code)) return finishHere(error.code)
      log(accountId, `tap_${error.code}`)
      return say('aiOrderExpired')
    }
    if (!order.created) {
      const found = await worker(accountId, (tx) => store.loadOrder(tx, accountId, order.orderId), db)
      return placed(order.orderId, found?.status, url)
    }
    try {
      if (await worker(accountId, (tx) => closeIfSecondTx(tx, accountId, reply.conversationId, session.id, order.orderId), db)) return say('aiOrderOther')
    } catch (error) {
      // The order itself is good; only the check for a second one did not run.
      log(accountId, 'second_check_failed', error)
    }
    try {
      const { orderEventTx } = await import('@/lib/payments/ledger')
      await worker(accountId, (tx) => orderEventTx(tx, accountId, order.orderId, 'ai_created'), db)
    } catch (error) {
      // Only the timeline label is missing.
      log(accountId, 'event_failed', error)
    }
    // Made by this tap, so no earlier answer carried it: closed again if this one certainly does not go (closeAiOrderOfPlan).
    return { ...withUrl(t('aiOrderPlaced', { reference: store.orderReference(order.orderId) }), url, PAYMENT_LINK_SHOWN), aiOrderId: order.orderId }
  } catch (error) {
    log(accountId, 'tap_failed', error)
    return HANDOFF_PLAN
  }
}
