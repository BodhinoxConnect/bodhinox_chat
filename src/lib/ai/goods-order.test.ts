import { describe, expect, it } from 'vitest'
import en from '../../../messages/en.json'
import es from '../../../messages/es.json'
import ko from '../../../messages/ko.json'
import pt from '../../../messages/pt.json'
import { parseAddress } from '@/lib/commerce/storefront'
import { isOwnAiReplyId } from './ai-tap'
import { addressFromMetaForm, goodsOrderTapId, parseGoodsOrderTapId } from './goods-order'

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

describe("Meta's address form", () => {
  const form = { name: 'Asha Rao', phone_number: '+91 98000 00201', in_pin_code: '560001', house_number: '12', floor_number: '3', tower_number: 'B',
    building_name: 'Lake View', address: 'MG Road', landmark_area: 'Near the park', city: 'Bengaluru', state: 'Karnataka' }
  it('becomes a checkout address', () => {
    expect(parseAddress(addressFromMetaForm(form, null))).toEqual({ name: 'Asha Rao', phone: '+919800000201', line1: '12, 3, B, Lake View, MG Road',
      line2: 'Near the park', city: 'Bengaluru', state: 'Karnataka', state_code: null, postal_code: '560001', country: 'IN', instructions: null })
  })
  it("uses the contact's phone when the form has none, and keeps the first line within checkout's limit", () => {
    const { phone_number: _phone, ...rest } = form
    expect(_phone).toBeTruthy()
    const parsed = parseAddress(addressFromMetaForm({ ...rest, address: 'x'.repeat(256) }, '919800000299'))
    expect(parsed.phone).toBe('919800000299')
    expect(parsed.line1).toHaveLength(200)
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
