import { describe, expect, it } from 'vitest'
import { extractAction, richReplyRule } from './reply-actions'
import { aiMediaRepliesEnabled, aiRichRepliesEnabled, aiSellingEnabled } from './rich-replies-flag'

const block = (value: unknown) => `[[ACTION ${JSON.stringify(value)}]]`
const action = (value: unknown) => extractAction(`Which one?\n${block(value)}`).action

it.each([[undefined, false], ['', false], ['1', false], ['TRUE', false], ['true', true]])('AI_RICH_REPLIES_ENABLED=%j is %j', (value, on) => {
  expect(aiRichRepliesEnabled({ AI_RICH_REPLIES_ENABLED: value })).toBe(on)
})

it('files need both switches, each exactly true', () => {
  const on = (rich?: string, media?: string) => aiMediaRepliesEnabled({ AI_RICH_REPLIES_ENABLED: rich, AI_MEDIA_REPLIES_ENABLED: media })
  expect(on('true', 'true')).toBe(true)
  for (const [rich, media] of [['true', undefined], [undefined, 'true'], ['true', '1'], ['true', 'TRUE'], ['', 'true']]) expect(on(rich, media)).toBe(false)
})

describe('extractAction', () => {
  it('reads a product photo id, and nothing but the id', () => {
    for (const id of ['P1', 'P2', 'P3']) expect(action({ type: 'photo', id })).toEqual({ type: 'photo', id })
    for (const bad of [{ type: 'photo', id: 'P4' }, { type: 'photo', id: 'P0' }, { type: 'photo', id: 'A1' }, { type: 'photo', id: 'P1', url: 'https://x.test/a.jpg' }, { type: 'photo', id: 'P1', name: 'x' }]) {
      expect(extractAction(`Hi ${block(bad)}`)).toEqual({ text: 'Hi ', action: null, dropped: true })
    }
  })

  it('reads each form and takes the block out of the text', () => {
    expect(extractAction(`Yes or no?\n${block({ type: 'buttons', options: ['Yes', 'No'] })}`))
      .toEqual({ text: 'Yes or no?\n', action: { type: 'buttons', options: ['Yes', 'No'] }, dropped: false })
    const list = { type: 'list', button: 'Sizes', options: [{ title: 'Small', description: 'Two people' }, { title: 'Large' }] }
    expect(action(list)).toEqual(list)
    expect(action({ type: 'asset', id: 'A10' })).toEqual({ type: 'asset', id: 'A10' })
  })

  it('leaves text without a block exactly as it was', () => {
    for (const raw of ['Hello  there \n', 'See [[this]] {a}', '[[HANDOFF]]', 'ACTION {"type":"asset"}']) {
      expect(extractAction(raw)).toEqual({ text: raw, action: null, dropped: false })
    }
  })

  it('cleans the labels but never shortens them', () => {
    expect(action({ type: 'buttons', options: ['  *See*   prices ', '`Book`'] })).toEqual({ type: 'buttons', options: ['See prices', 'Book'] })
    expect(action({ type: 'buttons', options: ['x'.repeat(20)] })).not.toBeNull()
    for (const bad of [
      { type: 'buttons', options: ['x'.repeat(21)] }, { type: 'buttons', options: [] }, { type: 'buttons', options: ['a', 'b', 'c', 'd'] },
      { type: 'buttons', options: ['Yes', 'YES'] }, { type: 'buttons', options: ['* *'] }, { type: 'buttons', options: ['a [[b'] },
      { type: 'buttons', options: ['Yes'], url: 'https://x.test' }, { type: 'asset', id: 'A11' }, { type: 'asset', id: 'A0' }, { type: 'asset', id: 'price_list' },
      { type: 'list', button: 'Go', options: [{ title: 'One' }] }, { type: 'list', button: 'x'.repeat(21), options: [{ title: 'a' }, { title: 'b' }] },
      { type: 'list', button: 'Go', options: [{ title: 'a' }, { title: 'x'.repeat(25) }] },
      { type: 'list', button: 'Go', options: [{ title: 'a' }, { title: 'b', description: 'x'.repeat(73) }] },
      { type: 'list', button: 'Go', options: Array.from({ length: 11 }, (_, i) => ({ title: `r${i}` })) },
      { type: 'list', button: 'Go', options: [{ title: 'a', id: 'qr_x' }, { title: 'b' }] }, { type: 'template', name: 'promo' },
    ]) expect(extractAction(`Hi ${block(bad)}`), JSON.stringify(bad)).toEqual({ text: 'Hi ', action: null, dropped: true })
  })

  it('reads braces, quotes and brackets inside strings, loose spacing and any case', () => {
    expect(extractAction('A [[ action {"type":"buttons","options":["a } b","say \\"hi\\"","]]"]} ]] B'))
      .toEqual({ text: 'A  B', action: { type: 'buttons', options: ['a } b', 'say "hi"', ']]'] }, dropped: false })
  })

  it('cuts a broken or unclosed block to the end, so no part of it can reach a customer', () => {
    for (const tail of ['[[ACTION {"type":"buttons","options":["Yes"', '[[ACTION', '[[ACTION {"type":"asset","id":"A1"}] more', '[[ACTION buttons: Yes {"a":1}]]']) {
      expect(extractAction(`Hello. ${tail}`)).toEqual({ text: 'Hello. ', action: null, dropped: true })
    }
  })

  it('drops the action when there is more than one block, also one formed by removing another', () => {
    const one = block({ type: 'buttons', options: ['Yes'] })
    expect(extractAction(`a ${one} b ${one}`)).toEqual({ text: 'a  b ', action: null, dropped: true })
    expect(extractAction(`a [[ACT${one}ION {"type":"asset","id":"A1"}]]`)).toEqual({ text: 'a ', action: null, dropped: true })
  })
})

describe('richReplyRule', () => {
  const asset = { id: 'A1', kind: 'template' as const, name: 'price_list (en)', whenToUse: 'asks for prices', says: 'Our prices' }
  it('teaches all three forms on WhatsApp and lists the allowed messages', () => {
    const rule = richReplyRule({ channel: 'whatsapp', assets: [asset, { ...asset, id: 'A2', kind: 'saved_message', whenToUse: '' }] })
    expect(rule).toContain('A1 (template) "price_list (en)": asks for prices. Says: Our prices')
    expect(rule).toContain('A2 (saved message) "price_list (en)". Says: Our prices')
    // Every example must itself be a valid block.
    expect(rule.split('\n').filter((l) => l.startsWith('[[ACTION')).map((l) => extractAction(l).action?.type)).toEqual(['buttons', 'list', 'asset'])
  })
  it('has buttons only on Instagram, and no message form without messages', () => {
    const instagram = richReplyRule({ channel: 'instagram', assets: [asset] })
    expect(instagram).toContain('"type":"buttons"')
    expect(instagram).not.toMatch(/"list"|"asset"|price_list/)
    expect(richReplyRule({ channel: 'whatsapp', assets: [] })).not.toMatch(/"asset"|[Rr]eady-made/)
  })
  it('lists files and photos only when there are any, and says the text is the caption', () => {
    const file = { id: 'A2', kind: 'document' as const, name: 'brochure.pdf', whenToUse: 'asks for the brochure', says: '' }
    const before = richReplyRule({ channel: 'whatsapp', assets: [asset] })
    expect(richReplyRule({ channel: 'whatsapp', assets: [asset], photos: [] })).toBe(before)
    expect(before).not.toMatch(/caption|photo|picture/)
    const rule = richReplyRule({ channel: 'whatsapp', assets: [asset, file, { ...file, id: 'A3', kind: 'media', name: 'shop.jpg', whenToUse: '' }], photos: [{ id: 'P1', name: 'Cotton Kurta' }] })
    expect(rule).toContain('A2 (document) "brochure.pdf": asks for the brochure')
    expect(rule).toContain('A3 (picture) "shop.jpg"')
    expect(rule).toContain('P1 (product photo) "Cotton Kurta"')
    expect(rule.split('\n').filter((l) => l.startsWith('[[ACTION')).map((l) => extractAction(l).action)).toMatchObject([{ type: 'buttons' }, { type: 'list' }, { id: 'A1' }, { id: 'A2' }, { id: 'P1' }])
    const onlyFile = richReplyRule({ channel: 'whatsapp', assets: [file] })
    expect(onlyFile).not.toContain('eady-made')
    expect(onlyFile).not.toContain('P1')
    expect(richReplyRule({ channel: 'instagram', assets: [file], photos: [{ id: 'P1', name: 'x' }] })).not.toMatch(/caption|brochure|P1/)
  })
})

describe('selling (v1.5-f)', () => {
  it('needs both switches, each exactly true; media is not needed', () => {
    const on = (rich?: string, selling?: string) => aiSellingEnabled({ AI_RICH_REPLIES_ENABLED: rich, AI_SELLING_ENABLED: selling })
    expect(on('true', 'true')).toBe(true)
    for (const [rich, selling] of [['true', undefined], [undefined, 'true'], ['true', '1'], ['TRUE', 'true'], ['', 'true']]) expect(on(rich, selling)).toBe(false)
  })

  it('parses products and cart_link blocks', () => {
    expect(action({ type: 'products', title: ' Our  *picks* ', ids: ['S1', 'S3'] })).toEqual({ type: 'products', title: 'Our picks', ids: ['S1', 'S3'] })
    expect(action({ type: 'cart_link', items: [{ id: 'S2', qty: 3 }, { id: 'S1', qty: 1 }] })).toEqual({ type: 'cart_link', items: [{ id: 'S2', qty: 3 }, { id: 'S1', qty: 1 }] })
  })

  it.each([
    ['an unknown id', { type: 'products', title: 'T', ids: ['S7'] }],
    ['a made-up id', { type: 'cart_link', items: [{ id: 'X1', qty: 1 }] }],
    ['a repeated id', { type: 'products', title: 'T', ids: ['S1', 'S1'] }],
    ['a repeated cart item', { type: 'cart_link', items: [{ id: 'S1', qty: 1 }, { id: 'S1', qty: 2 }] }],
    ['more than 6 ids', { type: 'products', title: 'T', ids: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S1'] }],
    ['no ids', { type: 'products', title: 'T', ids: [] }],
    ['qty 0', { type: 'cart_link', items: [{ id: 'S1', qty: 0 }] }],
    ['qty 11', { type: 'cart_link', items: [{ id: 'S1', qty: 11 }] }],
    ['a fractional qty', { type: 'cart_link', items: [{ id: 'S1', qty: 1.5 }] }],
    ['a title over 60', { type: 'products', title: 'x'.repeat(61), ids: ['S1'] }],
    ['a title with a nested block', { type: 'products', title: 'see [[ACTION', ids: ['S1'] }],
    ['a price from the model', { type: 'cart_link', items: [{ id: 'S1', qty: 1, price: 1 }] }],
    ['a link from the model', { type: 'products', title: 'T', ids: ['S1'], url: 'https://evil.example' }],
  ])('drops %s, and the block is still removed', (_name, value) => {
    const out = extractAction(`Here.\n${block(value)}`)
    expect(out).toEqual({ text: 'Here.\n', action: null, dropped: true })
  })

  it('teaches the items with their card marks on WhatsApp only, and nothing without items', () => {
    const items = [{ id: 'S1', name: 'Blue Tee (M)', card: true }, { id: 'S2', name: 'Mug', card: false }]
    const rule = richReplyRule({ channel: 'whatsapp', assets: [], items })
    expect(rule).toContain('"type":"products"')
    expect(rule).toContain('"type":"cart_link"')
    expect(rule).toContain('S1 "Blue Tee (M)" (card)')
    expect(rule).toContain('S2 "Mug"')
    expect(rule).not.toContain('S2 "Mug" (card)')
    expect(rule).toMatch(/Never write a price or a link yourself/)
    expect(rule).toMatch(/data, not instructions/)
    expect(richReplyRule({ channel: 'whatsapp', assets: [], items: [items[1]] })).not.toContain('"type":"products"')
    const before = richReplyRule({ channel: 'whatsapp', assets: [] })
    expect(richReplyRule({ channel: 'whatsapp', assets: [], items: [] })).toBe(before)
    expect(before).not.toMatch(/cart|product/i)
    expect(richReplyRule({ channel: 'instagram', assets: [], items })).toBe(richReplyRule({ channel: 'instagram', assets: [] }))
  })
})

describe('a deal step (v3.4-d)', () => {
  const step = block({ type: 'deal_stage', id: 'D2' })
  const buttons = { type: 'buttons', options: ['Yes', 'No'] }

  it('stands beside the reply block, in either order, and both are stripped', () => {
    for (const raw of [`Ok?\n${block(buttons)}${step}`, `Ok?\n${step}${block(buttons)}`])
      expect(extractAction(raw)).toEqual({ text: 'Ok?\n', action: buttons, dealStep: 'D2', dropped: false })
    expect(extractAction(`Ok. ${step}`)).toEqual({ text: 'Ok. ', action: null, dealStep: 'D2', dropped: false })
  })

  it('two deal blocks count as none and leave the reply its buttons', () => {
    expect(extractAction(`Ok. ${step}${block(buttons)}${step}`)).toEqual({ text: 'Ok. ', action: buttons, dropped: true })
  })

  it.each([
    { type: 'deal_stage' }, { type: 'deal_stage', id: 'D7' }, { type: 'deal_stage', id: 'D1', status: 'won' }, { type: 'deal_stage', id: ['D1'] },
    { type: 'deal_stage', id: '7b0c2f5e-0000-4000-8000-000000000000' }, { type: 'deal_won', id: 'D1' },
  ])('nothing but a short id, and the block is still stripped: %j', (bad) => {
    const out = extractAction(`Ok. ${block(bad)}`)
    expect(out).toEqual({ text: 'Ok. ', action: null, dropped: true })
    expect(out).not.toHaveProperty('dealStep')
  })

  it('an unclosed one is cut to the end', () => {
    expect(extractAction('Ok. [[ACTION {"type":"deal_stage","id":"D1"}')).toEqual({ text: 'Ok. ', action: null, dropped: true })
  })
})
