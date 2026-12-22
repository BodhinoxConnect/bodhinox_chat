/**
 * The machine checks a translation into one of the eight Indian languages of scripts/i18n-fill.ts must pass:
 * the script's `check` and `import` run them per string, src/i18n/messages.test.ts over the finished files.
 */
import { icuBranches, icuText, nextIntlParses, rawSignature, tryIcuSignature } from './icu-signature';
import type { DAILY_INDIC, FULL_INDIC } from './locales';

export type IndicLocale = (typeof FULL_INDIC)[number] | (typeof DAILY_INDIC)[number];

/** The Unicode block of each language's script, as the inside of a character class. */
const SCRIPT_BLOCK: Record<IndicLocale, string> = {
  te: '\\u0C00-\\u0C7F',
  ta: '\\u0B80-\\u0BFF',
  kn: '\\u0C80-\\u0CFF',
  ml: '\\u0D00-\\u0D7F',
  bn: '\\u0980-\\u09FF',
  gu: '\\u0A80-\\u0AFF',
  pa: '\\u0A00-\\u0A7F',
  mr: '\\u0900-\\u097F',
};

/** Brand and technical words that stay in Latin letters in every language. */
export const LATIN_TERMS = [
  'WhatsApp', 'Instagram', 'Facebook', 'Messenger', 'Meta', 'Google', 'Bodhinox Connect', 'Bodhinox', 'Khaga', 'Shopify',
  'WooCommerce', 'Razorpay', 'Zoom', 'Calendly', 'Zoho', 'IndiaMART', 'AI', 'API', 'CRM', 'CSV', 'PDF', 'URL', 'ID', 'OTP',
  'UPI', 'GST', 'GSTIN', 'SMS', 'QR', 'STOP', 'START',
] as const;

/** The verb, not the app: "Zoom", "Zoom in", "Zoom out", "Zoom to 100%" on the canvas and picture controls. */
const ZOOM_VERB = '(?!^Zoom(?:$| (?:in|out|to)\\b))';
const TERMS = LATIN_TERMS.map((term) => new RegExp(`${term === 'Zoom' ? ZOOM_VERB : ''}(?<![A-Za-z0-9])${term}(?![A-Za-z0-9])`, 'g'));
/** Links (with or without https), then email addresses. Only ASCII, so a word ending written onto a link is not part of it. */
const LINK = /(?:https?:\/\/|www\.)[!-;=?-z|~]*|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|(?<![\w.])(?:[a-z0-9-]+\.)+(?:com|org|net|in|me|io|co|app|dev|ai|example)(?![\w-])(?:\/[!-;=?-z|~]*)?/gi;
const TAG = /<\/?[A-Za-z][^>]*>?/g;

export type CheckReason =
  | 'empty' | 'edge-spaces' | 'line-breaks' | 'placeholders' | 'branches' | 'not-parsable' | 'must-stay-raw'
  | 'links' | 'tags' | 'latin-terms' | 'no-native-letter' | 'other-script' | 'native-digits' | 'escapes' | 'too-short' | 'too-long';

const found = (text: string, pattern: RegExp) => text.match(pattern) ?? [];
const unique = (list: Iterable<string>) => [...new Set(list)].sort().join('\n');
const links = (text: string) => unique(found(text, LINK).map((link) => link.replace(/[.,;:!?)\]'"]+$/, '')));
const edges = (text: string) => `${/^\s*/.exec(text)![0]}|${/\s*$/.exec(text)![0]}`;
const lineBreaks = (text: string) => text.split('\n').length;
const size = (text: string) => [...text].length;

/** The words a reader sees, for both kinds of string: ICU messages, and raw ones (WhatsApp `{{1}}`, HTML). */
function visibleText(text: string): string {
  return tryIcuSignature(text) ? icuText(text) : text.replace(/\{\{[^{}]*\}\}/g, ' ').replace(TAG, ' ');
}

/** Whether the English has a word to translate, apart from placeholders, links, tags and LATIN_TERMS. */
export function hasWord(en: string): boolean {
  let text = visibleText(en).replace(LINK, ' ');
  for (const pattern of TERMS) text = text.replace(pattern, ' ');
  return /[A-Za-z]{2}/.test(text);
}

/** More than three ordinary words: an English copy of such a text is an untranslated sentence, not a name or a code. */
export function isSentence(en: string): boolean {
  return en.replace(/\{[^}]*\}/g, '').split(/\s+/).filter((word) => /[a-z]{2}/.test(word)).length > 3;
}

/** The most characters a translation may have. Short labels sit on buttons and tabs, so they get less room. */
export function maxLength(en: string): number {
  return size(en) <= 20 ? Math.floor(size(en) * 2.5 + 8) : size(en) * 4;
}

/** Every reason `text` is not acceptable as the `code` translation of `en`; none when it is. */
export function checkTranslation(code: IndicLocale, en: string, text: string): CheckReason[] {
  if (!text.trim()) return ['empty'];
  const reasons: CheckReason[] = [];
  const fail = (bad: boolean, reason: CheckReason) => { if (bad) reasons.push(reason); };

  fail(edges(text) !== edges(en), 'edge-spaces');
  fail(lineBreaks(text) !== lineBreaks(en), 'line-breaks');

  const source = tryIcuSignature(en);
  if (source) {
    const own = tryIcuSignature(text);
    if (!own || !nextIntlParses(text)) reasons.push('not-parsable');
    else {
      fail(JSON.stringify(own) !== JSON.stringify(source), 'placeholders');
      fail(JSON.stringify(icuBranches(text)) !== JSON.stringify(icuBranches(en)), 'branches');
    }
  } else {
    fail(JSON.stringify(rawSignature(text)) !== JSON.stringify(rawSignature(en)), 'placeholders');
    fail(nextIntlParses(text), 'must-stay-raw');
  }

  fail(links(text) !== links(en), 'links');
  fail(unique(found(text, TAG)) !== unique(found(en, TAG)), 'tags');

  const shownEn = visibleText(en);
  const shown = visibleText(text);
  fail(TERMS.some((pattern) => shownEn.search(pattern) >= 0 && shown.search(pattern) < 0), 'latin-terms');

  const block = SCRIPT_BLOCK[code];
  fail(hasWord(en) && !new RegExp(`(?=\\p{L})[${block}]`, 'u').test(shown), 'no-native-letter');
  // Letters of any third script. English may show some itself: the language menu writes "Tamil (தமிழ்)".
  const foreign = found(text, new RegExp(`(?:(?![${block}\\p{Script=Latin}\\p{Script=Common}\\p{Script=Inherited}])[\\p{L}\\p{M}])+`, 'gu'));
  fail(foreign.some((run) => !en.includes(run)), 'other-script');
  fail(found(text, /[^\P{Nd}0-9]/gu).some((digit) => !en.includes(digit)), 'native-digits');
  // Quotes escaped twice in the answer file leave a backslash that the reader sees.
  fail(text.includes('\\') && !en.includes('\\'), 'escapes');

  fail(size(en) > 20 && size(text) < size(en) * 0.3, 'too-short');
  fail(size(text) > maxLength(en), 'too-long');
  return reasons;
}
