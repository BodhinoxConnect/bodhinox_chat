import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// v1.5-g planning of a payment_link action with the order, the link and the store mocked (the real database is in
// ai-order-taking.integration.test.ts).
const h = vi.hoisted(() => ({
  log: vi.fn(),
  open: vi.fn(),
  load: vi.fn(),
  variants: vi.fn(),
  connected: vi.fn(),
  createLink: vi.fn(),
  order: vi.fn(),
  fail: vi.fn(),
  queue: vi.fn(),
  confirm: vi.fn(),
  orderRow: [] as unknown[],
  conversation: [{ contact_id: 'contact-1', whatsapp_config_id: 'cfg-1' }] as unknown[],
}))
vi.mock('./log', () => ({ logAiEvent: h.log }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
  $queryRaw: async (sql: TemplateStringsArray) => (sql.join('?').includes('FROM orders o') ? h.orderRow : h.conversation), $executeRaw: vi.fn(),
}) }))
vi.mock('@/lib/commerce/storefront', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/storefront')>()),
  assertStoreOpenTx: h.open, loadSession: h.load, loadVariants: h.variants,
}))
vi.mock('@/lib/commerce/storefront-token', () => ({
  deriveStorefrontToken: (id: string, epoch: number) => `${id}.${epoch}`, storefrontUrl: (token: string) => `https://app.test/c/secret-${token}`,
}))
vi.mock('@/lib/payments/links', async (original) => ({
  ...(await original<typeof import('@/lib/payments/links')>()),
  razorpayConnected: h.connected, createPaymentLinkRecord: h.createLink,
}))
vi.mock('@/lib/commerce/manual-orders', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/manual-orders')>()),
  createAiOrderTx: h.order,
}))
vi.mock('./goods-order', () => ({ planGoodsConfirm: h.confirm }))
vi.mock('@/lib/commerce/checkout', () => ({ closeAiOrder: h.fail }))
vi.mock('./sales-followup', async (original) => ({
  ...(await original<typeof import('./sales-followup')>()),
  queueSalesFollowupTx: h.queue,
}))
// A guard that changes any text holding "rzp.io/odd" (the real guards are tested on their own).
vi.mock('./assist/guards', () => ({
  guardCustomerText: (text: string) => ({ ok: true, text: text.includes('rzp.io/odd') ? text.replaceAll('rzp.io/odd', '') : text, flags: [] }),
}))

import { AiOrderRefusal } from '@/lib/commerce/manual-orders'
import { aiPaymentReference, PaymentLinkError } from '@/lib/payments/links'
import { seededUuid } from '@/lib/commerce/storefront'
import type { RichContext } from './agent-assets'
import type { SellItem } from './customer-context'
import { PAYMENT_LINK_SHOWN, planCommerceReply } from './reply-commerce'

const ORIGIN = 'https://app.test'
const ORDER = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const SHORT = 'https://rzp.io/l/abc123'
const CART = `${ORIGIN}/c/secret-${seededUuid('storefront:ai:acct-1:wamid.1')}.1`
const item = (n: number): SellItem => ({
  id: `S${n}`, productId: `p${n}`, variantId: `00000000-0000-4000-8000-00000000000${n}`, name: `Tee ${n}`, sku: `TEE-${n}`,
  retailerId: `TEE-${n}`, productUrl: `${ORIGIN}/s/shop/p/p${n}`,
})
const context = (over: Partial<RichContext> = {}): RichContext => ({
  channel: 'whatsapp', agentId: AGENT, assets: [], selling: true, items: [item(1), item(2)],
  orderTaking: { maxMinor: 100_000, followupText: 'Still want it?', agentId: AGENT }, ...over,
})
const plan = (over: { context?: RichContext; text?: string } = {}) => planCommerceReply(
  { accountId: 'acct-1', role: 'owner' },
  { action: { type: 'payment_link', items: [{ id: 'S1', qty: 2 }] }, context: over.context ?? context(), text: over.text ?? 'Here is your order',
    allow: { urls: [], origins: [] }, healthWorkspace: false, reply: { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' } },
)
const linkResult = (status: string, outcome = 'created', url: string | null = SHORT) => ({ link: { status, short_url: url }, outcome })
const logsOnlyCodes = () => {
  for (const [event] of h.log.mock.calls) expect(Object.keys(event).filter((k) => k !== 'error').sort()).toEqual(['accountId', 'feature', 'reason'])
  expect(JSON.stringify(h.log.mock.calls.map(([e]) => ({ ...e, error: undefined })))).not.toMatch(/https?:|rzp|Here is|Tee|1000/)
}

beforeEach(() => {
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
  vi.stubEnv('AI_SELLING_ENABLED', 'true')
  vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true')
  for (const fn of [h.log, h.open, h.load, h.variants, h.connected, h.createLink, h.order, h.fail, h.queue, h.confirm]) fn.mockReset()
  h.open.mockResolvedValue(undefined)
  h.load.mockResolvedValue(null)
  h.variants.mockImplementation(async (_tx: unknown, _a: string, ids: string[]) => new Map(ids.map((id) => [id, { sellable: true, priceMinor: 500 }])))
  h.connected.mockResolvedValue(true)
  h.order.mockResolvedValue({ orderId: ORDER, created: true })
  h.orderRow = [{ status: 'awaiting_payment', total_minor: BigInt(1000), amount_paid_minor: BigInt(0), currency: 'INR',
    reservation_expires_at: new Date(Date.now() + 30 * 60_000), contact_id: 'contact-1', conversation_id: 'conv-1', reservation_minutes: 30 }]
  h.createLink.mockResolvedValue(linkResult('created'))
  h.fail.mockResolvedValue(true)
  h.queue.mockResolvedValue(undefined)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('payment_link', () => {
  it('switch off or no agent limit: null (the plain text goes) and nothing is made', async () => {
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', '')
    expect(await plan()).toBeNull()
    vi.stubEnv('AI_ORDER_TAKING_ENABLED', 'true')
    expect(await plan({ context: context({ orderTaking: undefined }) })).toBeNull()
    expect(h.order).not.toHaveBeenCalled()
    expect(h.createLink).not.toHaveBeenCalled()
  })

  it('created: an order for the model ids and quantities, the link for the due amount read back, the URL in the text only', async () => {
    const result = await plan()
    expect(result).toMatchObject({ kind: 'link', text: `Here is your order\n${SHORT}`, visible: `Here is your order\n${PAYMENT_LINK_SHOWN}`,
      fallbackText: `Here is your order\n${ORIGIN}/s/shop/p/p1`, aiOrderId: ORDER })
    expect(result?.visible).not.toContain('rzp.io')
    expect(h.order).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      accountId: 'acct-1', conversationId: 'conv-1', inboundMessageId: 'wamid.1', maxMinor: 100_000,
      lines: [{ variantId: item(1).variantId, qty: 2 }],
    }))
    expect(h.createLink).toHaveBeenCalledTimes(1)
    const input = h.createLink.mock.calls[0][0]
    expect(input).toMatchObject({ accountId: 'acct-1', actor: { kind: 'bot' }, amountMinor: 1000, currency: 'INR', orderId: ORDER,
      contactId: 'contact-1', conversationId: 'conv-1', referenceId: aiPaymentReference('acct-1', 'wamid.1') })
    expect(input.expireBy.getTime()).toBeGreaterThanOrEqual(Date.now() + 16 * 60_000 - 1000)
    // The follow-up: half of the 30-minute hold.
    expect(h.queue).toHaveBeenCalledWith(expect.anything(), 'acct-1', { orderId: ORDER, inboundMessageId: 'wamid.1', agentId: AGENT }, expect.any(Date))
    const runAt = h.queue.mock.calls[0][3] as Date
    expect(Math.round((runAt.getTime() - Date.now()) / 60_000)).toBe(15)
    expect(h.fail).not.toHaveBeenCalled()
    logsOnlyCodes()
  })

  it('no follow-up text: no follow-up job', async () => {
    await plan({ context: context({ orderTaking: { maxMinor: 100_000, followupText: null, agentId: AGENT } }) })
    expect(h.queue).not.toHaveBeenCalled()
  })

  describe('a cart that ships (left-d)', () => {
    const withGoods = (goods?: boolean) => context({ orderTaking: { maxMinor: 100_000, followupText: null, agentId: AGENT, ...(goods === undefined ? {} : { goods }) } })
    beforeEach(() => { h.order.mockRejectedValue(new AiOrderRefusal('needs_checkout')) })

    it.each([undefined, false])('workspace setting %s: the cart link as before, no summary is planned', async (goods) => {
      expect(await plan({ context: withGoods(goods) })).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}`, cart: expect.anything() })
      expect(h.confirm).not.toHaveBeenCalled()
    })

    it('setting on: the summary when there is one, else the cart link', async () => {
      const summary = { kind: 'interactive', text: 'summary' }
      h.confirm.mockResolvedValueOnce(summary)
      expect(await plan({ context: withGoods(true) })).toBe(summary)
      expect(h.confirm.mock.calls[0][1]).toMatchObject({ lines: [{ variantId: item(1).variantId, qty: 2 }],
        reply: { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' }, fallbackText: `Here is your order\n${ORIGIN}/s/shop/p/p1` })
      h.confirm.mockResolvedValueOnce(null)
      expect(await plan({ context: withGoods(true) })).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}` })
      expect(h.createLink).not.toHaveBeenCalled()
    })

    it('setting on, any other refusal: never a summary', async () => {
      for (const code of ['over_limit', 'link_exists', 'out_of_stock', 'contact_not_found'] as const) {
        h.order.mockRejectedValue(new AiOrderRefusal(code))
        expect(await plan({ context: withGoods(true) })).toMatchObject({ kind: 'link', cart: expect.anything() })
      }
      expect(h.confirm).not.toHaveBeenCalled()
    })
  })

  it('Razorpay not connected: the cart link, no order', async () => {
    h.connected.mockResolvedValue(false)
    expect(await plan()).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}`, cart: expect.anything() })
    expect(h.order).not.toHaveBeenCalled()
    logsOnlyCodes()
  })

  it.each(['over_limit', 'link_exists', 'out_of_stock'] as const)('order refused (%s): the cart link and no link call', async (code) => {
    h.order.mockRejectedValue(new AiOrderRefusal(code))
    expect(await plan()).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}` })
    expect(h.createLink).not.toHaveBeenCalled()
    expect(h.log.mock.calls.map(([e]) => e.reason)).toContain(`commerce_order_${code}`)
    logsOnlyCodes()
  })

  it.each([
    ['outcome unknown', linkResult('unknown', 'unknown')],
    ['a create still in flight', linkResult('creating', 'existing')],
    ['a stored unknown link on a replay', linkResult('unknown', 'existing')],
  ])('%s: the hand-over plan; nothing is closed or made again', async (_label, result) => {
    h.createLink.mockResolvedValue(result)
    expect(await plan()).toMatchObject({ kind: 'handoff', reason: 'payment_unclear' })
    expect(h.fail).not.toHaveBeenCalled()
    expect(h.queue).not.toHaveBeenCalled()
    logsOnlyCodes()
  })

  it('Razorpay unreachable or busy (thrown): the hand-over plan', async () => {
    h.createLink.mockRejectedValue(new PaymentLinkError('provider_unreachable'))
    expect(await plan()).toMatchObject({ kind: 'handoff' })
    h.createLink.mockRejectedValue(new Error('socket hang up'))
    expect(await plan()).toMatchObject({ kind: 'handoff' })
    expect(h.fail).not.toHaveBeenCalled()
  })

  it('rejected for certain: the order is closed once, then the cart link', async () => {
    h.createLink.mockResolvedValue(linkResult('failed', 'rejected', null))
    expect(await plan()).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}` })
    expect(h.fail).toHaveBeenCalledTimes(1)
    expect(h.fail).toHaveBeenCalledWith('acct-1', ORDER, 'provider_rejected')
    h.fail.mockClear()
    h.createLink.mockRejectedValue(new PaymentLinkError('provider_auth'))
    expect(await plan()).toMatchObject({ kind: 'link', cart: expect.anything() })
    expect(h.fail).toHaveBeenCalledWith('acct-1', ORDER, 'provider_auth')
    expect(h.queue).not.toHaveBeenCalled()
  })

  it('a guard that would change the text with the link: the order is closed, the cart link, no follow-up', async () => {
    h.createLink.mockResolvedValue(linkResult('created', 'created', 'https://rzp.io/odd'))
    expect(await plan()).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}` })
    expect(h.queue).not.toHaveBeenCalled()
    expect(h.fail).toHaveBeenCalledWith('acct-1', ORDER, 'reply_not_sent')
    // A link found from an earlier attempt may already be with the customer: never closed here.
    h.fail.mockClear()
    h.createLink.mockResolvedValue(linkResult('created', 'existing', 'https://rzp.io/odd'))
    await plan()
    expect(h.fail).not.toHaveBeenCalled()
  })

  it('a replay that finds the order paid: null; expired or cancelled: the cart link; no link call', async () => {
    h.order.mockResolvedValue({ orderId: ORDER, created: false })
    h.orderRow = [{ ...(h.orderRow[0] as object), status: 'paid' }]
    expect(await plan()).toBeNull()
    for (const status of ['expired', 'cancelled']) {
      h.orderRow = [{ ...(h.orderRow[0] as object), status }]
      expect(await plan()).toMatchObject({ kind: 'link', text: `Here is your order\n${CART}` })
    }
    expect(h.createLink).not.toHaveBeenCalled()
  })

  it('a replay of a created link gives the same link plan, without the order to close', async () => {
    h.order.mockResolvedValue({ orderId: ORDER, created: false })
    h.createLink.mockResolvedValue(linkResult('created', 'existing'))
    const result = await plan()
    expect(result).toMatchObject({ kind: 'link', text: `Here is your order\n${SHORT}` })
    expect(result).not.toHaveProperty('aiOrderId')
  })

  it('never throws', async () => {
    h.connected.mockRejectedValue(new Error('boom'))
    await expect(plan()).resolves.toMatchObject({ kind: 'link' })
    h.connected.mockResolvedValue(true)
    h.order.mockRejectedValue(new Error('db down'))
    await expect(plan()).resolves.toMatchObject({ kind: 'link' })
    h.order.mockResolvedValue({ orderId: ORDER, created: true })
    h.fail.mockRejectedValue(new Error('db down'))
    h.createLink.mockResolvedValue(linkResult('failed', 'rejected', null))
    await expect(plan()).resolves.toMatchObject({ kind: 'link' })
  })
})
