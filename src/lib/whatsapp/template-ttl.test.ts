import { describe, expect, it } from 'vitest'
import { TEMPLATE_TTL_PRESETS, metaTtlForEdit, templateTtlEnabled, ttlFromMeta, ttlParts, ttlProblem } from './template-ttl'

describe('template delivery time limit', () => {
  it('is on only for exactly "true"', () => {
    expect(templateTtlEnabled({ TEMPLATE_TTL_ENABLED: 'true' })).toBe(true)
    for (const value of [undefined, '', '1', 'TRUE', ' true']) expect(templateTtlEnabled({ TEMPLATE_TTL_ENABLED: value })).toBe(false)
  })

  it.each([
    ['Authentication', 30, 900],
    ['Utility', 30, 43_200],
  ] as const)('accepts %s from %i to %i seconds, 30 days (-1) or no limit', (category, min, max) => {
    for (const ok of [min, max, -1, null, undefined]) expect(ttlProblem(category, ok)).toBeNull()
    for (const out of [min - 1, max + 1, 0, -2]) expect(ttlProblem(category, out)).toBe('range')
    for (const bad of [60.5, '60', true, {}, NaN]) expect(ttlProblem(category, bad)).toBe('invalid')
  })

  it('refuses any limit on a marketing template', () => {
    for (const value of [60, 43_200, -1, '60']) expect(ttlProblem('Marketing', value)).toBe('marketing')
    expect(ttlProblem('Marketing', null)).toBeNull()
  })

  it('offers only presets the server accepts', () => {
    for (const category of ['Authentication', 'Utility'] as const)
      for (const value of TEMPLATE_TTL_PRESETS[category]) expect(ttlProblem(category, value)).toBeNull()
  })

  it('sends the default explicitly when an edit clears a stored limit', () => {
    expect(metaTtlForEdit('Utility', 300, null)).toBe(300)
    expect(metaTtlForEdit('Authentication', null, 60)).toBe(600)
    expect(metaTtlForEdit('Utility', null, 60)).toBe(-1)
    expect(metaTtlForEdit('Utility', null, null)).toBeUndefined()
  })

  it('keeps from Meta only what the database accepts', () => {
    for (const ok of [-1, 30, 2_592_000]) expect(ttlFromMeta(ok)).toBe(ok)
    for (const bad of [0, 29, 2_592_001, 30.5, '60', null, undefined]) expect(ttlFromMeta(bad)).toBeNull()
  })

  it.each([
    [-1, 'days', 30], [30, 'seconds', 30], [60, 'minutes', 1], [90, 'seconds', 90], [900, 'minutes', 15],
    [3600, 'hours', 1], [43_200, 'hours', 12], [86_400, 'days', 1],
  ])('reads %i seconds as %s %i', (seconds, unit, n) => {
    expect(ttlParts(seconds as number)).toEqual({ unit, n })
  })
})
