import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// v1.5-f planning: product cards, the link fallback and the cart link, with the store mocked (the real database is in
// ai-selling.integration.test.ts).
const h = vi.hoisted(() => ({
  log: vi.fn(),
  open: vi.fn(),
  issue: vi.fn(),
  load: vi.fn(),
  cart: vi.fn(),
  conversation: [{ contact_id: 'contact-1', whatsapp_config_id: 'cfg-1' }] as unknown[],
}))
vi.mock('./log', () => ({ logAiEvent: h.log }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ $queryRaw: async () => h.conversation }) }))
vi.mock('@/lib/commerce/storefront', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/storefront')>()),
  assertStoreOpenTx: h.open, issueSessionTx: h.issue, loadSession: h.load, updateCartTx: h.cart,
}))

import { StoreError } from '@/lib/commerce/store-settings'
import { seededUuid } from '@/lib/commerce/storefront'
import type { RichContext } from './agent-assets'
import type { SellItem } from './customer-context'
import { planCommerceReply, type CommerceAction } from './reply-commerce'

const ORIGIN = 'https://app.test'
const item = (n: number, over: Partial<SellItem> = {}): SellItem => ({
  id: `S${n}`, productId: `p${n}`, variantId: `00000000-0000-4000-8000-00000000000${n}`, name: `Tee ${n}`, sku: `TEE-${n}`,
  retailerId: `TEE-${n}`, productUrl: `${ORIGIN}/s/shop/p/p${n}`, ...over,
})
const context = (items: SellItem[] = [item(1), item(2), item(3, { retailerId: null })]): RichContext =>
  ({ channel: 'whatsapp', agentId: 'agent-1', assets: [], selling: true, items })
const allow = { urls: [], origins: [] }
const reply = { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' }
const CART = `${ORIGIN}/c/secret-token`
const plan = (action: CommerceAction, over: { context?: RichContext; text?: string; inbound?: string | null } = {}) => planCommerceReply(
  { accountId: 'acct-1', role: 'owner' },
  { action, context: over.context ?? context(), text: over.text ?? 'Here you go', allow, healthWorkspace: false,
    reply: { ...reply, inboundMessageId: over.inbound === undefined ? reply.inboundMessageId : over.inbound } },
)
const logsOnlyCodes = () => {
  for (const [event] of h.log.mock.calls) expect(Object.keys(event).filter((k) => k !== 'error').sort()).toEqual(['accountId', 'feature', 'reason'])
  expect(JSON.stringify(h.log.mock.calls.map(([e]) => ({ ...e, error: undefined })))).not.toMatch(/https?:|secret|Here you go|Tee/)
}

beforeEach(() => {
  vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true')
  vi.stubEnv('AI_SELLING_ENABLED', 'true')
  for (const fn of [h.log, h.open, h.issue, h.load, h.cart]) fn.mockReset()
  h.conversation = [{ contact_id: 'contact-1', whatsapp_config_id: 'cfg-1' }]
  h.open.mockResolvedValue(undefined)
  h.issue.mockResolvedValue({ sessionId: 's', url: CART, created: true })
  h.load.mockResolvedValue({ version: 4 })
  h.cart.mockResolvedValue(undefined)
})
afterEach(() => { vi.unstubAllEnvs() })

describe('products', () => {
  it('one card gives a single product message with the text', async () => {
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S1'] })).toMatchObject({
      kind: 'products', message: { kind: 'product', product: { retailerId: 'TEE-1' }, body: 'Here you go' },
      fallbackText: `Here you go\n${ORIGIN}/s/shop/p/p1`, visible: 'Here you go\n[Products: Tee 1]',
    })
  })
  it('two cards give a product list with the title; an item without a card is left out of it', async () => {
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S2', 'S1', 'S3'] })).toMatchObject({
      kind: 'products',
      message: { kind: 'product_list', header: 'Picks', body: 'Here you go', sections: [{ title: '', products: [{ retailerId: 'TEE-2' }, { retailerId: 'TEE-1' }] }] },
      fallbackText: `Here you go\n${ORIGIN}/s/shop/p/p2\n${ORIGIN}/s/shop/p/p1\n${ORIGIN}/s/shop/p/p3`,
    })
  })
  it('no card possible: the text with the product links, once per product', async () => {
    const items = [item(1, { retailerId: null }), item(2, { retailerId: null, productUrl: `${ORIGIN}/s/shop/p/p1` })]
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S1', 'S2'] }, { context: context(items) }))
      .toEqual({ kind: 'link', text: `Here you go\n${ORIGIN}/s/shop/p/p1`, fallbackText: `Here you go\n${ORIGIN}/s/shop/p/p1`, options: [], asset: null, visible: `Here you go\n${ORIGIN}/s/shop/p/p1` })
  })
  it('a text over 1024 characters goes as text with the links', async () => {
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S1'] }, { text: 'a'.repeat(1025) })).toMatchObject({ kind: 'link' })
  })
  it('a title the guards refuse costs the whole plan', async () => {
    expect(await plan({ type: 'products', title: 'Pay at evil.example/pay', ids: ['S1', 'S2'] })).toBeNull()
  })
  it('text with a link that is not allowed is refused', async () => {
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S1'] }, { text: 'Pay at https://evil.example/pay' })).toBeNull()
    logsOnlyCodes()
  })
  it('an id this reply did not give is refused', async () => {
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S4'] })).toBeNull()
  })
  it.each([
    ['the switch is off', () => { vi.stubEnv('AI_SELLING_ENABLED', '') }, {}],
    ['there is no customer message id', () => {}, { inbound: null }],
    ['the agent may not sell', () => {}, { context: { ...context(), selling: undefined } }],
    ['the reply is on Instagram', () => {}, { context: { ...context(), channel: 'instagram' as const } }],
  ])('nothing when %s', async (_name, setup, over) => {
    setup()
    expect(await plan({ type: 'products', title: 'Picks', ids: ['S1'] }, over)).toBeNull()
    expect(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }, over)).toBeNull()
    expect(h.issue).not.toHaveBeenCalled()
  })
})

describe('cart_link', () => {
  it('issues one seeded shop session, fills it with the quantities, and hides the link in what is logged', async () => {
    const out = await plan({ type: 'cart_link', items: [{ id: 'S2', qty: 3 }, { id: 'S1', qty: 1 }] })
    expect(h.open).toHaveBeenCalledWith(expect.anything(), 'acct-1', 'shop')
    expect(h.issue).toHaveBeenCalledWith(expect.anything(), 'acct-1', {
      sessionId: seededUuid('storefront:ai:acct-1:wamid.1'), contactId: 'contact-1', conversationId: 'conv-1', whatsappConfigId: 'cfg-1',
      purpose: 'shop', orderId: null, ttlHours: 24, createdBy: null,
    })
    expect(h.cart).toHaveBeenCalledWith(expect.anything(), 'acct-1', seededUuid('storefront:ai:acct-1:wamid.1'), {
      expectedVersion: 4, lines: [{ variantId: item(2).variantId, qty: 3 }, { variantId: item(1).variantId, qty: 1 }],
    })
    expect(out).toEqual({
      kind: 'link', text: `Here you go\n${CART}`, visible: 'Here you go\n[Cart link]', options: [], asset: null,
      fallbackText: `Here you go\n${ORIGIN}/s/shop/p/p2\n${ORIGIN}/s/shop/p/p1`,
    })
  })
  it('a replay finds the session it made and leaves its cart alone', async () => {
    h.issue.mockResolvedValue({ sessionId: 's', url: CART, created: false })
    expect(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 2 }] })).toMatchObject({ text: `Here you go\n${CART}` })
    expect(h.cart).not.toHaveBeenCalled()
  })
  it.each([
    ['the store is closed', () => h.open.mockRejectedValue(new StoreError('checkout_disabled'))],
    ['an item is no longer sellable', () => h.cart.mockRejectedValue(new StoreError('variant_unavailable'))],
    ['the database failed', () => h.issue.mockRejectedValue(new Error('boom'))],
  ])('%s: the text with the product links instead', async (_name, setup) => {
    setup()
    expect(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] }))
      .toMatchObject({ kind: 'link', text: `Here you go\n${ORIGIN}/s/shop/p/p1`, visible: `Here you go\n${ORIGIN}/s/shop/p/p1` })
    logsOnlyCodes()
  })
})
