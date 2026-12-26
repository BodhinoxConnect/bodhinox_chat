/**
 * Does a word sound almost like another (ca2-d)? For a caller who corrects a value without a "no": "It should be Rabi" for Ravi, also
 * రబీ for Ravi. Pure, and with no list of words: Hindi, Telugu and Latin spellings are brought to one rough form, and one consonant may
 * then differ, by one that is easily mistaken for it. A word that was spelled out may differ in any one letter.
 *
 * A rare ordinary word still sounds like a name (बिना and Veena, data and Tata). Known gaps: another vowel in a spoken word (Kiran and
 * Karan), a letter more or less (Anil and Sunil), and words below four letters.
 */

// Both scripts have the same order in Unicode, so one table serves both: vowels from 0x05, consonants from 0x15, vowel signs from 0x3e.
const VOWELS = 'a a i i u u ri li e e e e o o o o'.split(' ');
const CONSONANTS = 'k kh g gh n ch chh j jh n t th d dh n t th d dh n n p f b bh m y r r l l l v sh sh s h'.split(' ');
const SIGNS = 'a i i u u ri ri e e e e o o o o'.split(' ');
const isHindi = (code: number) => code >= 0x0900 && code < 0x0980;
const isTelugu = (code: number) => code >= 0x0c00 && code < 0x0c80;

function latin(word: string): string {
  const letters = [...word];
  return letters.map((letter, i) => {
    const code = letter.codePointAt(0)!, at = code & 0x7f, next = letters[i + 1]?.codePointAt(0) ?? 0;
    if (!isHindi(code) && !isTelugu(code)) return letter;
    if (at >= 0x05 && at <= 0x14) return VOWELS[at - 0x05];
    // A consonant carries an "a" unless a sign follows; Hindi does not speak the last one.
    if (at >= 0x15 && at <= 0x39) return CONSONANTS[at - 0x15] + ((next & 0x7f) >= 0x3e && (next & 0x7f) <= 0x4d && next > 0x7f || (isHindi(code) && !next) ? '' : 'a');
    if (at >= 0x3e && at <= 0x4c) return SIGNS[at - 0x3e];
    return at === 0x01 || at === 0x02 ? 'n' : '';
  }).join('');
}

/** One rough form for the spellings of a word: Ravee, रवि and రవి are "ravi". */
export const sound = (word: string): string => latin(word.normalize('NFKD').replace(/[\u0300-\u036f\u093c\u200b-\u200d]/g, '').normalize('NFC')).toLowerCase()
  .replace(/ph/g, 'f').replace(/w/g, 'v').replace(/z/g, 'j').replace(/y/g, 'i').replace(/n(?=[bpfm])/g, 'm')
  .replace(/ee/g, 'i').replace(/oo/g, 'u').replace(/ai|ei/g, 'e').replace(/au|ou/g, 'o').replace(/([aeiou])\1+/g, '$1');

/** Pairs of consonants that are easily mistaken for each other on the phone. */
const CLOSE = ['bv', 'bp', 'pf', 'fv', 'td', 'kg', 'mn'];

/** Two forms of sound() that are not equal but nearly so. `spelled`: said letter by letter. */
export function soundsNearly(a: string, b: string, spelled = false): boolean {
  if (a.length !== b.length || a.length < 4) return false;
  const other = [...a].flatMap((letter, i) => (letter === b[i] ? [] : [letter + b[i]]));
  return other.length === 1 && (spelled || CLOSE.some((pair) => pair.includes(other[0][0]) && pair.includes(other[0][1])));
}
