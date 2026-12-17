import { describe, expect, it } from 'vitest'
import { extractAction, richReplyRule } from './reply-actions'
import { aiMediaRepliesEnabled, aiRichRepliesEnabled } from './rich-replies-flag'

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
