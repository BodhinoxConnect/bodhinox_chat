import { describe, expect, it } from 'vitest'
import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'
import { parseAddress } from '@/lib/commerce/storefront'
import { isOwnAiReplyId } from './ai-tap'
import { addressFromMetaForm, findGoodsOrderTap, goodsOrderTapId, isPlainYes, parseGoodsOrderTapId, type TapRow } from './goods-order'

// left-d without a database (ai-goods-orders.integration.test.ts has the orders themselves).
const SESSION = '11111111-1111-4111-8111-111111111111'

describe('the confirm button id', () => {
  it('reads back what it wrote, and is one of the AI ids that flows treat as text', () => {
    const id = goodsOrderTapId(SESSION, 54_900)
    expect(parseGoodsOrderTapId(id)).toEqual({ sessionId: SESSION, totalMinor: 54_900 })
    expect(isOwnAiReplyId(id)).toBe(true)
    expect(id.length).toBeLessThanOrEqual(256)
  })
  it.each([null, undefined, '', 'ai:b1', 'Yes, confirm', 'ai:order:not-a-uuid:100', `ai:order:${SESSION}`, `ai:order:${SESSION}:`, `ai:order:${SESSION}:-1`,
    `ai:order:${SESSION}:12.5`, `ai:order:${SESSION}:abc`, `ai:order:${SESSION}:${'9'.repeat(16)}`, `ai:order:${SESSION}:100:200`, `x ai:order:${SESSION}:100`,
    `ai:order:${SESSION}:100\n`])('refuses %j', (id) => {
    expect(parseGoodsOrderTapId(id)).toBeNull()
  })
  it('still leaves workflow buttons alone', () => {
    expect(isOwnAiReplyId('qr_token')).toBe(false)
    expect(isOwnAiReplyId(`qr_ai:order:${SESSION}:1`)).toBe(false)
  })
})

describe('the tap a reply answers', () => {
  const now = Date.now()
  const row = (message_id: string, reply: string | null = null, minutesAgo = 0, over: Partial<TapRow> = {}): TapRow =>
    ({ message_id, sender_type: 'customer', interactive_reply_id: reply, content_type: reply ? 'interactive' : 'text', content_text: reply ? 'Yes, confirm' : 'ok',
      created_at: new Date(now - minutesAgo * 60_000), ...over })
  const said = (content_text: string | null, minutesAgo = 0, content_type = 'text') => row(`t${minutesAgo}`, null, minutesAgo, { content_text, content_type })
  const YES = goodsOrderTapId(SESSION, 100), tap = { sessionId: SESSION, totalMinor: 100 }
  it('is the message itself, or a tap just before plain yes words, also several of them', () => {
    expect(findGoodsOrderTap([row('m1', YES)], 'm1')).toEqual(tap)
    expect(findGoodsOrderTap([row('m3'), row('m2'), row('m1', YES, 1), row('s', null, 2, { sender_type: 'bot' })], 'm3')).toEqual(tap)
    // Something the shop sent after the words does not hide them.
    expect(findGoodsOrderTap([row('b', null, 0, { sender_type: 'bot' }), row('m2'), row('m1', YES, 1)], 'm2')).toEqual(tap)
  })
  it.each<[string, TapRow[]]>([
    ['an answered tap', [row('m2'), row('b', null, 1, { sender_type: 'bot' }), row('m1', YES, 2)]],
    ['a tap answered by a person', [row('m2'), row('a', null, 1, { sender_type: 'agent' }), row('m1', YES, 2)]],
    ['a later tap on Change something', [row('m2'), row('c', 'ai:b2', 1), row('m1', YES, 2)]],
    ['Change something as the message itself', [row('m2', 'ai:b2'), row('m1', YES, 1)]],
    ['an old tap', [row('m2'), row('m1', YES, 16)]],
    ['a deleted tap', [row('m2'), row('m1', YES, 1, { deleted_by_customer_at: new Date(now) })]],
    ['a tap newer than the message', [row('m3', YES), row('m2')]],
    ['no such message', [row('m1', YES)]],
    ['a tap whose next message was deleted', [row('m2', null, 0, { deleted_by_customer_at: new Date(now) }), row('m1', YES, 1)]],
  ])('is not %s', (_name, rows) => {
    expect(findGoodsOrderTap(rows, 'm2')).toBeNull()
  })
  it.each<[string, TapRow[]]>([
    ['no, cancel', [said('no, cancel')]],
    ['make it 1 not 2', [said('make it 1 not 2')]],
    ['a change hidden before a later ok', [said('ok'), said('make it 1 not 2', 1), said('thanks', 2)]],
    ['a change after an ok', [said('no, cancel'), said('ok', 1)]],
    ['a photo', [said(null, 0, 'image')]],
    ['a photo with ok as its caption', [said('ok', 0, 'image')]],
    ['a photo before the ok', [said('ok'), said(null, 1, 'image')]],
    ['an empty text', [said(null)]],
  ])('is not one followed by %s', (_name, after) => {
    expect(findGoodsOrderTap([...after, row('m1', YES, 5)], 't0')).toBeNull()
  })
  it.each(['ok', 'OK.', 'Okay!', 'yes', 'Haan ji', 'ha', 'thanks', 'Ok, thank you!', 'done', '👍', '👍🏽👍', 'ok👍', '🙏', 'theek hai', 'हाँ', 'जी हां', 'ठीक है।', 'धन्यवाद'])('%s is a plain yes', (text) => {
    expect(isPlainYes(text)).toBe(true)
  })
  it.each(['', ' ', '.', null, 'no', 'no thanks', 'ok?', 'yes but 1', 'ok cancel', 'nahi', 'not ok', 'thank', 'hai', 'ok 2', 'नहीं', '👎', 'ok👎', 'don’t', 'haan par kal'])('%j is for the AI to read', (text) => {
    expect(isPlainYes(text)).toBe(false)
  })
})

describe("Meta's address form", () => {
  const form = { name: 'Asha Rao', phone_number: '+91 98000 00201', in_pin_code: '560001', house_number: '12', floor_number: '3', tower_number: 'B',
    building_name: 'Lake View', address: 'MG Road', landmark_area: 'Near the park', city: 'Bengaluru', state: 'Karnataka' }
  it('becomes a checkout address', () => {
    expect(parseAddress(addressFromMetaForm(form, null))).toEqual({ name: 'Asha Rao', phone: '+919800000201', line1: '12, 3, B, Lake View, MG Road',
      line2: 'Near the park', city: 'Bengaluru', state: 'Karnataka', state_code: null, postal_code: '560001', country: 'IN', instructions: null })
  })
  it("uses the contact's phone when the form has none, and moves a long street to the second line uncut", () => {
    const { phone_number: _phone, ...rest } = form
    expect(_phone).toBeTruthy()
    const parsed = parseAddress(addressFromMetaForm({ ...rest, address: 'x'.repeat(180) }, '919800000299'))
    expect(parsed.phone).toBe('919800000299')
    expect(parsed).toMatchObject({ line1: '12, 3, B, Lake View', line2: `${'x'.repeat(180)}, Near the park` })
  })
  it.each([['street', { address: 'x'.repeat(256) }], ['building', { building_name: 'x'.repeat(256) }], ['landmark', { landmark_area: 'x'.repeat(256) }],
    ['street with nothing before it', { house_number: '', floor_number: '', tower_number: '', building_name: '', address: 'x'.repeat(201) }]])(
    'a %s too long for either line is refused, never cut', (_part, over) => {
      expect(() => parseAddress(addressFromMetaForm({ ...form, ...over }, null))).toThrow()
    })
  it.each(['name', 'city', 'in_pin_code'])('without %s checkout refuses it', (key) => {
    expect(() => parseAddress(addressFromMetaForm({ ...form, [key]: undefined }, null))).toThrow()
  })
  it('without any street part checkout refuses it', () => {
    expect(() => parseAddress(addressFromMetaForm({ name: 'Asha', in_pin_code: '560001', city: 'Bengaluru' }, '919800000299'))).toThrow()
  })
})

describe('the texts customers get', () => {
  it.each(Object.entries({ en, es, ko, pt }))('%s: button titles fit and nothing claims a payment or a delivery', (_locale, messages) => {
    const texts = Object.entries(messages.Storefront.payment as Record<string, string>).filter(([key]) => /^ai[A-Z]/.test(key))
    expect(texts).toHaveLength(17)
    for (const [key, text] of texts) {
      if (key === 'aiConfirmYes' || key === 'aiConfirmChange') expect(text.length, key).toBeLessThanOrEqual(20)
      expect(text, key).not.toMatch(/\b(paid|confirmed|shipped|delivered|pagado|confirmado|enviado|entregado|entregue)\b|결제 완료|결제되었|확정되었|발송되었|배송되었/i)
    }
  })
})
