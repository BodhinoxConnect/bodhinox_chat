// Finds blocked words and links in short customer text. Pure and shared by every channel: no imports, no logging, and
// no regular expression is ever built from a word somebody typed.
//
// Text and words are normalised the same way first, so capitals, full-width letters and invisible characters hide
// nothing. A word matches whole words only ("ass" is not in "class"), except in scripts written without spaces.

export const BLOCKED_WORDS_MAX = 100;
export const BLOCKED_WORD_MIN = 2;
export const BLOCKED_WORD_MAX = 40;

// Control, formatting (zero-width, direction marks) and lone surrogate characters, and emoji variation marks. The
// look-ahead keeps tab to carriage return, which become a space below.
const INVISIBLE = /(?![\t-\r])[\p{Cc}\p{Cf}\p{Cs}\p{Variation_Selector}]/gu;

export function normalizeMatchText(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** The list as stored: normalised, without empty entries and repeats. Null when it is not a valid list. */
export function normalizeBlockedWords(input: unknown): string[] | null {
  if (!Array.isArray(input) || !input.every((word): word is string => typeof word === 'string')) return null;
  const words = [...new Set(input.map(normalizeMatchText).filter(Boolean))];
  const valid = words.every((word) => {
    const length = [...word].length;
    return length >= BLOCKED_WORD_MIN && length <= BLOCKED_WORD_MAX;
  });
  return valid && words.length <= BLOCKED_WORDS_MAX ? words : null;
}

const WORD_START = /^[\p{L}\p{N}\p{M}_]/u;
const WORD_END = /[\p{L}\p{N}\p{M}_]$/u;
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** `words` come from normalizeBlockedWords. */
export function hasBlockedWord(text: string, words: readonly string[]): boolean {
  if (!words.length) return false;
  const haystack = normalizeMatchText(text);
  return words.some((word) => {
    if (!word) return false;
    const anywhere = NO_SPACES.test(word);
    // Only an edge that is a letter or digit needs a boundary: an emoji or "$$$" may touch a word.
    const openStart = anywhere || !WORD_START.test(word), openEnd = anywhere || !WORD_END.test(word);
    for (let at = haystack.indexOf(word); at !== -1; at = haystack.indexOf(word, at + 1)) {
      const end = at + word.length;
      // Two code units hold the neighbouring character even when it is outside the basic plane.
      if ((openStart || !WORD_END.test(haystack.slice(Math.max(0, at - 2), at)))
        && (openEnd || !WORD_START.test(haystack.slice(end, end + 2)))) return true;
    }
    return false;
  });
}

const ADDRESS = /https?:\/\/\S{2}|(?<![\p{L}\p{N}\p{M}@._-])www\.[^\s.]\S/u;
// A bare domain with a common ending. Not part of an email address, a @mention or a longer word.
const DOMAIN = new RegExp(
  '(?<![\\p{L}\\p{N}\\p{M}@._-])(?:[\\p{L}\\p{N}\\p{M}-]{1,63}\\.){1,8}'
  + '(?:com|net|org|in|io|co|me|ly|link|xyz|shop|store|site|online|app|info|biz|top|club|live|gg|tv|ru|cn|uk|us|de|fr|br|es|kr|pt|page|click|vip|cc)'
  + '(?![\\p{L}\\p{N}\\p{M}@_-])', 'u');

export function hasLink(text: string): boolean {
  const normalized = normalizeMatchText(text);
  return ADDRESS.test(normalized) || DOMAIN.test(normalized);
}
