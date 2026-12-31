import { describe, expect, it } from 'vitest'
import { leadRulePoints, matchedLeadRules, MAX_LEAD_RULE_TEXT, parseLeadRules } from './lead-rules'

const rule = (patch: object = {}) => ({ text: 'mentions a budget', points: 10, enabled: true, ...patch })

describe('parseLeadRules', () => {
  it('takes at most five rules, trimmed, in their order; an empty list clears them', () => {
    expect(parseLeadRules({ rules: [rule({ text: '  asks   only for the price ', points: -10 }), rule({ enabled: false })] }))
      .toEqual([{ text: 'asks only for the price', points: -10, enabled: true }, { text: 'mentions a budget', points: 10, enabled: false }])
    expect(parseLeadRules({ rules: [] })).toEqual([])
    expect(parseLeadRules({ rules: Array.from({ length: 5 }, () => rule({ text: '\u0b95'.repeat(MAX_LEAD_RULE_TEXT), points: 20 })) })).toHaveLength(5)
  })

  it.each([
    null, [], {}, { rules: 'x' }, { rules: [null] }, { rules: [rule()], more: 1 }, { rules: Array.from({ length: 6 }, () => rule()) },
    ...[{ text: 'ab' }, { text: '  a  ' }, { text: 'a'.repeat(121) }, { text: 'one\ntwo' }, { text: 'one\u2028two' }, { text: 'nul\u0000l' }, { text: 'half \ud83d' }, { text: 7 },
      { points: 0 }, { points: 21 }, { points: -21 }, { points: 1.5 }, { points: '10' }, { points: NaN }, { enabled: 1 }, { enabled: undefined }, { id: 'x' }]
      .map((patch) => ({ rules: [rule(patch)] })),
  ])('refuses %j', (body) => expect(parseLeadRules(body)).toBeNull())
})

describe('points', () => {
  const rules = [rule(), rule({ points: 20 }), rule({ points: 15 }), rule({ points: -20 }), rule({ points: -15 })]

  it('counts each named rule once and drops labels that were not sent', () => {
    expect(matchedLeadRules(['r2', 'R1', 'r1', 'r0', 'r6', 'r12', 'x', null, 5], rules)).toEqual([rules[0], rules[1]])
    expect(matchedLeadRules('r1, r4', rules)).toEqual([rules[0], rules[3]])
    for (const none of [undefined, null, 'none', {}, []]) expect(matchedLeadRules(none, rules)).toEqual([])
  })

  it('all rules together move the score by at most 30', () => {
    expect(leadRulePoints(rules.slice(0, 3))).toBe(30)
    expect(leadRulePoints([...rules.slice(3), rule({ points: -5 })])).toBe(-30)
    expect(leadRulePoints([rules[0], rules[3]])).toBe(-10)
    expect(leadRulePoints([])).toBe(0)
  })
})
