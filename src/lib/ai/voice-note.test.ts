import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseVoiceFollowUpPayload, voiceFollowUpKey } from './transcribe/job-contract'
import { voiceRepliesEnabled } from './voice-flag'
import { spokenText, stripVoiceNotePrefix, usableTranscript, VOICE_NOTE_PREFIX } from './voice-note'

afterEach(() => vi.unstubAllEnvs())

describe('voice note text (v1.5-b)', () => {
  it.each([['Price.', 'Price'], [' "Order status?" ', 'Order status'], ['कीमत क्या है।', 'कीमत क्या है'], ['가격.', '가격'], ['네네', '네네']])('%j is read as %j', (text, spoken) => {
    expect(spokenText(text)).toBe(spoken)
    expect(usableTranscript(text)).toBe(spoken)
  })
  it.each([[''], [null], [undefined], ['a'], ['네.'], ['... !'], ['Stop.'], ['START'], ['Unsubscribe!']])('%j is left to a person', (text) => {
    expect(usableTranscript(text)).toBeNull()
  })
  it("leaves the workspace's own STOP word to a person", () => {
    expect(usableTranscript('Band karo.')).toBe('Band karo')
    expect(usableTranscript('Band karo.', { optOut: ['band karo'], optIn: [] })).toBeNull()
  })
  it('takes the label off only at the start', () => {
    expect(stripVoiceNotePrefix(`${VOICE_NOTE_PREFIX}hello`)).toBe('hello')
    expect(stripVoiceNotePrefix(`say ${VOICE_NOTE_PREFIX}`)).toBe(`say ${VOICE_NOTE_PREFIX}`)
  })
})

it.each([[undefined, false], ['', false], ['1', false], ['TRUE', false], ['true', true]])('AI_VOICE_REPLIES_ENABLED=%j is %j', (value, on) => {
  vi.stubEnv('AI_VOICE_REPLIES_ENABLED', value)
  expect(voiceRepliesEnabled()).toBe(on)
})

it('accepts only a complete follow-up payload and ignores unknown keys', () => {
  const id = '00000000-0000-4000-8000-000000000001'
  const ok = { conversationId: id, messageId: id, inboundMessageId: 'wamid.1', configOwnerUserId: id, requireHandoffOnUnavailable: false }
  expect(parseVoiceFollowUpPayload({ ...ok, later: 1 })).toEqual(ok)
  for (const bad of [null, {}, { ...ok, messageId: 'x' }, { ...ok, conversationId: 1 }, { ...ok, inboundMessageId: '' }, { ...ok, inboundMessageId: 'x'.repeat(257) },
    { ...ok, configOwnerUserId: null }, { ...ok, requireHandoffOnUnavailable: 'no' }]) expect(parseVoiceFollowUpPayload(bad)).toBeNull()
  expect(voiceFollowUpKey(id)).toBe(`voice-followup:${id}`)
})
