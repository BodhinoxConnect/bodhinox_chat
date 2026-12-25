import { describe, expect, it } from 'vitest'
import { creditRunway } from './budget-view'

const DAY = 86_400_000
const now = new Date('2027-03-04T12:00:00Z')
const at = (days: number) => new Date(now.getTime() + days * DAY).toISOString()
const base = { used: 300, limit: 1000 as number | null, firstUsedAt: at(-3) as string | null, resetsAt: at(20), now }

describe('creditRunway (v1.3-c)', () => {
  it('projects the average pace: 300 of 1000 in 3 days lasts 7 more days', () => {
    expect(creditRunway(base)).toBe(at(7))
  })
  it.each([
    ['without a limit', { limit: null }], ['with nothing used', { used: 0 }], ['when used up', { used: 1000 }],
    ['over the limit', { used: 1200 }], ['with a zero limit', { limit: 0 }], ['before any use', { firstUsedAt: null }],
    ['with under 3 days of data', { firstUsedAt: at(-2.99) }], ['when it lasts until the reset', { resetsAt: at(7) }],
  ])('says nothing %s', (_name, over) => expect(creditRunway({ ...base, ...over })).toBeNull())
})
