/**
 * The names a workspace wants the AI to hear and say correctly (ca2-d, voice_settings.words): one short list, read and saved
 * whole. Server only.
 *
 * The list goes to the voice provider, so it is for names of the business and never of customers: an entry that the masking for
 * AI providers would change is refused. A listed word is spoken as its `say`, so a word of the honest opening and the emergency number
 * 112 are refused too; the opening itself is never changed by the voice service. The words are in no log and no audit row.
 */
import { redactForProvider } from '@/lib/ai/safety/redact';
import { requireFeature } from '@/lib/billing/entitlements';
import { withTenant } from '@/lib/db/tenant';
import { oneLine } from './capture-fields';
import { VOICE_LANGUAGES, VOICE_SAY_MAX, VOICE_WORD_MAX, VOICE_WORDS_MAX, type VoiceLanguage } from './config';
import type { SettingsMember } from './settings';
import { requireVersion, settingsVersion } from './settings-version';

/** `say`: how the voice says it, per language. Empty: the word only helps the hearing. */
export interface VoiceWord { word: string; say: Partial<Record<VoiceLanguage, string>> }
/** `version` is of the stored list. A save sends it back. */
export interface VoiceWordsPage { words: VoiceWord[]; version: string }
export type VoiceWordCode = 'word_invalid' | 'say_invalid' | 'word_double' | 'word_private' | 'word_protected';
export interface VoiceWordProblem { code: VoiceWordCode; index: number; field: 'word' | VoiceLanguage }

/** Everything Python's isprintable() refuses, which the voice service asks: only the two joiners of Indian scripts may stay. */
const UNPRINTABLE = /[^\P{C}\u200c\u200d]/u;
/** No digit and no sign, so that no amount can be changed. */
const SPOKEN = /^[\p{L}\p{M} \u200c\u200d]+$/u;

/** The value of a digit of any script: the digits of a script follow each other from 0 to 9. */
function digitValue(digit: string): string {
  const code = digit.codePointAt(0)!;
  let value = 0;
  while (/\p{Nd}/u.test(String.fromCodePoint(code - value - 1))) value += 1;
  return String(value % 10);
}
/** For comparing only: without case, joiners and nukta, and with the digits 0 to 9. */
const folded = (text: string) => text.normalize('NFKD').replace(/[\u200c\u200d\u093c]/g, '').replace(/\p{Nd}/gu, digitValue).toLowerCase();

/**
 * What the opening says and what would hide it, and the number of the emergency sentence. Latin words end where they end; Hindi and Telugu ones may go on with an ending.
 * NOT CHECKED YET: a native speaker must read the Hindi and Telugu words.
 */
const PROTECTED = [
  /112/,
  /(?<![\p{L}\p{M}\p{N}])(?:a[\s.-]{0,2}i|artificial|assistants?|humans?|robots?|record(?:ed|ings?))(?![\p{L}\p{M}\p{N}])/u,
  /(?<![\p{L}\p{M}])(?:ए[\s.]{0,2}आई|सहायक|असिस्टेंट|इंसान|इन्सान|मनुष्य|रोबोट|रिकॉर्ड|रिकार्ड)/u,
  /(?<![\p{L}\p{M}])(?:ఏ[\s.]{0,2}ఐ|సహాయక|అసిస్టెంట|మనిషి|మనుషు|రోబో|రికార్డ)/u,
];

const tidy = (text: unknown) => (typeof text === 'string' && !UNPRINTABLE.test(text) ? oneLine(text).normalize('NFC') : '');
const fits = (text: string, max: number) => /\p{L}/u.test(text) && [...text].length <= max;

function checked(entry: unknown): VoiceWord | Omit<VoiceWordProblem, 'index'> {
  const given = Object(entry) as { word?: unknown; say?: unknown };
  const word = tidy(given.word), said = Object(given.say) as Record<string, unknown>;
  if (!fits(word, VOICE_WORD_MAX)) return { code: 'word_invalid', field: 'word' };
  if (redactForProvider(word).redacted) return { code: 'word_private', field: 'word' };
  if (PROTECTED.some((pattern) => pattern.test(folded(word)))) return { code: 'word_protected', field: 'word' };
  const say: VoiceWord['say'] = {};
  for (const language of VOICE_LANGUAGES) {
    const spoken = said[language];
    if (spoken === undefined || (typeof spoken === 'string' && !spoken.trim())) continue;
    const text = tidy(spoken);
    if (!fits(text, VOICE_SAY_MAX) || !SPOKEN.test(text)) return { code: 'say_invalid', field: language };
    say[language] = text;
  }
  return { word, say };
}

/** The entries that may be used, tidied, and what is wrong with each of the others. */
export function checkWords(entries: readonly unknown[]): { words: VoiceWord[]; problems: VoiceWordProblem[] } {
  const words = new Map<string, VoiceWord>(), problems: VoiceWordProblem[] = [];
  entries.forEach((entry, index) => {
    const found = checked(entry);
    if ('code' in found) problems.push({ ...found, index });
    else if (words.has(folded(found.word))) problems.push({ code: 'word_double', index, field: 'word' });
    else words.set(folded(found.word), found);
  });
  return { words: [...words.values()], problems };
}

/** The stored list for a call or the screen. An unreadable value is an empty list, a bad entry is left out alone. */
export const storedWords = (value: unknown): VoiceWord[] => (Array.isArray(value) ? checkWords(value).words.slice(0, VOICE_WORDS_MAX) : []);

export const getVoiceWords = (ctx: SettingsMember): Promise<VoiceWordsPage> => withTenant(ctx, async (tx) => {
  const [row] = await tx.$queryRaw<{ words: unknown }[]>`SELECT words FROM voice_settings WHERE account_id = ${ctx.accountId}::uuid`;
  return { words: storedWords(row?.words), version: settingsVersion(row?.words ?? []) };
});

/**
 * Saves a list that passed checkWords. Needs the plan feature. 409 changed_elsewhere when `version` is not of the list stored now.
 * Null when the workspace has no voice settings yet: a row alone would show it the voice screens (saveVoiceSettings), so none is made here.
 */
export const saveVoiceWords = (ctx: SettingsMember, words: VoiceWord[], version: string): Promise<VoiceWordsPage | null> => withTenant(ctx, async (tx) => {
  const { accountId, userId } = ctx;
  await requireFeature(tx, accountId, 'voice_agent');
  const [current] = await tx.$queryRaw<{ words: unknown }[]>`SELECT words FROM voice_settings WHERE account_id = ${accountId}::uuid FOR UPDATE`;
  if (!current) return null;
  requireVersion(settingsVersion(current.words), version);
  // The version is of what comes back: the database orders the keys of an entry its own way.
  const [saved] = await tx.$queryRaw<{ words: unknown }[]>`UPDATE voice_settings SET words = ${JSON.stringify(words)}::jsonb, updated_by = ${userId}::uuid
    WHERE account_id = ${accountId}::uuid RETURNING words`;
  await tx.$executeRaw`INSERT INTO audit_logs(account_id, user_id, action, metadata)
    VALUES(${accountId}::uuid, ${userId}::uuid, 'voice.words.updated', ${JSON.stringify({ entries: words.length })}::jsonb)`;
  return { words, version: settingsVersion(saved.words) };
});
