import { describe, expect, it } from 'vitest'
import { matchExactAnswers, wordingKey, wordingScore, wordingTokens, type ExactPair } from './exact-match'

const pair = (question: string, over: Partial<ExactPair> = {}): ExactPair =>
  ({ sourceId: `s-${question}`, documentId: `d-${question}`, question, alternates: [], answer: `Answer to ${question}`, ...over })
const score = (a: string, b: string) => wordingScore(wordingTokens(a), wordingTokens(b))
const matched = (text: string, pairs: ExactPair[]) => matchExactAnswers(text, pairs).match?.pair.question ?? null

describe('what counts as the same question', () => {
  it.each([
    ['WHAT are   your timings???', 'What are your timings'],
    ["What's the shop’s address", 'whats the shops address'],
    ['Hi, what are your timings please?', 'What are your timings'],
    ['your timings are what', 'What are your timings'],
    ['क्या रविवार को डिलीवरी होती है?', 'क्या रविवार को डिलीवरी होती है'],
    ['Ｄｅｌｉｖｅｒｙ charges', 'delivery charges'],
  ])('%s', (text, question) => {
    expect(matched(text, [pair(question)])).toBe(question)
  })

  it('keeps the combining marks of Devanagari words', () => {
    expect(wordingTokens('डिलीवरी होती है।')).toEqual(['डिलीवरी', 'होती', 'है'])
  })

  it('matches another wording', () => {
    const p = pair('What are your timings', { alternates: ['When do you open'] })
    expect(matchExactAnswers('when do you OPEN?', [p]).match).toEqual({ pair: p, score: 1 })
  })

  it('a bare greeting matches only a pair that is that greeting', () => {
    const pairs = [pair('What are your timings'), pair('hi')]
    expect(matched('hi', pairs)).toBe('hi')
    expect(matched('hi', pairs.slice(0, 1))).toBeNull()
    expect(matched('hi what are your timings', pairs)).toBe('What are your timings')
  })

  it('gives wordings that say the same one key', () => {
    expect(wordingKey('Hi, open Sunday?')).toBe(wordingKey('sunday OPEN'))
    expect(wordingKey('?!')).toBe('')
  })
})

describe('what does not', () => {
  it('a different town is only near', () => {
    const p = pair('do you deliver to Mumbai')
    const result = matchExactAnswers('do you deliver to Pune', [p])
    expect(result.match).toBeNull()
    expect(result.near.map((n) => n.pair)).toEqual([p])
  })

  const long = 'do you deliver fresh cakes to homes in south Pune on Sunday morning before nine'
  it.each([
    [`${long} not`, long],
    [`${long} doesn't`, long],
    [`${long} नहीं`, long],
    [`${long} 5 kg`, `${long} 10 kg`],
    [`${long} ५ kg`, `${long} kg`],
  ])('a negation or another number scores 0: %s', (a, b) => {
    expect(score(a, b)).toBe(0)
  })
  it('one more plain word in a long question still matches', () => {
    expect(score(`${long} today`, long)).toBeGreaterThan(0.9)
  })

  it('two different answers that fit equally: no match, both near', () => {
    const pairs = [pair('open sunday', { answer: 'Yes' }), pair('sunday open?', { answer: 'No' })]
    const result = matchExactAnswers('Open Sunday', pairs)
    expect(result.match).toBeNull()
    expect(result.near.map((n) => n.pair)).toEqual(pairs)
    expect(matched('Open Sunday', pairs.map((p) => ({ ...p, answer: 'Yes' })))).toBe('open sunday')
  })

  it('a long or empty message, or no pairs', () => {
    const none = { match: null, near: [] }
    const p = pair('word')
    expect(matchExactAnswers('word '.repeat(80), [p]).match?.pair).toBe(p)
    expect(matchExactAnswers('word '.repeat(81), [p])).toEqual(none)
    expect(matchExactAnswers(' 👍 ', [p])).toEqual(none)
    expect(matchExactAnswers('word', [])).toEqual(none)
  })

  it('keeps the two nearest pairs, best first', () => {
    const pairs = [pair('a b c x y'), pair('a b c d y'), pair('a b c x'), pair('q r s')]
    expect(matchExactAnswers('a b c d', pairs).near.map((n) => n.pair.question)).toEqual(['a b c d y', 'a b c x'])
  })
})
