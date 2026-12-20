import { describe, expect, it } from 'vitest'
import { HANDOFF_MESSAGE_MAX_CHARS, normalizeFallback, optionsError, optionsFromRules, optionsToPatch, withoutFallbackKeys, type HandoffOptions } from './handoff-options'

const PERSON = '33333333-3333-4333-8333-333333333333'
const DEFAULTS: HandoffOptions = { mode: 'off', message: '', onSensitive: false, to: 'default', userId: null }

describe('normalizeFallback', () => {
  it('keeps nothing for defaults, blank own text or a person without an id', () => {
    for (const raw of [null, undefined, 'x', {}, { handoff_message_mode: 'off', handoff_message: 'Hi', handoff_message_on_sensitive: true, handoff_to: 'default', handoff_user_id: PERSON },
      { handoff_message_mode: 'custom', handoff_message: '  ' }, { handoff_to: 'person' }, { handoff_to: 'person', handoff_user_id: 'me' }, { handoff_to: 'boss' }]) {
      expect(normalizeFallback(raw)).toEqual({})
    }
  })
  it('keeps only the keys that belong to the choice', () => {
    expect(normalizeFallback({ handoff_message_mode: 'workspace', handoff_message: 'old', handoff_to: 'queue', handoff_user_id: PERSON }))
      .toEqual({ handoff_message_mode: 'workspace', handoff_to: 'queue' })
    expect(normalizeFallback({ handoff_message_mode: 'custom', handoff_message: ' Hi ', handoff_message_on_sensitive: true, handoff_to: 'person', handoff_user_id: PERSON }))
      .toEqual({ handoff_message_mode: 'custom', handoff_message: 'Hi', handoff_message_on_sensitive: true, handoff_to: 'person', handoff_user_id: PERSON })
  })
  it('a malformed choice does not affect the other', () => {
    expect(normalizeFallback({ handoff_message_mode: 7, handoff_to: 'last_handler' })).toEqual({ handoff_to: 'last_handler' })
  })
})

describe('editor options', () => {
  it('round-trip through the saved keys, and always send all five so a default clears a stored one', () => {
    const all: HandoffOptions = { mode: 'custom', message: 'Hi', onSensitive: true, to: 'person', userId: PERSON }
    for (const o of [DEFAULTS, all, { ...DEFAULTS, mode: 'workspace', to: 'last_handler' } as HandoffOptions]) {
      expect(Object.keys(optionsToPatch(o))).toHaveLength(5)
      expect(optionsFromRules(normalizeFallback(optionsToPatch(o)))).toEqual(o)
      expect(normalizeFallback({ ...normalizeFallback(optionsToPatch(all)), ...optionsToPatch(o) })).toEqual(normalizeFallback(optionsToPatch(o)))
    }
  })
  it('explains what is missing', () => {
    const custom = (message: string) => optionsError({ ...DEFAULTS, mode: 'custom', message })
    expect(optionsError(DEFAULTS)).toBeNull()
    expect(custom(' ')).toBe('message_empty')
    expect(custom('a'.repeat(HANDOFF_MESSAGE_MAX_CHARS))).toBeNull()
    expect(custom('क'.repeat(HANDOFF_MESSAGE_MAX_CHARS))).toBeNull()
    expect(custom('a'.repeat(HANDOFF_MESSAGE_MAX_CHARS + 1))).toBe('message_too_long')
    expect(custom('Hi {{name}}')).toBe('message_content')
    expect(custom('Hi\u0007')).toBe('message_content')
    expect(optionsError({ ...DEFAULTS, to: 'person' })).toBe('person_missing')
    expect(optionsError({ ...DEFAULTS, to: 'person', userId: PERSON })).toBeNull()
  })
  it('withoutFallbackKeys leaves the other rules', () => {
    expect(withoutFallbackKeys({ keywords: ['refund'], ...optionsToPatch(DEFAULTS) })).toEqual({ keywords: ['refund'] })
  })
})
