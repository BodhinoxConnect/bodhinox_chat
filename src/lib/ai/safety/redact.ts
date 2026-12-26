// High-precision redaction of personal data before text reaches an AI
// provider. Precision over recall: order, booking, invoice and AWB numbers
// must survive (staff and customers talk about them), so phone-shaped digits
// right after those words are kept, and card and Aadhaar numbers are masked
// only when their checksum (Luhn, Verhoeff) passes. Numbers are masked in
// every digit set of the app's languages (0-9, Devanagari, Telugu, Arabic-Indic
// and the others, also mixed); whatever is not masked stays as it was written.

export interface RedactionResult {
  text: string;
  /** True when anything was masked (the caller adds the 'pii_redacted' guard flag). */
  redacted: boolean;
}

// Every decimal digit of the basic plane -> 0-9 (Unicode keeps each set in order from its zero).
// One character for one character, so positions in the folded text are positions in the original.
const ASCII_DIGIT = new Map<string, string>();
for (let code = 0x80, run = 0; code <= 0xffff; code++) {
  const ch = String.fromCharCode(code);
  if (/\p{Nd}/u.test(ch)) ASCII_DIGIT.set(ch, String(run++ % 10));
  else run = 0;
}
const foldDigits = (s: string) => s.replace(/[^\P{Nd}0-9]/gu, (ch) => ASCII_DIGIT.get(ch) ?? ch);

// Invisible characters between two digits (zero-width, soft hyphen, direction marks, next-line) are not part of a number.
const HIDDEN = /(?<=\p{Nd})[\p{Cf}\u0085]+(?=\p{Nd})/gu;
/** Numbers as they look: without hidden characters, and with an en dash or non-breaking hyphen as a plain hyphen. */
const tidy = (s: string) => s.replace(HIDDEN, '').replace(/[\u2011\u2013]/g, '-');
/** Where each character of tidy(text) stands in the text (and, last, the text's end). */
function tidyPositions(text: string): number[] {
  const at: number[] = [];
  let i = 0;
  for (const m of text.matchAll(HIDDEN)) {
    while (i < m.index) at.push(i++);
    i += m[0].length;
  }
  while (i <= text.length) at.push(i++);
  return at;
}

const digitsOf = (s: string) => s.replace(/\D/g, '');

/** Luhn checksum (payment cards). */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    double = !double;
  }
  return digits.length > 0 && sum % 10 === 0;
}

const VERHOEFF_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const VERHOEFF_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** Verhoeff checksum (Aadhaar). */
export function verhoeffValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse();
  for (let i = 0; i < rev.length; i++) c = VERHOEFF_D[c][VERHOEFF_P[i % 8][Number(rev[i])]];
  return c === 0;
}

/** IBAN mod-97 check. */
export function ibanValid(raw: string): boolean {
  const s = raw.replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

// Digits right after these words are business references, not phone numbers.
const REFERENCE_BEFORE = /(?:order|#|booking|invoice|awb|ref(?:erence)?|ticket|tracking)\s*(?:no\.?|number|id|code)?\s*[:#\u2011\u2013-]?\s*$/i;

const isReference = (text: string, at: number) => REFERENCE_BEFORE.test(text.slice(Math.max(0, at - 24), at));

// The shapes of real cards: 4-4-4-4, 4-6-5 or 4-6-4, or unbroken, with the first digits card networks use.
// The card (group 1) is read ahead from its first digit, so an amount in front that looks like a first group does not hide it.
const CARD_SHAPE = /(?<!\d)(?=((?:[4-6]\d|2[2-7]|35|8[12])\d{2}([ -]?)\d{4}\2\d{4}\2\d{4}|3\d{3}([ -]?)\d{6}\3\d{4,5}|[3-6]\d{12,18})(?!\d))\d/g;

// One-time codes: 4-8 digits within three words after otp / code / pin, or two words before. 'letters' is what a
// word is made of; for Hindi and Telugu that includes their letters, vowel signs and joiners (not digits or danda).
const codeRule = (words: string, letters: string) => ({
  after: new RegExp(`(?<![${letters}])(?:${words})(?![${letters}])(?:[^${letters}\\n]+[${letters}]+){0,3}?[^${letters}\\n]+(\\d{4,8})\\b`, 'gi'),
  before: new RegExp(`\\b(\\d{4,8})\\b((?:[^${letters}\\n]+[${letters}]+){0,2}?)[^${letters}\\n]+(is\\s+(?:your|the)\\s+)?((?<![${letters}])(?:${words})(?![${letters}]))`, 'gi'),
});
const LATIN_CODE = codeRule('otp|code|pin|passcode', '\\w');
const INDIC_CODE = codeRule('(?:ओटीपी|पिन|ఓటీపీ|ఓటిపి|పిన్)[\\u200c\\u200d]*', '\\w\\u0900-\\u0963\\u0971-\\u097f\\u0c00-\\u0c65\\u200c\\u200d');

// For the code rules of a later pass, which must not repeat the first: a masked code reads as a line end, so its word
// takes no second number, and a number written only in 0-9 is a plain word. Same length as the text.
const blockCodes = (text: string) => text.replaceAll('[code]', '[\n\n\n\n]');
const hideJudged = (text: string) =>
  text.replace(/(?<!\p{Nd}[\p{Cf}\u0085]*)[0-9]{4,8}(?![\p{Cf}\u0085]*\p{Nd})/gu, (m) => 'x'.repeat(m.length));

export function redactForProvider(input: string): RedactionResult {
  let result = redactRead(input, tidy);
  // Then exactly as written, where that differs, and last with every digit as 0-9. That order lets a 0-9 number
  // keep its own end next to a number in other digits.
  for (const read of [(text: string) => text, (text: string) => foldDigits(tidy(text))]) {
    if (read(result.text) === tidy(result.text)) continue;
    const next = redactRead(result.text, read, (text) => blockCodes(read(hideJudged(text))));
    result = { text: next.text, redacted: result.redacted || next.redacted };
  }
  return result;
}

/** What an edit gets: the match, the text as written between two offsets of the match, and the text it was matched in. */
type Edit = (m: RegExpExecArray, written: (from: number, to: number) => string, folded: string) => string | null;

/** Every rule in turn, matched on `read(text)` and applied to the text itself. */
function redactRead(input: string, read: (text: string) => string, readForCodes = read): RedactionResult {
  let text = input;
  let redacted = false;
  // `edit` returns the replacement, or null to keep the text.
  const mask = (pattern: RegExp, edit: Edit, readText = read) => {
    const folded = readText(text);
    const positions = folded.length === text.length ? null : tidyPositions(text);
    const at = (i: number) => (positions ? positions[i] : i);
    let out = '';
    let done = 0;
    for (const m of folded.matchAll(pattern)) {
      const start = at(m.index);
      if (start < done) continue;
      const replacement = edit(m, (a, b) => text.slice(at(m.index + a), at(m.index + b)), folded);
      if (replacement === null) continue;
      out += text.slice(done, start) + replacement;
      done = at(m.index + (pattern === CARD_SHAPE ? m[1] : m[0]).length);
      redacted = true;
    }
    text = out + text.slice(done);
  };

  // Query strings can carry tokens and personal data; keep the page, drop the query.
  mask(/\b(https?:\/\/[^\s?#<>"']+)\?[^\s#<>"']*/gi, (m, written) => written(0, m[1].length));
  mask(/\b[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}\b/gi, () => '[email]');
  // Cards: 13-19 digits (spaces or dashes allowed) that pass Luhn.
  mask(/(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g, (m) => {
    const d = digitsOf(m[0]);
    return d.length >= 13 && d.length <= 19 && luhnValid(d) ? '[card]' : null;
  });
  // A card with other numbers around it (expiry, security code, quantity): only a card's own shape is tried,
  // because one in ten arbitrary digit runs passes Luhn.
  mask(CARD_SHAPE, (m, _written, folded) =>
    (luhnValid(digitsOf(m[1])) && !isReference(folded, m.index) ? '[card]' : null));
  // Aadhaar: 12 digits (optionally 4-4-4) that pass Verhoeff.
  mask(/(?<![\d])\d{4}[ -]?\d{4}[ -]?\d{4}(?![\d])/g, (m) => (verhoeffValid(digitsOf(m[0])) ? '[id]' : null));
  mask(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g, (m) => (ibanValid(m[0]) ? '[id]' : null));
  mask(/\b[A-Z]{5}\d{4}[A-Z]\b/g, () => '[id]');
  const maskCodes = ({ after, before }: typeof LATIN_CODE, readCodes: (text: string) => string) => {
    mask(after, (m, written) => `${written(0, m[0].length - m[1].length)}[code]`, readCodes);
    mask(before, (m, written) => `[code]${written(m[1].length, m[1].length + m[2].length)} ${m[3] ?? ''}${m[4]}`, readCodes);
  };
  maskCodes(LATIN_CODE, readForCodes);
  // Phones: + E.164 (spaces, dashes, dots or parentheses between digits, as
  // in '+1 (415) 555 0134'), or Indian mobiles (6-9 then 9 digits in any
  // grouping, optional +91/0, spaces, dashes or dots).
  const phone = /(?<![\w+])(?:\+\d{1,3}[\s.-]?\(?\d(?:[\s().-]{0,2}\d){6,13}|(?:(?:\+?91|0)[\s-]?)?[6-9](?:[\s.-]?\d){9})(?![\d])/g;
  mask(phone, (m, _written, folded) => {
    if (isReference(folded, m.index)) return null;
    const n = digitsOf(m[0]).length;
    return n >= 8 && n <= 15 ? '[phone]' : null;
  });
  // UPI VPA: name@handle with no dot in the handle (emails were masked above).
  mask(/\b[A-Z0-9._-]{1,64}@[A-Z][A-Z0-9]{1,30}\b(?![.@\w-])/gi, () => '[upi]');
  // After phones and UPI names, so half a phone near these words is not taken for a code.
  maskCodes(INDIC_CODE, (t) => blockCodes(readForCodes(t)));
  // The 3-4 digit security code right behind a card, or behind its expiry date. Last, so it never cuts a phone number.
  mask(/\[card\](?:[ ,-]+(?:0?[1-9]|1[0-2]) ?[/-]? ?\d{2,4})?[ ,-]+(\d{3,4})(?!\d|[.,/]\d|[ -]\d{3})/g,
    (m, written) => `${written(0, m[0].length - m[1].length)}[code]`, (t) => read(tidy(t)));
  return { text, redacted };
}
