import { describe, expect, it } from 'vitest'

// v1.5-g pure parts: the switch, the payment_link block and its prompt rule, the AI link reference and the follow-up rules.
import { aiPaymentReference, BODHINOX_REFERENCE } from '@/lib/payments/links'
import { assetText, choseFile, richPromptSection, type RichContext } from './agent-assets'
import { extractAction, richReplyRule } from './reply-actions'
import { aiOrderTakingEnabled } from './rich-replies-flag'
import { followupDelayMinutes, followupSkip, type FollowupFacts } from './sales-followup'

describe('aiOrderTakingEnabled', () => {
  it('is on only with rich replies, selling and order taking all exactly "true"', () => {
    const on = { AI_RICH_REPLIES_ENABLED: 'true', AI_SELLING_ENABLED: 'true', AI_ORDER_TAKING_ENABLED: 'true' }
    expect(aiOrderTakingEnabled(on)).toBe(true)
    expect(aiOrderTakingEnabled({ ...on, AI_RICH_REPLIES_ENABLED: undefined })).toBe(false)
    expect(aiOrderTakingEnabled({ ...on, AI_SELLING_ENABLED: 'false' })).toBe(false)
    expect(aiOrderTakingEnabled({ ...on, AI_ORDER_TAKING_ENABLED: 'TRUE' })).toBe(false)
    expect(aiOrderTakingEnabled({})).toBe(false)
  })
})

describe('the payment_link block', () => {
  const block = (json: string) => extractAction(`Sure, here it is. [[ACTION ${json}]]`)
  it('parses ids and quantities, and is always stripped from the text', () => {
    const r = block('{"type":"payment_link","items":[{"id":"S1","qty":2},{"id":"S6","qty":10}]}')
    expect(r.action).toEqual({ type: 'payment_link', items: [{ id: 'S1', qty: 2 }, { id: 'S6', qty: 10 }] })
    expect(r.text).toBe('Sure, here it is. ')
  })
  it.each([
    ['an extra key', '{"type":"payment_link","items":[{"id":"S1","qty":1}],"amount":100}'],
    ['an extra item key', '{"type":"payment_link","items":[{"id":"S1","qty":1,"price":5}]}'],
    ['duplicate ids', '{"type":"payment_link","items":[{"id":"S1","qty":1},{"id":"S1","qty":2}]}'],
    ['qty 0', '{"type":"payment_link","items":[{"id":"S1","qty":0}]}'],
    ['qty 11', '{"type":"payment_link","items":[{"id":"S1","qty":11}]}'],
    ['7 items', `{"type":"payment_link","items":[${[1, 2, 3, 4, 5, 6, 1].map((n, i) => `{"id":"S${i < 6 ? n : 1}","qty":1}`).join(',')}]}`],
    ['an unknown id', '{"type":"payment_link","items":[{"id":"S7","qty":1}]}'],
    ['no items', '{"type":"payment_link","items":[]}'],
  ])('refuses %s, and still strips the block', (_label, json) => {
    const r = block(json)
    expect(r.action).toBeNull()
    expect(r.dropped).toBe(true)
    expect(r.text).not.toContain('ACTION')
  })
})

describe('richReplyRule and order taking', () => {
  const items = [{ id: 'S1', name: 'Tee', card: false }]
  it('mentions payment_link only when order taking is on, on WhatsApp, with items', () => {
    expect(richReplyRule({ channel: 'whatsapp', assets: [], items })).not.toContain('payment_link')
    const on = richReplyRule({ channel: 'whatsapp', assets: [], items, orderTaking: true })
    expect(on).toContain('"type":"payment_link"')
    expect(on).toMatch(/clearly said they want to buy these items now/)
    expect(on).toMatch(/never say that the order is paid or confirmed/)
    expect(on).toMatch(/never state a total or shipping cost yourself/)
    expect(richReplyRule({ channel: 'instagram', assets: [], items, orderTaking: true })).not.toContain('payment_link')
    expect(richReplyRule({ channel: 'whatsapp', assets: [], items: [], orderTaking: true })).not.toContain('payment_link')
  })
})

describe('aiPaymentReference', () => {
  it('is deterministic per account and customer message, fits Razorpay and the table, and is a Bodhinox reference', () => {
    const ref = aiPaymentReference('acct-1', 'wamid.1')
    expect(ref).toBe(aiPaymentReference('acct-1', 'wamid.1'))
    expect(ref).not.toBe(aiPaymentReference('acct-2', 'wamid.1'))
    expect(ref).not.toBe(aiPaymentReference('acct-1', 'wamid.2'))
    expect(ref).toMatch(/^ai_/)
    expect(ref).toMatch(/^[A-Za-z0-9_-]{16,40}$/)
    expect(ref.length).toBeLessThanOrEqual(40)
    expect(BODHINOX_REFERENCE.test(ref)).toBe(true)
  })
  it("does not claim a merchant's own ai_ reference", () => {
    for (const ref of ['ai_order_1234', 'ai_12345678', `ai_${'a'.repeat(31)}`, `ai_${'a'.repeat(33)}`]) expect(BODHINOX_REFERENCE.test(ref)).toBe(false)
    expect(BODHINOX_REFERENCE.test(`ai_${'a'.repeat(32)}`)).toBe(true)
    expect(BODHINOX_REFERENCE.test('co_order1234')).toBe(true)
  })
})

describe('the follow-up', () => {
  it('waits half the hold, 10 to 120 minutes', () => {
    expect(followupDelayMinutes(15)).toBe(10)
    expect(followupDelayMinutes(30)).toBe(15)
    expect(followupDelayMinutes(61)).toBe(30)
    expect(followupDelayMinutes(1000)).toBe(120)
    expect(followupDelayMinutes(Number.NaN)).toBe(10)
  })

  const now = new Date('2027-01-10T12:00:00Z')
  const ok: FollowupFacts = {
    switchOn: true,
    order: { source: 'ai', status: 'awaiting_payment' },
    link: { status: 'created', createdAt: new Date('2027-01-10T11:30:00Z'), shortUrl: 'https://rzp.io/l/x' },
    replyIntent: 'accepted',
    lastCustomerAt: new Date('2027-01-10T11:29:00Z'),
    conversation: { assigned: false, botPaused: false, aiDisabled: false, spam: false },
    consent: null,
    followupText: 'Still want it?',
    now,
  }
  it('sends only when everything passes', () => { expect(followupSkip(ok)).toBeNull() })
  it.each<[string, Partial<FollowupFacts>]>([
    ['switch_off', { switchOn: false }],
    ['not_ai_order', { order: { source: 'manual', status: 'awaiting_payment' } }],
    ['not_ai_order', { order: null }],
    ['order_not_awaiting', { order: { source: 'ai', status: 'paid' } }],
    ['order_not_awaiting', { order: { source: 'ai', status: 'expired' } }],
    ['link_not_open', { link: { ...ok.link!, status: 'paid' } }],
    ['link_not_open', { link: { ...ok.link!, status: 'unknown' } }],
    ['link_not_open', { link: null }],
    ['reply_not_sent', { replyIntent: 'unknown' }],
    ['reply_not_sent', { replyIntent: null }],
    ['customer_replied', { lastCustomerAt: new Date('2027-01-10T11:45:00Z') }],
    ['taken_over', { conversation: { ...ok.conversation!, assigned: true } }],
    ['taken_over', { conversation: { ...ok.conversation!, botPaused: true } }],
    ['taken_over', { conversation: { ...ok.conversation!, aiDisabled: true } }],
    ['taken_over', { conversation: { ...ok.conversation!, spam: true } }],
    ['window_closed', { now: new Date('2027-01-11T10:29:00Z') }],
    ['window_closed', { lastCustomerAt: null }],
    ['consent', { consent: 'opted_out' }],
    ['no_text', { followupText: null }],
    ['no_text', { followupText: '   ' }],
  ])('skips with %s', (code, over) => {
    expect(followupSkip({ ...ok, ...over })).toBe(code)
  })
})

describe('agent-assets and payment_link', () => {
  const items = [{ id: 'S1', productId: 'p', variantId: 'v', name: 'Blue Tee', sku: 'T', retailerId: null, productUrl: 'https://app.test/p' }]
  const context: RichContext = { channel: 'whatsapp', agentId: 'a', assets: [], selling: true, items }
  const action = { type: 'payment_link' as const, items: [{ id: 'S1', qty: 1 }] }
  it('assetText gives the item names and choseFile is true (a block-only reply never sends names alone)', () => {
    expect(assetText(action, context)).toBe('Blue Tee')
    expect(choseFile(action, context)).toBe(true)
  })
  it('the prompt section teaches payment_link only with orderTaking set', () => {
    expect(richPromptSection(context)).not.toContain('payment_link')
    expect(richPromptSection({ ...context, orderTaking: { maxMinor: 100, followupText: null, agentId: 'a' } })).toContain('payment_link')
  })
})
