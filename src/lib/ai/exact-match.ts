// Exact answers (ie-h): does a customer's message ask one of the workspace's saved questions? Pure and deterministic:
// no model call, no embeddings, no cost. Strict on purpose: a wrong match sends a fixed answer to the wrong question,
// a missed one only means the AI answers as usual.

/** At or above this a message counts as the saved question. */
export const EXACT_ANSWER_MIN_SCORE = 0.9
/** At or above this (and not a match) the pair is given to the AI as context. */
export const EXACT_ANSWER_CONTEXT_MIN = 0.5
/** A longer message never matches. */
export const EXACT_ANSWER_MAX_TEXT = 400
/** Other wordings per pair. */
export const EXACT_ANSWER_MAX_ALTS = 5
/** Near pairs given to the AI as context. */
export const EXACT_ANSWER_CONTEXT_PAIRS = 2

export interface ExactPair {
  sourceId: string
  documentId: string
  question: string
  alternates: string[]
  answer: string
}

export interface ScoredPair { pair: ExactPair; score: number }

/** Greetings and politeness: ignored, unless the wording is nothing else. */
const COURTESY = new Set([
  'hi', 'hello', 'hey', 'hii', 'please', 'pls', 'plz', 'kindly', 'thanks', 'thank', 'thankyou', 'sir', 'madam', 'maam', 'ji',
  'namaste', 'namaskar', 'dear', 'team', 'नमस्ते', 'कृपया', 'धन्यवाद',
].map((w) => w.normalize('NFKC')))

/** Words that turn a question around: two wordings that differ in one never match. Apostrophes are already gone. */
const NEGATIONS = new Set([
  'not', 'no', 'never', 'without', 'cannot', 'dont', 'cant', 'wont', 'isnt', 'arent', 'doesnt', 'didnt', 'wasnt', 'werent',
  'hasnt', 'havent', 'hadnt', 'couldnt', 'shouldnt', 'wouldnt', 'nahi', 'nahin', 'nai', 'mat', 'na', 'नहीं', 'मत', 'ना',
].map((w) => w.normalize('NFKC')))

/** The distinct words of a wording: case, punctuation, apostrophes and courtesy words do not count. */
export function wordingTokens(text: string): string[] {
  const words = text.normalize('NFKC').toLowerCase()
    // Apostrophes, and the invisible joiners some Indian-language keyboards add inside a word.
    .replace(/['’‘`\u200c\u200d]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .split(' ').filter(Boolean)
  const all = [...new Set(words)]
  const kept = all.filter((w) => !COURTESY.has(w))
  return kept.length ? kept : all
}

/** 0..1: shared words over all words; 0 when the two differ in a number or a negation. */
export function wordingScore(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  const [left, right] = [new Set(a), new Set(b)]
  const different = [...a.filter((w) => !right.has(w)), ...b.filter((w) => !left.has(w))]
  if (different.some((w) => /\p{N}/u.test(w) || NEGATIONS.has(w))) return 0
  const shared = a.filter((w) => right.has(w)).length
  return shared / (shared + different.length)
}

/** The same for two wordings that match word for word (used to drop duplicates); empty when there are no words. */
export const wordingKey = (text: string): string => wordingTokens(text).sort().join(' ')

/**
 * The pair whose question (or another wording) the text asks, and the nearest other pairs for the AI's context.
 * No match when two pairs with different answers score the same: the AI answers, with both as context.
 */
export function matchExactAnswers(text: string, pairs: readonly ExactPair[]): { match: ScoredPair | null; near: ScoredPair[] } {
  const words = text.length > EXACT_ANSWER_MAX_TEXT ? [] : wordingTokens(text)
  if (!words.length) return { match: null, near: [] }
  const scored = pairs
    .map((pair) => ({ pair, score: Math.max(...[pair.question, ...pair.alternates].map((w) => wordingScore(words, wordingTokens(w)))) }))
    .filter((s) => s.score >= EXACT_ANSWER_CONTEXT_MIN)
    .sort((x, y) => y.score - x.score)
  const best = scored[0]
  const ambiguous = scored.some((s) => s.score === best.score && s.pair.answer !== best.pair.answer)
  const match = best && best.score >= EXACT_ANSWER_MIN_SCORE && !ambiguous ? best : null
  return { match, near: scored.filter((s) => s !== match).slice(0, EXACT_ANSWER_CONTEXT_PAIRS) }
}
