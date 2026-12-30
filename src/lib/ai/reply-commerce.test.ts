import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// v1.5-f planning: product cards, the link fallback and the cart link, with the store mocked (the real database is in
// ai-selling.integration.test.ts).
const h = vi.hoisted(() => ({
  log: vi.fn(),
  open: vi.fn(),
  issue: vi.fn(),
  load: vi.fn(),
  cart: vi.fn(),
  variants: vi.fn(),
  revoke: vi.fn(),
  remind: vi.fn(),
  exec: vi.fn(),
  intent: [] as unknown[],
  conversation: [{ contact_id: 'contact-1', whatsapp_config_id: 'cfg-1' }] as unknown[],
}))
vi.mock('./log', () => ({ logAiEvent: h.log }))
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ worker: true }) }))
vi.mock('@/lib/db/tenant', () => ({ withTenant: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({
  $queryRaw: async (sql: TemplateStringsArray) => (sql.join('?').includes('outbound_intents') ? h.intent : h.conversation), $executeRaw: h.exec,
}) }))
vi.mock('@/lib/commerce/storefront', async (original) => ({
  ...(await original<typeof import('@/lib/commerce/storefront')>()),
  assertStoreOpenTx: h.open, issueSessionTx: h.issue, loadSession: h.load, updateCartTx: h.cart, loadVariants: h.variants,
  revokeOtherShopLinksTx: h.revoke,
}))
vi.mock('@/lib/commerce/storefront-token', () => ({
  deriveStorefrontToken: (id: string, epoch: number) => `${id}.${epoch}`, storefrontUrl: (token: string) => `https://app.test/c/secret-${token}`,
}))
vi.mock('@/lib/commerce/cart-followups', () => ({ queueAbandonedCartTx: h.remind }))

import { StoreError } from '@/lib/commerce/store-settings'
import { seededUuid } from '@/lib/commerce/storefront'
import type { RichContext } from './agent-assets'
import type { SellItem } from './customer-context'
import { activateAiCart, aiCartActivateJobKey, handleAiCartActivateJob, openAiCart, planCommerceReply, type CommerceAction } from './reply-commerce'

const ORIGIN = 'https://app.test'
const item = (n: number, over: Partial<SellItem> = {}): SellItem => ({
  id: `S${n}`, productId: `p${n}`, variantId: `00000000-0000-4000-8000-00000000000${n}`, name: `Tee ${n}`, sku: `TEE-${n}`,
  retailerId: `TEE-${n}`, productUrl: `${ORIGIN}/s/shop/p/p${n}`, ...over,
})
const context = (items: SellItem[] = [item(1), item(2), item(3, { retailerId: null })]): RichContext =>
  ({ channel: 'whatsapp', agentId: 'agent-1', assets: [], selling: true, items })
const allow = { urls: [], origins: [] }
const reply = { conversationId: 'conv-1', contactId: 'contact-1', inboundMessageId: 'wamid.1' }
const SESSION = seededUuid('storefront:ai:acct-1:wamid.1')
const CART = `${ORIGIN}/c/secret-${SESSION}.1`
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
  for (const fn of [h.log, h.open, h.issue, h.load, h.cart, h.variants, h.revoke, h.remind, h.exec]) fn.mockReset()
  h.intent = []
  h.conversation = [{ contact_id: 'contact-1', whatsapp_config_id: 'cfg-1' }]
  h.open.mockResolvedValue(undefined)
  h.issue.mockResolvedValue({ sessionId: 's', url: CART, created: true })
  h.load.mockResolvedValue(null)
  h.cart.mockResolvedValue(undefined)
  h.variants.mockImplementation(async (_tx: unknown, _a: string, ids: string[]) => new Map(ids.map((id) => [id, { sellable: true, priceMinor: 500 }])))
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

const lines = [{ variantId: item(2).variantId, qty: 3 }, { variantId: item(1).variantId, qty: 1 }]
const aiCart = { sessionId: SESSION, url: CART, contactId: 'contact-1', conversationId: 'conv-1', whatsappConfigId: 'cfg-1', lines, inboundMessageId: 'wamid.1' }

describe('cart_link', () => {
  it('only reads: plans the seeded session and its link, makes nothing, and hides the link in what is logged', async () => {
    const out = await plan({ type: 'cart_link', items: [{ id: 'S2', qty: 3 }, { id: 'S1', qty: 1 }] })
    expect(h.open).toHaveBeenCalledWith(expect.anything(), 'acct-1', 'shop')
    expect(h.issue).not.toHaveBeenCalled()
    expect(h.cart).not.toHaveBeenCalled()
    expect(h.revoke).not.toHaveBeenCalled()
    expect(h.remind).not.toHaveBeenCalled()
    expect(out).toEqual({
      kind: 'link', text: `Here you go\n${CART}`, visible: 'Here you go\n[Cart link]', options: [], asset: null,
      fallbackText: `Here you go\n${ORIGIN}/s/shop/p/p2\n${ORIGIN}/s/shop/p/p1`, cart: aiCart,
    })
  })
  it('a replay plans the link of the session an earlier attempt made', async () => {
    h.load.mockResolvedValue({ id: SESSION, contact_id: 'contact-1', token_epoch: 2 })
    expect(await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 2 }] })).toMatchObject({ text: `Here you go\n${ORIGIN}/c/secret-${SESSION}.2` })
  })
  it.each([
    ['the store is closed', () => h.open.mockRejectedValue(new StoreError('checkout_disabled'))],
    ['an item is no longer sellable', () => h.variants.mockResolvedValue(new Map())],
    ['the seeded session is another contact\'s', () => h.load.mockResolvedValue({ id: SESSION, contact_id: 'other', token_epoch: 1 })],
    ['the database failed', () => h.load.mockRejectedValue(new Error('boom'))],
  ])('%s: the text with the product links instead', async (_name, setup) => {
    setup()
    const out = await plan({ type: 'cart_link', items: [{ id: 'S1', qty: 1 }] })
    expect(out).toMatchObject({ kind: 'link', text: `Here you go\n${ORIGIN}/s/shop/p/p1`, visible: `Here you go\n${ORIGIN}/s/shop/p/p1` })
    expect(out).not.toHaveProperty('cart')
    logsOnlyCodes()
  })
})

describe('openAiCart and activateAiCart (send time)', () => {
  it('opens the session with its lines, leaving other links open and queueing no reminder', async () => {
    h.load.mockResolvedValue({ version: 4 })
    await openAiCart('acct-1', aiCart)
    expect(h.issue).toHaveBeenCalledWith(expect.anything(), 'acct-1', {
      sessionId: SESSION, contactId: 'contact-1', conversationId: 'conv-1', whatsappConfigId: 'cfg-1',
      purpose: 'shop', source: 'ai', orderId: null, ttlHours: 24, createdBy: null, keepOtherLinks: true,
    })
    expect(h.cart).toHaveBeenCalledWith(expect.anything(), 'acct-1', SESSION, { expectedVersion: 4, lines, queueReminder: false })
  })
  it('a replay finds the session it made and leaves its cart alone', async () => {
    h.issue.mockResolvedValue({ sessionId: SESSION, url: CART, created: false })
    await openAiCart('acct-1', aiCart)
    expect(h.cart).not.toHaveBeenCalled()
  })
  it('refuses when the store closed or the link would differ', async () => {
    h.issue.mockResolvedValue({ sessionId: SESSION, url: `${ORIGIN}/c/other`, created: false })
    await expect(openAiCart('acct-1', aiCart)).rejects.toBeInstanceOf(StoreError)
    h.open.mockRejectedValue(new StoreError('checkout_disabled'))
    await expect(openAiCart('acct-1', aiCart)).rejects.toBeInstanceOf(StoreError)
  })
  it('after Meta accepted: revokes the other shop links and queues the reminder; never throws', async () => {
    h.load.mockResolvedValue({ order_id: null, cart: [{ variant_id: item(1).variantId, qty: 1 }] })
    await activateAiCart('acct-1', aiCart)
    expect(h.revoke).toHaveBeenCalledWith(expect.anything(), 'acct-1', 'contact-1', SESSION, true)
    expect(h.remind).toHaveBeenCalledWith(expect.anything(), 'acct-1', SESSION)
    h.revoke.mockRejectedValue(new Error('boom'))
    await expect(activateAiCart('acct-1', aiCart)).resolves.toBeUndefined()
    expect(h.log).toHaveBeenCalledWith(expect.objectContaining({ reason: 'commerce_cart_activate_failed' }))
    logsOnlyCodes()
  })

  const sqlOf = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?')
  it('openAiCart queues the activation safety net (ids only) in its own transaction, before the send', async () => {
    h.load.mockResolvedValue({ version: 4 })
    await openAiCart('acct-1', aiCart)
    const insert = h.exec.mock.calls.find((call) => sqlOf(call).includes('INSERT INTO jobs'))!
    expect(insert).toBeDefined()
    expect(insert.slice(1)).toEqual(expect.arrayContaining(['ai.cart_activate', 'acct-1', aiCartActivateJobKey(SESSION)]))
    expect(JSON.parse(insert.find((v) => typeof v === 'string' && v.startsWith('{')) as string))
      .toEqual({ sessionId: SESSION, contactId: 'contact-1', inboundMessageId: 'wamid.1' })
  })
  it('a successful activation removes the safety net; a failed one leaves it to try again', async () => {
    h.load.mockResolvedValue({ order_id: null, cart: [] })
    await activateAiCart('acct-1', aiCart)
    expect(h.exec.mock.calls.some((call) => sqlOf(call).includes('DELETE FROM jobs') && call.includes(aiCartActivateJobKey(SESSION)))).toBe(true)
    h.exec.mockReset()
    h.revoke.mockRejectedValue(new Error('boom'))
    await activateAiCart('acct-1', aiCart)
    expect(h.exec).not.toHaveBeenCalled()
  })
  describe('the ai.cart_activate job', () => {
    const payload = { sessionId: SESSION, contactId: '00000000-0000-4000-8000-0000000000c1', inboundMessageId: 'wamid.1' }
    it('activates once the reply was accepted (a replay after a crash never activates by itself)', async () => {
      h.intent = [{ status: 'accepted' }]
      h.load.mockResolvedValue({ order_id: null, cart: [{ variant_id: item(1).variantId, qty: 1 }] })
      await handleAiCartActivateJob('acct-1', payload)
      expect(h.revoke).toHaveBeenCalledWith(expect.anything(), 'acct-1', payload.contactId, SESSION, true)
      expect(h.remind).toHaveBeenCalledWith(expect.anything(), 'acct-1', SESSION)
    })
    it('does nothing for a reply that was refused or never sent, and waits for an unsettled one', async () => {
      for (const intent of [[], [{ status: 'failed' }]]) {
        h.intent = intent
        await handleAiCartActivateJob('acct-1', payload)
      }
      expect(h.revoke).not.toHaveBeenCalled()
      for (const status of ['dispatching', 'unknown']) {
        h.intent = [{ status }]
        await expect(handleAiCartActivateJob('acct-1', payload)).rejects.toThrow('not settled')
      }
      expect(h.revoke).not.toHaveBeenCalled()
    })
    it('a session already revoked or ordered: revokes nothing and queues no reminder, and the job is done', async () => {
      h.intent = [{ status: 'accepted' }]
      for (const over of [{ revoked_at: new Date() }, { order_id: 'order-1' }]) {
        h.load.mockResolvedValue({ revoked_at: null, order_id: null, cart: [{ variant_id: item(1).variantId, qty: 1 }], ...over })
        await handleAiCartActivateJob('acct-1', payload)
      }
      expect(h.revoke).not.toHaveBeenCalled()
      expect(h.remind).not.toHaveBeenCalled()
      expect(h.exec.mock.calls.filter((call) => sqlOf(call).includes('DELETE FROM jobs'))).toHaveLength(2)
    })
    it('throws when activation fails, so the job tries again; refuses a bad payload', async () => {
      h.intent = [{ status: 'accepted' }]
      h.load.mockResolvedValue({ revoked_at: null, order_id: null, cart: [] })
      h.revoke.mockRejectedValue(new Error('boom'))
      await expect(handleAiCartActivateJob('acct-1', payload)).rejects.toThrow('boom')
      await expect(handleAiCartActivateJob('acct-1', { ...payload, sessionId: 'x' })).rejects.toThrow('Invalid')
    })
  })
})
