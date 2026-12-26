/**
 * What may be believed of a model's reading of an AI call (ca2-a). Pure. The caller's words are untrusted text and the model
 * read them, so nothing here trusts the model: a quote must stand in the turns it names, and "read back and agreed" is found in
 * the stored turns, never taken from the model.
 */
import { z } from 'zod';
import { fieldChoices, fieldType, normalizeFieldValue, type TypedField } from '@/lib/contacts/custom-field-types';
import { VOICE_LANGUAGES } from './config';
import { END, oneSpelling, stems } from './safety/sensitive';
import { sound, soundsNearly } from './sounds';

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
  /** Only an exact false lets a later call remember the summary; missing or odd costs that memory, never the summary. */
  danger: z.unknown().optional(),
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

// NOT CHECKED YET: no native reader has read the Hindi and Telugu words of this file, in their own or in Latin letters. A doubtful word
// ("ठीक है", "సరే", "ఓకే") is no yes. A missing yes costs one approval; a missing no can leave a wrong value agreed.
const YES = set('yes', 'yeah', 'yep', 'yup', 'correct', 'right', 'exactly', 'haan', 'han', 'haa', 'haanji', 'hanji', 'ji', 'jee', 'sahi', 'bilkul',
  'avunu', 'avnu', 'avunandi', 'हाँ', 'हां', 'हाँजी', 'हांजी', 'जी', 'सही', 'बिल्कुल', 'यस', 'येस', 'करेक्ट',
  'అవును', 'అవునండి', 'అవునండీ', 'ఔను', 'ఔనండి', 'ఔనండీ', 'కరెక్ట్', 'కరెక్టే', 'కరెక్టండి', 'నిజమే', 'యస్');
/** With the halves the words() of "isn't" and "don't" leave. */
const NO = set('no', 'not', 'nope', 'never', 'wrong', 'incorrect', 'isn', 'don', 'doesn', 'didn', 'dont', 'isnt', 'nahi', 'nahin', 'nai', 'galat',
  'kaadu', 'kadu', 'kaadhu', 'ledu', 'tappu', 'thappu', 'tappandi', 'thappandi', 'vaddu', 'voddu', 'vaddandi', 'mat',
  'नहीं', 'नही', 'गलत', 'ग़लत', 'नो', 'मत', 'కాదు', 'లేదు', 'తప్పు', 'తప్పండి', 'తప్పండీ', 'వద్దు', 'వద్దండి', 'వద్దండీ', 'ఒద్దు', 'నో');
/** May stand beside a yes and change nothing. */
const FILLER = set('that', 'thats', 'this', 'is', 's', 'it', 'ok', 'okay', 'sir', 'madam', 'thank', 'thanks', 'you', 'hai', 'hain', 'andi', 'है', 'हैं', 'అండి');
/** Says nothing about any value. */
const EMPTY = new Set([...YES, ...NO, ...FILLER, ...set('i', 'me', 'my', 'am', 'a', 'an', 'the', 'to', 'and', 'hello', 'hi', 'main', 'mera', 'मैं', 'मेरा', 'నేను', 'నా')]);

/** Hindi and Telugu digits as 0 to 9. */
export const asciiDigits = (text: string): string => text.normalize('NFKC')
  .replace(/[\u0966-\u096f]/g, (d) => String(d.charCodeAt(0) - 0x0966)).replace(/[\u0c66-\u0c6f]/g, (d) => String(d.charCodeAt(0) - 0x0c66));
/** The same, without the commas inside a number. */
const digits = (text: string): string => asciiDigits(text).replace(/(?<=\d),(?=\d)/g, '');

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

/** The names of the month of an ISO date, in the languages of the calls, also as Hindi often writes them: फरवरी for फ़रवरी, सितम्बर for सितंबर. */
function monthNames(value: string): string[] {
  const at = new Date(value);
  return VOICE_LANGUAGES.flatMap((language) => (['long', 'short'] as const).flatMap((style) => {
    const name = plain(new Intl.DateTimeFormat(language, { month: style, timeZone: 'UTC' }).format(at));
    return [name, name.replaceAll('\u093c', ''), name.replaceAll('\u0902ब', 'म्ब')];
  }));
}

const MONTHS = Array.from({ length: 12 }, (_, i) => monthNames(`2027-${String(i + 1).padStart(2, '0')}-01`));
/** "may" and "mar" count only beside a number: "I may come". */
const otherMonth = (text: string, value: string): boolean => MONTHS.some((names, i) => i + 1 !== Number(value.split('-')[1])
  && names.some((name) => (name === 'may' || name === 'mar' ? new RegExp(`\\d(?:st|nd|rd|th)? (?:of )?${name}\\b|\\b${name} \\d`).test(plain(text)) : says(text, name))));

function saysDate(text: string, value: string): boolean {
  const spoken = digits(text);
  if (spoken.includes(value)) return true;
  const [year, , day] = value.split('-').map(Number);
  const numbers = (spoken.match(/\d+/g) ?? []).map(Number);
  return numbers.includes(year) && numbers.includes(day) && monthNames(value).some((month) => says(text, month));
}

function saysValue(sentence: string, type: TypedField | undefined, value: string): boolean {
  const kind = type ? fieldType(type) : 'text';
  if (kind === 'number') {
    if (/\d\s*%/.test(digits(sentence))) return false;
    const numbers = digits(sentence).match(/-?\d+(?:\.\d+)?/g) ?? [];
    return numbers.length === 1 && Number(numbers[0]) === Number(value);
  }
  if (kind === 'date') return saysDate(sentence, value);
  return says(sentence, value);
}

/** The words a sentence may use to say the value. */
function valueWords(type: TypedField | undefined, value: string): Set<string> {
  const own = words(digits(value));
  if (type && fieldType(type) === 'date') {
    const day = Number(value.slice(8));
    own.push(...['', 'st', 'nd', 'rd', 'th'].map((end) => `${day}${end}`), ...monthNames(value).flatMap(words));
  }
  return new Set(own);
}

// NOT CHECKED YET: the lists from here to QUESTION. The only words a read-back may hold beside the value. Left out on purpose, as they are also said about another matter: ji, garu and
// sir (the agent addresses the caller), this ("This is Ravi" is the agent's own name) and theek hai (okay?). A missing word costs one approval; a wrong one writes a wrong value.
const CHECK = set('right', 'correct', 'sahi', 'kada', 'avuna', 'correctena', 'सही', 'కదా', 'అవునా', 'కరెక్టేనా', 'కరెక్టా');
const NEUTRAL = set('is', 'that', 'it', 'are', 'hai', 'hain', 'yeh', 'ye', 'na', 'andi', 'है', 'हैं', 'यह', 'ये', 'ना', 'न', 'అండి');
const YOU = set('you', 'your', 'aap', 'aapka', 'aapki', 'mee', 'meeru', 'आप', 'आपका', 'आपकी', 'మీ', 'మీరు');
const PLACE = set('in', 'from', 'mein', 'se', 'में', 'से');
/** What each field is called; the name of another field is no read-back of this one. */
const LABELS: Record<string, Set<string>> = {
  name: set('name', 'naam', 'peru', 'नाम', 'పేరు'),
  city: new Set([...PLACE, ...set('city', 'town', 'live', 'shehar', 'rehte', 'rahte', 'rehti', 'rahti', 'ooru', 'शहर', 'रहते', 'रहती', 'ఊరు', 'నగరం')]),
  company: set('company', 'from', 'कंपनी', 'కంపెనీ'),
  email: set('email', 'mail', 'id', 'ईमेल', 'ఈమెయిల్'),
  /** Date fields only: "15 तारीख" says nothing about a number of guests. */
  date: set('date', 'of', 'तारीख', 'తేదీ'),
};
/** Allowed only when the workspace's own field has the word in its name: "Your budget is 45" says nothing about an age. */
const NAMED = [set('budget', 'बजट', 'బడ్జెట్'), set('birth'), set('rupees', 'rupaye', 'रुपये', 'रुपए', 'రూపాయలు')];
const QUESTION = set('what', 'who', 'when', 'where', 'which', 'why', 'how', 'kya', 'kaun', 'kab', 'kahan', 'kyun', 'emi', 'evaru', 'eppudu', 'ekkada',
  'क्या', 'कौन', 'कब', 'कहाँ', 'कहां', 'క్యా', 'ఏమిటి', 'ఏమి', 'ఎవరు', 'ఎప్పుడు', 'ఎక్కడ');
/** A value made of these only cannot be told from the sentence around it. */
const PLAIN_WORDS = new Set([...EMPTY, ...CHECK, ...NEUTRAL, ...YOU, ...QUESTION, ...[...Object.values(LABELS), ...NAMED].flatMap((label) => [...label])]);

/** What a sentence may call this field. */
const labelsOf = (field: string, type: TypedField | undefined, name: string): Set<string> => new Set([...LABELS[type && fieldType(type) === 'date' ? 'date' : field] ?? [],
  ...NAMED.filter((group) => words(name).some((word) => group.has(word))).flatMap((group) => [...group])]);

/** A full stop after a title or an initial ends no sentence: "with Dr. Ravi?". */
const SENTENCE_END = /(?<=[?!।]|(?<!(?<![\p{L}\p{M}])(?:dr|mr|mrs|ms|no|st|prof|smt|shri|sri|\p{L}|डॉ|డా))\.)\s+/iu;

/**
 * Does the agent's last sentence, the one the caller answers, say the value back and nothing else? Every word must be of the value or on
 * the lists above, so a word nobody thought of is no read-back.
 */
function readsBack(content: string, field: string, type: TypedField | undefined, value: string, name: string): boolean {
  const sentences = content.trim().split(SENTENCE_END), sentence = sentences.pop()!.replace(/\b(that|it|name|city)['’]s\b/gi, '$1 is');
  const own = valueWords(type, value), said = words(digits(sentence));
  const label = labelsOf(field, type, name);
  if (!saysValue(sentence, type, value) || [...own].every((word) => PLAIN_WORDS.has(word))) return false;
  if (!said.every((word, i) => own.has(word) || CHECK.has(word) || NEUTRAL.has(word) || YOU.has(word) || label.has(word) || (word === 'so' && i === 0))) return false;
  // "Is that right, Ravi?": the name only addresses the caller.
  const check = said.findIndex((word) => CHECK.has(word) && !own.has(word));
  if ((check >= 0 && said.slice(check).some((word) => own.has(word))) || plain(sentence).includes(`, ${plain(value)}`)) return false;
  // "Ravi, aap hain?" addresses the caller too; "Ravi, is that right?" asks about the name.
  if (plain(sentence).replace(/^so,? /, '').startsWith(`${plain(value)},`) && (check < 0 || said.some((word) => YOU.has(word)))) return false;
  // "na" asks at the end of a sentence and denies inside it; "it is in Pune" is not where the caller lives.
  if (said.slice(0, -1).some((word, i) => ['na', 'ना', 'न'].includes(word) && !CHECK.has(said[i - 1]) && !NEUTRAL.has(said[i - 1]))) return false;
  if (said.some((word) => PLACE.has(word) && !own.has(word)) && !said.some((word) => YOU.has(word))) return false;
  // After another sentence the yes can be meant for that one, unless this one names what it asks and that one asks nothing.
  return !sentences.length || (!sentences.some((other) => other.includes('?')) && said.some((word) => YOU.has(word) || (label.has(word) && !PLACE.has(word))));
}

// NOT CHECKED YET, the lists from here to MATTER. Whole words first.
const CORRECTION = new Set([...NO, ...set('nah', 'sorry', 'actually', 'instead', 'mistake', 'mistaken', 'misheard', 'change', 'wait', 'stop', 'remove', 'delete', 'replace', 'spelling', 'spelled', 'spelt', 'oops', 'wrongly', 'erase', 'undo', 'wasn', 'aren',
  'नॉट', 'నాట్')]);
/**
 * A no by its beginning, as Telugu adds endings (కాదమ్మా, తప్పుగా), and in more than one word. Left out as they are no no: వద్ద and వద్దకు (near),
 * తప్పకుండా (surely), మార్చి (March), ఆగస్టు (August), मतलब, "kada" (isn't it).
 */
const NO_BEGINS = stems(
  `hold (?:on|it)${END}`, `i (?:said|meant|mean)${END}`, "(?:that|this|it) (?:cannot|can not|can't|cant) be", `noo+${END}`, `naa+h${END}`, 'please correct', `(?:correct|cancel) (?:it|that|this|to|my)${END}`,
  'नही', 'नहि', 'गलत', 'गल्ती', 'रॉन्ग', 'रॉंग', 'रोंग', 'राँग', 'चेंज', 'बदल', 'सुधार', 'हटा', 'रुक', 'रूक', 'रोको', 'ठहर', 'ठीक कर', 'सही कर', 'रहने द', 'माफ', 'सॉरी', 'बल्कि', 'मैंने कहा', 'मेरा मतलब', '(?:इसे|उसे|यह|ये|वो) कैंसि?ल',
  'కాద(?!ా)', 'లేద(?!ా)', 'తప్పు', 'తప్పే', 'తప్పం', 'వద్దు', 'వద్దం', 'వద్దమ్మ', 'వద్దన్న', 'ఒద్దు', 'ఒద్దం', 'మార్చ(?!ి|్)', 'రాంగ్', 'చేంజ్', 'ఛేంజ్', 'సరి ?చే', 'సరి ?చెయ్', 'సరిదిద్ద', 'ఆపం', 'ఆపు', 'ఆపే', 'ఆగం', 'ఆగు',
  'పొరపాటు', 'పొరబాటు', 'సారీ', 'క్షమించ', 'తీసేయ', 'వదిలేయ', 'నేను (?:చెప్పింది|అన్నది)', '(?:అది|ఇది) (?:క్యాన్సిల్|కాన్సిల్)',
  'nah[ie]', 'galat', 'galti', 'rong', 'badal', 'badl[oi]', 'sudhar', 'hata(?:o| do)', 'ruk(?:o|iye|ie|na)', 'theh?ro', 'thahro', 'thee?k kar', 'thik kar', 'sahi kar', 'r[ae]hne d', 'maaf', 'balki', 'maine kaha', 'mera matlab',
  'kaad(?:hu|u|e|am|an)', 'kad(?:u|andi|amma)', 'led(?:h?u|e|an)', 't(?:h)?app(?:u|e|and)', 'v[ao]dd(?:u|an|am)', 'odd(?:u|an|am)', 'maa?rch(?:u|al|an|ey|ay)', 'raang', 'sari ?che', 'aa?gandi', 'aagu', 'aapandi', 'aapu', 'porapat');
const LETTER = '[\\p{L}\\p{M}\\p{N}]';
/** "ना, रबी" and "जी ना, रबी" are a no; as the last word of a sentence ("बता दो ना") it only asks. Alone it is a no again. */
const NA = new RegExp(`(?:^|[.?!।] ?)(?:na|naa|ना|न)(?!${LETTER})|(?<!${LETTER})(?:na|naa|ना|न)(?=[ ,;:–—-]+${LETTER})`, 'u');
const saysNo = (text: string): boolean => {
  const spelled = oneSpelling(plain(text)).replaceAll('’', "'");
  return NO_BEGINS.test(spelled) || NA.test(spelled) || words(text).some((word) => CORRECTION.has(word));
};

/**
 * Does the caller say no, sorry or the like? A value that holds such a word is left out, so "House no 5" is no no, and hides none.
 * No other value is: taking a blood group "O" out of "No, not O" would hide the no.
 */
const corrects = (text: string, value: string): boolean => saysNo(says(text, value) && saysNo(value) ? plain(text).replaceAll(plain(value), ' ') : text);

// No list of corrections is ever complete, so four more doubts take a yes away: the caller says almost the same value ("It should be Rabi")
// or a new one (saysNew), the caller names the field again, or the agent reads another value back.

/** Does the caller say a word that sounds almost like one of the value, or spell one with one other letter? `forms` are the sounds of the value. */
function almostSays(text: string, forms: readonly string[]): boolean {
  if (!forms.length) return false;
  const said = words(text);
  if ([...new Set(said)].map(sound).some((form) => !forms.includes(form) && forms.some((own) => soundsNearly(form, own)))) return true;
  // "R A B I", also after another single letter: "with a, R A B I".
  const spelled = said.map((word) => (/^\p{L}$/u.test(word) ? word : ' ')).join('').split(' ');
  return forms.some((own) => spelled.some((run) => {
    const parts = Array.from({ length: Math.max(0, run.length - own.length + 1) }, (_, i) => run.slice(i, i + own.length));
    return !sound(run).includes(own) && parts.some((part) => soundsNearly(part, own, true));
  }));
}

/** The words of a caller who only ends the talk, and those of them that make it an end: "No, that is all", "no thank you". */
const CLOSING = set('no', 'that', 'thats', 'is', 's', 'it', 'will', 'be', 'll', 'ok', 'okay', 'sir', 'madam', 'you', 'very', 'much', 'for', 'now', 'bye', 'nahi', 'nahin', 'ji', 'hi', 'hai', 'ledu', 'andi', 'vaddu',
  'नहीं', 'नही', 'जी', 'है', 'ही', 'और', 'अभी', 'లేదు', 'లేదండి', 'వద్దు', 'వద్దండి', 'అండి', 'ఏం', 'ఏమీ');
const CLOSES = set('all', 'thank', 'thanks', 'nothing', 'else', 'more', 'bas', 'itna', 'kuch', 'kuchh', 'dhanyavad', 'shukriya', 'anthe', 'ante', 'inkem', 'inkemi',
  'बस', 'इतना', 'कुछ', 'धन्यवाद', 'शुक्रिया', 'थैंक्यू', 'थैंक', 'यू', 'థాంక్స్', 'థాంక్యూ', 'థ్యాంక్స్', 'థ్యాంక్యూ', 'ధన్యవాదాలు', 'అంతే', 'అంతేనండి', 'ఇంకేం', 'ఇంకేమీ');
const ANYTHING_ELSE = stems('anything (?:else|more)', 'something else', 'aur kuchh?', 'और कुछ', 'inke', 'ఇంకే', 'ఇంకా ఏ');
/** All that a question about something more may hold; "to change", "save it" or "or" makes it another question. */
const MORE_WORDS = set('is', 'was', 'there', 'anything', 'something', 'else', 'more', 'that', 'i', 'we', 'you', 'can', 'could', 'may', 'help', 'assist', 'do', 'for', 'with', 'today', 'need', 'want', 'know', 'ask', 'to', 'would', 'like', 'sir', 'madam',
  'aur', 'kuch', 'kuchh', 'ji', 'kya', 'aap', 'aapko', 'chahiye', 'madad', 'inkemaina', 'inkemi', 'kavala', 'andi', 'और', 'कुछ', 'क्या', 'आप', 'आपको', 'जी', 'चाहिए', 'मदद', 'जानना', 'पूछना', 'है', 'हैं', 'चाहते', 'चाहती',
  'ఇంకేమైనా', 'ఇంకేమన్నా', 'ఇంకేం', 'ఇంకా', 'ఏమైనా', 'కావాలా', 'కావాలి', 'సహాయం', 'మీకు', 'అండి', 'గారు');
/** Beside the caller's name: "Thank you, Ravi." only addresses the caller. */
const THANKS = set('thank', 'thanks', 'धन्यवाद', 'शुक्रिया', 'ధన్యవాదాలు', 'థాంక్స్', 'థాంక్యూ', 'dhanyavad', 'shukriya'), ADDRESS = set('you', 'very', 'much', 'ji', 'sir', 'madam', 'garu', 'जी', 'గారు', 'అండి');
/** Small answers that are no new value. */
const SMALL_TALK = new Set([...EMPTY, ...NEUTRAL, ...CHECK, ...CLOSING, ...CLOSES, ...QUESTION, ...set('sure', 'fine', 'great', 'good', 'nice', 'perfect', 'cool', 'done', 'hm', 'hmm', 'mm', 'oh', 'ah', 'uh', 'um', 'huh', 'alright', 'please', 'goodbye', 'welcome',
  'see', 'lot', 'so', 'day', 'night', 'later', 'soon', 'today', 'tomorrow', 'then', 'theek', 'thik', 'accha', 'acha', 'achha', 'chalo', 'namaste', 'kal', 'sare', 'manchidi', 'repu', 'listen', 'here', 'ek', 'one', 'minute', 'second', 'एक', 'मिनट', 'सेकंड', 'ఒక్క', 'నిమిషం',
  'ठीक', 'अच्छा', 'अच्छी', 'हम्म', 'चलो', 'चलिए', 'बाय', 'नमस्ते', 'कल', 'ओके', 'हेलो', 'हैलो', 'हूँ', 'हूं', 'करो', 'प्लीज', 'సరే', 'ఓకే', 'మంచిది', 'బై', 'నమస్తే', 'రేపు', 'హలో', 'ప్లీజ్')]);
/** A question that leaves everything open: what follows is no answer to one thing. */
const OPEN = stems('can i (?:do|help|assist)', 'मदद', 'madad', 'సహాయ');
/** "It is X", and for a name "I am X": up to two words, then the sentence ends. A Latin name has a capital letter, as "I am waiting" is no name. */
const X = "([\\p{L}\\p{M}\\p{N}'-]+(?: [\\p{L}\\p{M}\\p{N}'-]+)?)", AFTER = '(?:,? (?:please|here|hoon|hu|hun|andi|हूँ|हूं|है|బాబు|అండి))?(?= ?[.,!?।]| ?$)';
const IT_IS = new RegExp(`(?<!${LETTER})(?:it is|it's|that is|that's|mine is|make it|write|put|నాది|naadi) ${X}${AFTER}`, 'giu');
const I_AM = new RegExp(`(?<!${LETTER})(?:i am|i'm|this is|call me|main|mai|nenu|मैं|నేను) ${X}${AFTER}`, 'giu');
const AFTER_NAME = set('please', 'here', 'hoon', 'hu', 'hun', 'andi', 'हूँ', 'हूं', 'है', 'అండి');
/** With one of these a short turn is a sentence ("I am waiting", "call me later"), and only "it is X" and "I am X" count. */
const SENTENCE = set('i', 'am', 'is', 'it', 's', 'me', 'my', 'you', 'that', 'this', 'mera', 'मैं', 'मुझे', 'मेरा', 'నేను', 'నా', 'నాకు');
/** How Hindi and Telugu verbs of the first person end: "मैं आता हूँ", "నేను వస్తాను". */
const VERB = /(?:ता|ती|ते|रहा|रही|ूँगा|ूंगा|ूँगी|ूंगी|గాను|ాను|ాం)$/u;
const NUMBER_WORDS = set('two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty', 'thirty', 'forty', 'fifty',
  'sixty', 'seventy', 'eighty', 'ninety', 'hundred', 'thousand', 'lakh', 'crore', 'दो', 'तीन', 'चार', 'पाँच', 'पांच', 'छह', 'सात', 'आठ', 'नौ', 'दस', 'बीस', 'तीस', 'चालीस', 'पचास', 'साठ', 'सत्तर', 'अस्सी', 'नब्बे', 'सौ', 'हजार', 'हज़ार', 'लाख',
  'రెండు', 'మూడు', 'నాలుగు', 'ఐదు', 'ఆరు', 'ఏడు', 'ఎనిమిది', 'తొమ్మిది', 'పది', 'ఇరవై', 'ముప్పై', 'నలభై', 'యాభై', 'అరవై', 'డెబ్బై', 'ఎనభై', 'తొంభై', 'వంద', 'వేలు', 'లక్ష');

/** Is the whole turn only such an end? A single word more, and its no counts. */
function onlyCloses(text: string): boolean {
  const said = words(text);
  return !text.includes('?') && said.every((word) => CLOSING.has(word) || CLOSES.has(word)) && said.some((word) => CLOSES.has(word));
}

/** Said about something else as well; it names no field. */
const WEAK = new Set([...PLACE, ...set('of', 'id')]);
/** More words of callers for a field. They are no words of a read-back, so they are not in LABELS. */
const CALLED: Record<string, Set<string>> = {
  name: set('नेम', 'నేమ్'), city: set('living', 'stay', 'staying', 'shifted', 'moved', 'rehta', 'rahta', 'रहता', 'सिटी', 'సిటీ', 'ఉంటాను', 'ఉంటున్నా', 'గ్రామం'),
  company: set('firm', 'कम्पनी'), email: set('gmail', 'मेल', 'మెయిల్'), date: set('birthday', 'born', 'जन्मदिन', 'పుట్టిన'),
};
/** Another one's name: "company name", "my son's name", "बेटे का नाम", but not "आप का नाम". */
const OTHERS_NAME = /(?:(?:company|business|shop|school|class|course|product|city|कंपनी|कम्पनी|కంపెనీ|స్కూల్)(?:'s)? |(?<!\b(?:it|that))'s |(?<!आप|aap) (?:का|ka) )(?:name|naam|नाम|పేరు|peru)/gu;
/** Words of an agent's sentence that are no value, and those of an offer ("Shall I email you the list?"). */
const NO_VALUE = set('so', 'got', 'do', 'does', 'great', 'sure', 'perfect', 'noted', 'saved', 'confirmed', 'updated', 'registered', 'added', 'correctly');
const OFFER = set('can', 'could', 'shall', 'should', 'will', 'would', 'may', 'want', 'like', 'send');
/** Asks for something new: the short read-back after it is about that. */
const MATTER = stems('tell', 'share', 'give', 'have your', 'बता', 'बोल', 'चाहिए', 'దయచేసి', 'చెప్ప', `ఏ${END}`, 'ఏం', 'bata', 'chepp');

const isNamed = (said: readonly string[], labels: ReadonlySet<string>): boolean =>
  said.some((word) => !WEAK.has(word) && [...labels].some((label) => !WEAK.has(label) && (word === label || (label.length > 3 && word.startsWith(label)))));

function namesField(text: string, field: string, labels: ReadonlySet<string>): boolean {
  const spoken = plain(text).replaceAll('’', "'");
  return isNamed(words(field === 'name' ? spoken.replace(OTHERS_NAME, ' ') : spoken), labels) || (['city', 'company'].includes(field) && /\b(?:i am|i'm|we are|we're) from\b/.test(spoken));
}

const matches = (pattern: RegExp, turn: Turn | undefined): boolean => turn !== undefined && pattern.test(oneSpelling(plain(turn.content)).replaceAll('’', "'"));

/**
 * Does a later turn of the caller hold another value of the same kind? For a number or a date any other number or month counts, for a choice any
 * other option, also when it belongs to something else. For words: "it is X", for a name "I am X", or nothing but one or two new words, when
 * the agent (`asked`) had not just asked for something.
 */
function saysNew(text: string, asked: Turn | undefined, field: string, type: TypedField | undefined, value: string, isOwn: (word: string) => boolean): boolean {
  const kind = type ? fieldType(type) : 'text', said = words(digits(text));
  if (kind === 'number' || kind === 'date') {
    const same = kind === 'date' ? value.split('-').map(Number) : [Math.abs(Number(value))];
    return (digits(text).match(/\d+(?:\.\d+)?/g) ?? []).some((number) => !same.includes(Number(number))) || said.some((word) => NUMBER_WORDS.has(word))
      || (kind === 'date' && otherMonth(text, value));
  }
  if (type && kind === 'choice' && fieldChoices(type).some((option) => !says(value, option) && says(text, option))) return true;
  const spoken = text.normalize('NFKC').replace(/\s+/g, ' ').trim().replaceAll('’', "'");
  const isNew = (word: string) => !isOwn(word) && !SMALL_TALK.has(plain(word)) && !VERB.test(word);
  const calls = (pattern: RegExp) => [...spoken.matchAll(pattern)].some(([, x]) => {
    const called = x.split(' ').filter((word) => !AFTER_NAME.has(plain(word)));
    return called.length > 0 && called.every((word) => isNew(word) && !/^\p{Ll}/u.test(word));
  });
  if (field === 'name' && calls(I_AM)) return true;
  const question = asked?.speaker === 'agent' && (asked.content.includes('?') || matches(MATTER, asked));
  if ((!question || matches(OPEN, asked) || matches(ANYTHING_ELSE, asked)) && calls(IT_IS)) return true;
  const fresh = said.filter((word) => !isOwn(word) && !SMALL_TALK.has(word));
  return !question && !text.includes('?') && !MATTER.test(oneSpelling(plain(text))) && !said.some((word) => SENTENCE.has(word) || VERB.test(word)) && fresh.length > 0 && fresh.length <= 2 && said.length <= fresh.length + 2;
}

/** Does the agent, after a yes to one value, read another value of the same field back? `before` are the two turns before, `next` is the one after. */
function readsAnother(content: string, before: readonly (Turn | undefined)[], next: Turn | undefined, own: ReadonlySet<string>, value: string, field: string, type: TypedField | undefined, labels: ReadonlySet<string>): boolean {
  const kind = type ? fieldType(type) : 'text', numeric = kind === 'number' || kind === 'date';
  const others = new Set(Object.values(LABELS).flatMap((label) => [...label]).filter((word) => !labels.has(word)));
  const accepted = next?.speaker === 'caller' && agrees(next.content, own, value);
  const [asked, heard] = before, given = heard?.speaker === 'caller' ? words(digits(heard.content)) : [];
  const elsewhere = asked?.speaker === 'agent' && !matches(OPEN, asked) && (matches(MATTER, asked) || words(asked.content).some((word) => QUESTION.has(word)) || isNamed(words(asked.content), others));
  // "Okay, I have changed it to Raghu." and a yes: whatever the form, the agent says what the caller just said, in any script.
  if (accepted && !elsewhere && !isNamed([...words(content), ...given], others)) {
    const now = words(digits(content)).map(sound), fresh = given.filter((word) => !own.has(word) && !SMALL_TALK.has(word) && /\d/.test(word) === numeric);
    if (fresh.some((word) => now.includes(sound(word))) && given.length <= 6) return true;
  }
  return content.trim().split(SENTENCE_END).some((sentence, i, all) => {
    const said = words(digits(sentence));
    // "क्या आपका नाम रबी है?" asks for a yes; any other question word asks for a value.
    if (said.some((word, at) => OFFER.has(word) || (QUESTION.has(word) && !(at === 0 && ['क्या', 'kya'].includes(word))))) return false;
    const rest = said.flatMap((word, at) => (own.has(word) || PLAIN_WORDS.has(word) || NO_VALUE.has(word) || isNamed([word], labels) ? [] : [at]));
    if (!rest.length || rest.length > 4 || rest.at(-1)! - rest[0] >= rest.length) return false;
    const asks = sentence.includes('?') || said.some((word) => CHECK.has(word));
    if (namesField(sentence, field, labels)) return asks || (said.some((word) => ['is', 'hai', 'है'].includes(word)) && (accepted || all.slice(i + 1).some((later) => later.includes('?'))));
    // "Rabi, right?" names nothing. It is about this field when the caller just said that value and nobody spoke of another matter.
    return asks && rest.every((at) => /\d/.test(said[at]) === numeric && given.includes(said[at])) && given.length <= rest.length + 3 && !isNamed([...said, ...given], others) && !elsewhere;
  });
}

/** A clear yes and nothing else: every word is a yes, a part of the value or a filler, and one is a yes. */
function agrees(answer: string, own: ReadonlySet<string>, value: string): boolean {
  const said = words(digits(answer));
  // "Yes?", "Is that right" and "Correct it" are a question and a request.
  if (corrects(answer, value) || answer.includes('?') || said[0] === 'is' || said.some((word, i) => word === 'correct' && ['it', 'that', 'this'].includes(said[i + 1]))) return false;
  return said.every((word) => YES.has(word) || FILLER.has(word) || own.has(word)) && said.some((word) => YES.has(word) && !own.has(word));
}

/**
 * After the caller said it (`from`), did the agent say the value back, and was the very next turn the caller's clear yes? The last
 * read-back decides, and any no, sorry or the like the caller says after it takes the yes away, whatever it was about; so do a second
 * caller turn in a row that is no clear yes, a later caller turn that names the field or says almost the same value, and a later read-back
 * of the field with another value; saysNew tells when a new value counts. Only a turn that just ends the talk ("No, that is all") after "Anything
 * else?" leaves it. Any doubt is false: the value then waits for staff. `name` is that of a custom field.
 */
export function readBackAgreed(turns: readonly Turn[], from: number, field: string, type: TypedField | undefined, value: string, name = ''): boolean {
  const own = valueWords(type, value);
  const labels = new Set([...labelsOf(field, type, name), ...CALLED[type && fieldType(type) === 'date' ? 'date' : field] ?? [], ...words(name).filter((word) => word.length > 2 && !EMPTY.has(word))]);
  const forms = type && ['number', 'date'].includes(fieldType(type)) ? [] : [...own].filter((word) => !/\d/.test(word)).map(sound);
  const at = (seq: number) => turns.find((other) => other.seq === seq);
  const isOwn = (word: string) => own.has(plain(word)) || forms.includes(sound(word));
  // "No, thank you" ends the talk only after "Anything else?", and when the turn asks nothing more and does not read the value out.
  const ends = (answer: Turn | undefined, asked: Turn | undefined): boolean => {
    if (answer?.speaker !== 'caller' || asked?.speaker !== 'agent' || !onlyCloses(answer.content) || !asked.content.includes('?')) return false;
    return asked.content.trim().split(SENTENCE_END).every((sentence) => {
      const said = words(digits(sentence)), others = said.filter((word) => !isOwn(word));
      if (sentence.includes('?')) return ANYTHING_ELSE.test(oneSpelling(plain(sentence))) && others.every((word) => MORE_WORDS.has(word));
      const spelled = said.filter((word) => /^\p{L}$/u.test(word)).join('');
      return (others.length === said.length && !forms.some((form) => sound(spelled).includes(form))) || (others.some((word) => THANKS.has(word)) && others.every((word) => THANKS.has(word) || ADDRESS.has(word)));
    });
  };
  let agreed = false;
  for (const turn of turns) {
    if (turn.seq <= from) continue;
    if (turn.speaker === 'caller') {
      const goesOn = at(turn.seq - 1)?.speaker === 'caller';
      if (corrects(turn.content, value) ? !ends(turn, at(turn.seq - 1))
        : (goesOn || namesField(turn.content, field, labels) || almostSays(turn.content, forms) || saysNew(turn.content, at(turn.seq - 1), field, type, value, isOwn)) && !agrees(turn.content, own, value)) agreed = false;
      continue;
    }
    const next = at(turn.seq + 1);
    const yes = next?.speaker === 'caller' && agrees(next.content, own, value);
    if (readsBack(turn.content, field, type, value, name)) agreed = yes;
    // "Is it Ravi or Rabi?" is no read-back, but without a yes it puts the value in doubt again.
    else if (!yes && !ends(next, turn) && turn.content.includes('?') && words(digits(turn.content)).some((word) => own.has(word))) agreed = false;
    else if (agreed && readsAnother(turn.content, [at(turn.seq - 2), at(turn.seq - 1)], next, own, value, field, type, labels)) agreed = false;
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
