import { describe, expect, it } from 'vitest'
import { NO_ANSWER_SENTINEL, assessConfidence, noKnowledgeHandoff, retrievalScore, stripSentinels } from './confidence'

describe('noKnowledgeHandoff', () => {
  it('hands off only when the switch is on and nothing matched', () => {
    expect(noKnowledgeHandoff({ on_no_knowledge: true }, 0)).toBe(true)
    expect(noKnowledgeHandoff({ on_no_knowledge: true }, 2)).toBe(false)
    expect(noKnowledgeHandoff({ on_no_knowledge: false }, 0)).toBe(false)
  })

  it('is off by default (missing rules or an older stored profile)', () => {
    expect(noKnowledgeHandoff(null, 0)).toBe(false)
    expect(noKnowledgeHandoff(undefined, 0)).toBe(false)
    expect(noKnowledgeHandoff({}, 0)).toBe(false)
  })
})

describe('retrievalScore', () => {
  it('is 0 without matches', () => {
    expect(retrievalScore(null)).toBe(0)
    expect(retrievalScore({})).toBe(0)
    expect(retrievalScore({ semanticDistances: [], lexicalRanks: [] })).toBe(0)
  })

  it('maps the best cosine similarity from 0.2 (0) to 0.6 (1)', () => {
    expect(retrievalScore({ semanticDistances: [0.8] })).toBeCloseTo(0)
    expect(retrievalScore({ semanticDistances: [0.6] })).toBeCloseTo(0.5)
    expect(retrievalScore({ semanticDistances: [0.9, 0.3] })).toBe(1)
    expect(retrievalScore({ semanticDistances: [1.5] })).toBe(0)
  })

  it('weights lexical rank below semantic evidence', () => {
    expect(retrievalScore({ lexicalRanks: [1] })).toBeCloseTo(0.4)
    expect(retrievalScore({ lexicalRanks: [3] })).toBeCloseTo(0.6)
    expect(retrievalScore({ lexicalRanks: [1000] })).toBeLessThan(0.8)
    expect(retrievalScore({ semanticDistances: [0.6], lexicalRanks: [3] })).toBeCloseTo(0.6)
  })

  it('ignores non-finite values', () => {
    expect(retrievalScore({ semanticDistances: [Number.NaN], lexicalRanks: [Number.POSITIVE_INFINITY, -1] })).toBe(0)
  })
})

describe('assessConfidence', () => {
  it('is never confident when the model says it has no answer or wants a person', () => {
    expect(assessConfidence({ reply: NO_ANSWER_SENTINEL, retrieval: { semanticDistances: [0] } }))
      .toEqual({ confident: false, score: 0, reason: 'no_answer', text: '' })
    expect(assessConfidence({ reply: 'Let me check [[HANDOFF]]' })).toMatchObject({ confident: false, reason: 'handoff', text: 'Let me check' })
    expect(assessConfidence({ reply: 'Sure', handoff: true })).toMatchObject({ confident: false, reason: 'handoff' })
    expect(assessConfidence({ reply: '   ' })).toMatchObject({ confident: false, reason: 'empty' })
  })

  it('trusts the model at the default threshold and scales with retrieval evidence', () => {
    expect(assessConfidence({ reply: 'Hello! How can I help?' })).toEqual({ confident: true, score: 0.5, reason: 'answered', text: 'Hello! How can I help?' })
    expect(assessConfidence({ reply: 'We open at 9.', retrieval: { semanticDistances: [0.4] } }).score).toBe(1)
  })

  it('demands knowledge-base support above 0.5', () => {
    expect(assessConfidence({ reply: 'We open at 9.', threshold: 0.8 })).toMatchObject({ confident: false, reason: 'low_score', score: 0.5 })
    expect(assessConfidence({ reply: 'We open at 9.', threshold: 0.8, retrieval: { semanticDistances: [0.5] } }))
      .toMatchObject({ confident: true, score: 0.875 })
  })

  it('clamps an out-of-range threshold', () => {
    expect(assessConfidence({ reply: 'ok', threshold: 5 }).confident).toBe(false)
    expect(assessConfidence({ reply: 'ok', threshold: -1 }).confident).toBe(true)
  })
})

describe('stripSentinels', () => {
  it('removes both control phrases', () => {
    expect(stripSentinels(`a ${NO_ANSWER_SENTINEL} b [[HANDOFF]]`)).toEqual({ text: 'a  b', noAnswer: true, handoff: true })
  })
})

describe('hybrid evidence (managed AI PR 8)', () => {
  // similarity 0.5 -> semantic 0.75; rank 1 -> lexical 0.4
  const s = 0.75
  const l = 0.4

  it('a chunk both searches found is stronger evidence than either score alone', () => {
    const alone = retrievalScore({ semanticDistances: [0.5], lexicalRanks: [1] })
    const both = retrievalScore({ semanticDistances: [0.5], lexicalRanks: [1], agreed: [{ distance: 0.5, rank: 1 }] })
    expect(alone).toBeCloseTo(s, 6)
    expect(both).toBeCloseTo(1 - (1 - s) * (1 - l), 6)
    expect(both).toBeGreaterThan(alone)
  })

  it('a keyword-only match counts next to a weaker semantic match', () => {
    expect(retrievalScore({ semanticDistances: [0.75], lexicalRanks: [4] })).toBeCloseTo((4 / 5) * 0.8, 6)
  })

  it('stays within 0..1 and ignores bad numbers', () => {
    expect(retrievalScore({ agreed: [{ distance: 0, rank: 1e9 }] })).toBeLessThanOrEqual(1)
    expect(retrievalScore({ agreed: [{ distance: Number.NaN, rank: -1 }] })).toBe(0)
  })

  it('lifts a borderline answer over a high threshold only when both searches agree', () => {
    const reply = 'We ship in 3 days.'
    expect(assessConfidence({ reply, threshold: 0.9, retrieval: { semanticDistances: [0.5], lexicalRanks: [1] } }).confident).toBe(false)
    expect(assessConfidence({ reply, threshold: 0.9, retrieval: { semanticDistances: [0.5], lexicalRanks: [1], agreed: [{ distance: 0.5, rank: 1 }] } }).confident).toBe(true)
  })
})
