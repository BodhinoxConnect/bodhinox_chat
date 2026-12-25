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

/** Does `part` stand in `text` as whole words? */
export function says(text: string, part: string): boolean {
  const hay = plain(text), needle = plain(part);
  if (!WORD.test(needle)) return false;
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    const before = [...hay.slice(0, at)].at(-1) ?? '', after = [...hay.slice(at + needle.length)][0] ?? '';
    if (!(WORD.test(before) && WORD.test(needle[0])) && !WORD.test(after)) return true;
  }
  return false;
}

/** The named caller turns that really hold the quote. Empty: the proof is invented, and the value is dropped. */
export function provenTurns(turns: readonly Turn[], named: readonly number[], quote: string): number[] {
  return turns.filter((turn) => turn.speaker === 'caller' && named.includes(turn.seq) && says(turn.content, quote)).map((turn) => turn.seq);
}

/** Names (also of a company), addresses, numbers and dates are easily misheard: they are written only after a read-back. */
export function needsReadBack(field: string, type: TypedField | undefined, value: string): boolean {
  return ['name', 'company', 'email'].includes(field) || ['number', 'date'].includes(type ? fieldType(type) : 'text') || /\p{N}/u.test(value);
}

const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'exactly', 'haan', 'han', 'haa', 'ji', 'jee', 'sahi', 'bilkul', 'avunu', 'avnu',
  'हाँ', 'हां', 'जी', 'सही', 'बिल्कुल', 'అవును', 'కరెక్ట్', 'నిజమే'].map(plain));
const NO = new Set(['no', 'not', 'nope', 'wrong', 'incorrect', 'nahi', 'nahin', 'nai', 'galat', 'kaadu', 'kadu', 'kaadhu', 'ledu', 'tappu',
  'नहीं', 'नही', 'गलत', 'ग़लत', 'కాదు', 'లేదు', 'తప్పు'].map(plain));
const words = (text: string): string[] => plain(text).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/** Hindi and Telugu digits as 0 to 9, without the commas inside a number. */
const digits = (text: string): string => text.normalize('NFKC')
  .replace(/[\u0966-\u096f]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/[\u0c66-\u0c6f]/g, (d) => String(d.charCodeAt(0) - 0x0c66))
  .replace(/(?<=\d),(?=\d)/g, '');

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

function saysValue(text: string, type: TypedField | undefined, value: string): boolean {
  const kind = type ? fieldType(type) : 'text';
  if (kind === 'number') return (digits(text).match(/\d+(\.\d+)?/g) ?? []).some((n) => Number(n) === Math.abs(Number(value)));
  if (kind === 'date') return saysDate(text, value);
  return says(text, value);
}

/**
 * After the caller said it (`from`), did the agent say the value back, and was the caller's next turn a clear yes? A "no" after a
 * later read-back takes an earlier yes away. Any doubt is false: the value then waits for staff.
 */
export function readBackAgreed(turns: readonly Turn[], from: number, type: TypedField | undefined, value: string): boolean {
  let agreed = false;
  for (const turn of turns) {
    if (turn.speaker !== 'agent' || turn.seq <= from || !saysValue(turn.content, type, value)) continue;
    const answer = words(turns.find((next) => next.speaker === 'caller' && next.seq > turn.seq)?.content ?? '');
    if (answer.some((word) => NO.has(word))) agreed = false;
    else if (answer.some((word) => YES.has(word))) agreed = true;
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
