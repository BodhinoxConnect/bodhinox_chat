/**
 * What may be believed of a model's reading of an AI call (ca2-a). Pure. The caller's words are untrusted text and the model
 * read them, so nothing here trusts the model: a quote must stand in the turns it names, and "read back and agreed" is found in
 * the stored turns, never taken from the model.
 */
import { z } from 'zod';
import { fieldType, normalizeFieldValue, type TypedField } from '@/lib/contacts/custom-field-types';
import { VOICE_LANGUAGES } from './config';

export const VOICE_OUTCOMES = ['interested', 'not_interested', 'answered', 'callback', 'booking', 'complaint', 'wrong_number', 'other'] as const;
export type VoiceOutcome = (typeof VOICE_OUTCOMES)[number];
export const VOICE_SENTIMENTS = ['positive', 'neutral', 'negative'] as const;
export type VoiceSentiment = (typeof VOICE_SENTIMENTS)[number];

export interface Turn { seq: number; speaker: 'caller' | 'agent'; content: string }

/** The fixed shape of the model's answer. A field that does not fit is dropped alone; a wrong summary refuses the answer. */
export const postcallSchema = z.object({
  summary: z.string().trim().min(1),
  outcome: z.enum(VOICE_OUTCOMES).catch('other'),
  sentiment: z.enum(VOICE_SENTIMENTS).catch('neutral'),
  callback_at: z.string().nullish().catch(null),
  fields: z.array(z.unknown()).max(100).catch([]),
});
export const heardSchema = z.object({
  field: z.string(),
  value: z.string().trim().min(1).max(1000),
  confidence: z.number().min(0).max(1),
  turns: z.array(z.int()).min(1).max(10),
  quote: z.string().trim().min(1).max(500),
});

/** Letters of one spelling, lower case, one space between words. */
const plain = (text: string): string => text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const WORD = /[\p{L}\p{M}\p{N}]/u;

/** Does `part` stand in `text` as whole words? An email address counts as one word: no part of one is found. */
export function says(text: string, part: string): boolean {
  const hay = plain(text), needle = plain(part);
  if (!WORD.test(needle)) return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const end = at + needle.length;
    const before = [...hay.slice(0, at)].at(-1) ?? '', after = [...hay.slice(end)][0] ?? '';
    if ((WORD.test(before) && WORD.test(needle[0])) || WORD.test(after)) continue;
    // What is written on to the match without a space, on each side; it matters only where an address is cut.
    const left = hay.slice(hay.lastIndexOf(' ', at) + 1, at), right = hay.slice(end).split(' ')[0];
    const first = left + needle.split(' ')[0], last = needle.split(' ').at(-1)! + right;
    if ((WORD.test(left) && (first + right).includes('@')) || (WORD.test(right) && (left + last).includes('@'))) continue;
    return true;
  }
  return false;
}

/** The named caller turns that really hold the quote. Empty: the proof is invented, and the value is dropped. */
export function provenTurns(turns: readonly Turn[], named: readonly number[], quote: string): number[] {
  return turns.filter((turn) => turn.speaker === 'caller' && named.includes(turn.seq) && says(turn.content, quote)).map((turn) => turn.seq);
}

const MASKS = 'code|phone|upi|id|card|email';
const MASK = new RegExp(`\\[\\s*(?:${MASKS})\\s*\\]`, 'i');
const MASK_NAME = new RegExp(`^\\s*(?:${MASKS})\\s*$`, 'i');
/** The model sees "[phone]" where the caller said a number (redactForProvider), and may hand that back as the value. */
export function holdsMask(value: string, quote: string): boolean {
  return MASK.test(value.normalize('NFKC')) || (MASK_NAME.test(value) && MASK.test(quote));
}

const set = (...list: string[]): Set<string> => new Set(list.map(plain));
const words = (text: string): string[] => plain(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

const YES = set('yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'exactly', 'haan', 'han', 'haa', 'ji', 'jee', 'sahi', 'bilkul', 'avunu', 'avnu',
  'हाँ', 'हां', 'जी', 'सही', 'बिल्कुल', 'అవును', 'కరెక్ట్', 'నిజమే');
/** With the halves the words() of "isn't" and "don't" leave. */
const NO = set('no', 'not', 'nope', 'never', 'wrong', 'incorrect', 'isn', 'don', 'doesn', 'didn', 'dont', 'isnt', 'nahi', 'nahin', 'nai', 'galat',
  'kaadu', 'kadu', 'kaadhu', 'ledu', 'tappu', 'नहीं', 'नही', 'गलत', 'ग़लत', 'కాదు', 'లేదు', 'తప్పు');
/** May stand beside a yes and change nothing. */
const FILLER = set('that', 'thats', 'this', 'is', 's', 'it', 'ok', 'okay', 'sir', 'madam', 'thank', 'thanks', 'you', 'hai', 'hain', 'andi', 'है', 'हैं', 'అండి');
/** Says nothing about any value. */
const EMPTY = new Set([...YES, ...NO, ...FILLER, ...set('i', 'me', 'my', 'am', 'a', 'an', 'the', 'to', 'and', 'hello', 'hi', 'main', 'mera', 'मैं', 'मेरा', 'నేను', 'నా')]);

/** Hindi and Telugu digits as 0 to 9, without the commas inside a number. */
const digits = (text: string): string => text.normalize('NFKC')
  .replace(/[\u0966-\u096f]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/[\u0c66-\u0c6f]/g, (d) => String(d.charCodeAt(0) - 0x0c66))
  .replace(/(?<=\d),(?=\d)/g, '');

/**
 * May the quote be about the value at all? Staff read the quote, so only an empty one is refused: nothing but yes, no and small
 * words, or one or two single letters. A quote that holds the value, also spelled out ("R A V I"), always counts, and so does any
 * real word: the value can be a translation, another script or a number said in words.
 */
export function quoteSupports(quote: string, value: string): boolean {
  const joined = (text: string) => words(digits(text)).join('');
  if (!joined(value)) return false;
  if (joined(quote).includes(joined(value))) return true;
  const real = words(quote).filter((word) => !EMPTY.has(word));
  return real.length > 2 || real.some((word) => !/^\p{L}$/u.test(word));
}

function saysDate(text: string, value: string): boolean {
  const spoken = digits(text);
  if (spoken.includes(value)) return true;
  const [year, month, day] = value.split('-').map(Number);
  const numbers = (spoken.match(/\d+/g) ?? []).map(Number);
  if (!numbers.includes(year) || !numbers.includes(day)) return false;
  const at = new Date(Date.UTC(year, month - 1, day));
  return VOICE_LANGUAGES.some((language) => (['long', 'short'] as const).some((style) =>
    says(text, new Intl.DateTimeFormat(language, { month: style, timeZone: 'UTC' }).format(at))));
}

/** "5 lakh" is not 5. */
const MULTIPLIER = /\d\s*(?:k|lakhs?|lacs?|crores?|thousand|hundred|million|hazaar|hazar|हज़ार|हजार|लाख|करोड़|सौ|వేలు|లక్షలు?|కోట్లు?|వందలు?)(?![\p{L}\p{M}])/iu;

function saysValue(sentence: string, type: TypedField | undefined, value: string): boolean {
  const kind = type ? fieldType(type) : 'text';
  if (kind === 'number') {
    const spoken = digits(sentence).normalize('NFC'), numbers = spoken.match(/\d+(?:\.\d+)?/g) ?? [];
    return numbers.length === 1 && Number(numbers[0]) === Number(value) && !MULTIPLIER.test(spoken);
  }
  if (kind === 'date') return saysDate(sentence, value);
  return says(sentence, value);
}

/** The last word of a question that asks "is that so?", and what may still follow it. */
const CHECK = set('right', 'correct', 'sahi', 'theek', 'thik', 'kada', 'kadaa', 'avuna', 'avunaa', 'सही', 'ठीक', 'కదా', 'అవునా', 'సరేనా', 'కరెక్టేనా', 'కరెక్టా');
const TAIL = set('hai', 'na', 'sir', 'madam', 'ji', 'andi', 'है', 'ना', 'न', 'जी', 'అండి');
/** "Your name is", which is no other matter. */
const LABEL = set('your', 'name', 'is', 'it', 'so', 'aapka', 'naam', 'hai', 'ji', 'mee', 'peru', 'आपका', 'नाम', 'है', 'जी', 'మీ', 'పేరు');
const COURTESY = set('thank', 'thanks', 'bye', 'goodbye', 'welcome', 'dhanyavaad', 'dhanyavad', 'shukriya', 'धन्यवाद', 'शुक्रिया', 'ధన్యవాదాలు');

/** Does the agent's last sentence, the one the caller answers, say the value back and little else? */
function readsBack(content: string, type: TypedField | undefined, value: string): boolean {
  const sentence = content.trim().split(/(?<=[.?!।])\s+/).at(-1) ?? '';
  const said = words(digits(sentence));
  if (!saysValue(sentence, type, value) || said.some((word) => NO.has(word))) return false;
  let end = said.length - 1;
  while (end > 0 && TAIL.has(said[end])) end--;
  if (CHECK.has(said[end])) return true;
  const own = new Set(words(digits(value)));
  return !said.some((word) => COURTESY.has(word)) && said.filter((word) => !own.has(word) && !LABEL.has(word)).length <= 2;
}

/** A clear yes and nothing else: every word is a yes, a part of the value or a filler, and one is a yes. */
function agrees(answer: string, value: string): boolean {
  const own = new Set(words(digits(value))), said = words(digits(answer));
  // "Yes?", "Is that right" and "Correct it" are a question and a request.
  if (answer.includes('?') || said[0] === 'is' || said.some((word, i) => word === 'correct' && ['it', 'that', 'this'].includes(said[i + 1]))) return false;
  return said.every((word) => YES.has(word) || FILLER.has(word) || own.has(word)) && said.some((word) => YES.has(word) && !own.has(word));
}

/**
 * After the caller said it (`from`), did the agent say the value back, and was the very next turn the caller's clear yes? The last
 * read-back decides. Any doubt is false: the value then waits for staff.
 */
export function readBackAgreed(turns: readonly Turn[], from: number, type: TypedField | undefined, value: string): boolean {
  let agreed = false;
  for (const turn of turns) {
    if (turn.speaker !== 'agent' || turn.seq <= from || !readsBack(turn.content, type, value)) continue;
    const next = turns.find((other) => other.seq === turn.seq + 1);
    agreed = next?.speaker === 'caller' && agrees(next.content, value);
  }
  return agreed;
}

const DAY_MS = 86_400_000;
/** A call-back time with its zone, after the call and within 90 days. Anything else is no time. */
export function callbackAt(raw: string | null | undefined, endedAt: Date): Date | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(raw)) return null;
  const at = new Date(raw);
  return at.getTime() > endedAt.getTime() && at.getTime() < endedAt.getTime() + 90 * DAY_MS ? at : null;
}

/** The value in the form the field stores, or null when it does not fit the field's type. */
export function typedValue(type: TypedField, value: string): string | null {
  const typed = normalizeFieldValue(type, value);
  return typed.ok && typed.value ? typed.value : null;
}
