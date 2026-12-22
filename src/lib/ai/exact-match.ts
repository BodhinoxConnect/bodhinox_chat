// Exact answers (ie-h): does a customer's message ask one of the workspace's saved questions? Pure and deterministic:
// no model call, no embeddings, no cost. Strict on purpose: a wrong match sends a fixed answer to the wrong question,
// a missed one only means the AI answers as usual. So a match needs the same words in the same order; only capitals,
// punctuation, greetings and politeness are ignored. That holds in every language without a list of "not" words.

/** At or above this (and not a match) the pair is given to the AI as context. */
export const EXACT_ANSWER_CONTEXT_MIN = 0.5
/** The most two wordings can score without being the same question. */
const NEAR_MAX = 0.99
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

const words = (...list: string[]) => new Set(list.map((w) => w.normalize('NFKC')))
/** Ignored wherever they stand. Only words that never change what is asked ("plan A" is why "a" is not here). */
const IGNORED = words('please', 'pls', 'plz', 'kindly', 'कृपया', 'the')
/** Ignored at the start of a line. */
const GREETINGS = words('hi', 'hii', 'hello', 'hey', 'dear', 'namaste', 'namaskar', 'नमस्ते', 'नमस्कार', 'hola', 'olá', '안녕하세요')
/** Ignored straight after a greeting ("hi sir"); anywhere else they may be the subject ("shirts for madam"). */
const ADDRESSED = words('sir', 'madam', 'maam', 'ji')
/** Ignored at the end of a line. Not "hi": in Hindi written with Latin letters it means "only". */
const CLOSINGS = words('hello', 'hey', 'thanks', 'thankyou', 'धन्यवाद', 'gracias', 'obrigado', 'obrigada', '감사합니다')
/** "Hi team, ..." is a greeting; "hi team discount?" asks about a team discount. */
const GREETED_TEAM = /^(\s*(?:hi|hii|hello|hey|dear)\s+)team(?=\s*(?:[,.!:;]|$))/u
/** Emoji that decorate a message; any other one may be what is asked about. */
const DECORATIVE = /[🙏👍👋😊🙂😀😃😄❤♥]/gu
/** A number with its separators (1.5, 10:30, 1/2), a word, or a sign that changes the meaning (C++, $, %). */
const TOKEN = /\p{N}+(?:[.,:/⁄-]\p{N}+)*|[\p{L}\p{M}]+|[+#%&@\p{Sc}]|\p{Extended_Pictographic}/gu

function lineTokens(line: string): { all: string[]; kept: string[] } {
  const all = line.replace(GREETED_TEAM, '$1').match(TOKEN) ?? []
  let [start, end] = [0, all.length]
  while (start < end && GREETINGS.has(all[start])) start += 1
  if (start > 0) while (start < end && ADDRESSED.has(all[start])) start += 1
  for (;;) {
    if (end > start && CLOSINGS.has(all[end - 1])) end -= 1
    else if (end - start > 1 && all[end - 2] === 'thank' && all[end - 1] === 'you') end -= 2
    else break
  }
  return { all, kept: all.slice(start, end).filter((w) => !IGNORED.has(w)) }
}

/** The words of a wording, in order, without greetings and politeness (unless it is nothing else). */
export function wordingTokens(text: string): string[] {
  const lines = text.normalize('NFKC').toLowerCase()
    // Invisible joiners some Indian-language keyboards add inside a word, and the emoji style mark.
    .replace(/[\u200c\u200d\ufe0f]/g, '')
    // Apostrophes in words ("what's"), not in measures (5'10).
    .replace(/(?<=[\p{L}\p{M}])['’‘`]/gu, '')
    .replace(DECORATIVE, ' ')
    .split(/\r?\n/).map(lineTokens)
  const kept = lines.flatMap((l) => l.kept)
  return kept.length ? kept : lines.flatMap((l) => l.all)
}

/** 1 for the same words in the same order; otherwise the shared words over all words, always below 1. */
export function wordingScore(a: readonly string[], b: readonly string[]): number {
  if (!a.length || !b.length) return 0
  if (a.length === b.length && a.every((w, i) => w === b[i])) return 1
  const [left, right] = [new Set(a), new Set(b)]
  const shared = [...left].filter((w) => right.has(w)).length
  return Math.min(NEAR_MAX, shared / (left.size + right.size - shared))
}

/** The same for two wordings that match each other (used to drop duplicates); empty when there are no words. */
export const wordingKey = (text: string): string => wordingTokens(text).join(' ')

/**
 * The pair whose question (or another wording) the text asks, and the nearest other pairs for the AI's context.
 * No match when two pairs with different answers fit: the AI answers, with both as context.
 */
export function matchExactAnswers(text: string, pairs: readonly ExactPair[]): { match: ScoredPair | null; near: ScoredPair[] } {
  const asked = text.length > EXACT_ANSWER_MAX_TEXT ? [] : wordingTokens(text)
  if (!asked.length) return { match: null, near: [] }
  const scored = pairs
    .map((pair) => ({ pair, score: Math.max(...[pair.question, ...pair.alternates].map((w) => wordingScore(asked, wordingTokens(w)))) }))
    .filter((s) => s.score >= EXACT_ANSWER_CONTEXT_MIN)
    .sort((x, y) => y.score - x.score)
  const best = scored[0]
  const ambiguous = scored.some((s) => s.score === 1 && s.pair.answer !== best.pair.answer)
  const match = best?.score === 1 && !ambiguous ? best : null
  return { match, near: scored.filter((s) => s !== match).slice(0, EXACT_ANSWER_CONTEXT_PAIRS) }
}
