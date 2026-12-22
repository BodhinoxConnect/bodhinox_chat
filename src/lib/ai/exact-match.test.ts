import { describe, expect, it } from 'vitest'
import { STORY_REPLY_PREFIX } from './context'
import { matchExactAnswers, wordingKey, wordingTokens, type ExactPair } from './exact-match'

const pair = (question: string, over: Partial<ExactPair> = {}): ExactPair =>
  ({ sourceId: `s-${question}`, documentId: `d-${question}`, question, alternates: [], answer: `Answer to ${question}`, ...over })
const matched = (text: string, pairs: ExactPair[]) => matchExactAnswers(text, pairs).match?.pair.question ?? null

describe('what counts as the same question', () => {
  it.each([
    ['WHAT are   your timings???', 'What are your timings'],
    ["What's the shop’s address", 'whats the shops address'],
    ['Hi, what are your timings please?', 'What are your timings'],
    ['क्या रविवार को डिलीवरी होती है?', 'क्या रविवार को डिलीवरी होती है'],
    ['Ｄｅｌｉｖｅｒｙ charges', 'delivery charges'],
    ['Hello sir, please tell the timings. Thank you 🙏', 'tell timings'],
    ['Hi team, what are your timings?', 'What are your timings'],
    ['what are your timings\nhello??', 'What are your timings'],
    ['price for 5kg?', 'Price for 5 kg'],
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
    expect(wordingKey('Hi, open Sunday?')).toBe(wordingKey('open SUNDAY'))
    expect(wordingKey('Open Sunday')).not.toBe(wordingKey('Sunday open'))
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

  it.each([
    // Another order.
    ['Is there a bus from Pune to Mumbai?', 'Is there a bus from Mumbai to Pune?'],
    ['your timings are what', 'What are your timings'],
    // Another number, or the same digits in another number.
    ['price for 5.1 kg', 'price for 1.5 kg'],
    ['price for 5 kg', 'price for 10 kg'],
    ["do you have frames for 5'10", 'do you have frames for 510'],
    // A "not", in any spelling or language.
    ['kya aap sunday ko pune mein ghar par cake delivery karte hai nhi', 'kya aap sunday ko pune mein ghar par cake delivery karte hai'],
    ['क्या आप रविवार को पुणे में घर पर केक डिलीवरी करते नही हैं', 'क्या आप रविवार को पुणे में घर पर केक डिलीवरी करते हैं'],
    ['Vocês não fazem entrega de bolos em casa no domingo de manhã', 'Vocês fazem entrega de bolos em casa no domingo de manhã'],
    ["you don't deliver on sunday", 'you deliver on sunday'],
    ['일요일에 배송 안 되나요', '일요일에 배송 되나요'],
    // One more word that carries meaning.
    ['Do you have a team discount?', 'Do you have a discount?'],
    ['Hi team discount available?', 'discount available'],
    ['do you have shirts for madam', 'do you have shirts for sir'],
    ['what is the price of plan a', 'what is the price of plan'],
    ['do you deliver cakes in Pune on Sunday morning before nine today', 'do you deliver cakes in Pune on Sunday morning before nine'],
    // A sign or an emoji that is the subject.
    ['do you teach C++', 'do you teach C'],
    ['do you sell 🍕', 'do you sell 🍔'],
  ])('%s', (text, question) => {
    const p = pair(question)
    const result = matchExactAnswers(text, [p])
    expect(result.match).toBeNull()
    expect(result.near.map((n) => n.pair)).toEqual([p])
  })

  it('a reply to an Instagram story: the AI answers, which knows it is about a story', () => {
    expect(matched(`${STORY_REPLY_PREFIX}what is the price`, [pair('what is the price')])).toBeNull()
  })

  it('two different answers that fit equally: no match, both near', () => {
    const pairs = [pair('open sunday', { answer: 'Yes' }), pair('hi, open Sunday?', { answer: 'No' })]
    const result = matchExactAnswers('Open Sunday', pairs)
    expect(result.match).toBeNull()
    expect(result.near.map((n) => n.pair)).toEqual(pairs)
    expect(matched('Open Sunday', pairs.map((p) => ({ ...p, answer: 'Yes' })))).toBe('open sunday')
  })

  it('a long or empty message, or no pairs', () => {
    const none = { match: null, near: [] }
    const p = pair('word '.repeat(80))
    expect(matchExactAnswers('word '.repeat(80), [p]).match?.pair).toBe(p)
    expect(matchExactAnswers('word '.repeat(81), [p])).toEqual(none)
    expect(matchExactAnswers(' 👍 ', [p])).toEqual(none)
    expect(matchExactAnswers('word', [])).toEqual(none)
    expect(matchExactAnswers('word', [p]).match).toBeNull()
  })

  it('keeps the two nearest pairs, best first', () => {
    const pairs = [pair('a b c x y'), pair('a b c d y'), pair('a b c x'), pair('q r s')]
    expect(matchExactAnswers('a b c d', pairs).near.map((n) => n.pair.question)).toEqual(['a b c d y', 'a b c x'])
  })
})
