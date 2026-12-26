/**
 * A phone number said in words (ca2-d): 8 or more digit words in a row, also with "double" and "triple", become "[phone]", and 4 to 8 after
 * a word for a one-time code "[code]", as redactForProvider does with digits. As there, a number right after "order number" and the like
 * stays. A single digit and one short filler between the words change nothing. Voice only, pure, one pass over the text.
 * Known gaps: pairs ("ninety-eight"), and a number half in words and half in groups of digits.
 */
import { END, oneSpelling, stems } from './sensitive';

const MIN_DIGITS = 8;
/** One form for a word: Telugu often makes the last vowel long (తొమ్మిదీ, రెండూ). */
const form = (word: string): string => oneSpelling(word).toLowerCase().replace(/ీ$/, 'ి').replace(/ూ$/, 'ు');
const set = (words: string): Set<string> => new Set(words.split(' ').map(form));

// NOT CHECKED YET: no native reader has read the Hindi and Telugu words, which hold the English ones in their scripts too.
const DIGIT = set('zero oh o one two three four five six seven eight nine '
  + 'shunya ek do teen tin char chaar paanch panch che chhe chhah saat sat aath nau sunna okati rendu moodu mudu nalugu naalugu aidu aaru aru edu enimidi tommidi '
  + 'शून्य ज़ीरो एक दो तीन चार पांच छह छः छ छे छै सात आठ नौ वन टू थ्री फोर फाइव फाईव सिक्स सेवन एट ऐट नाइन नाईन '
  + 'సున్నా సున్న జీరో ఒకటి ఒక్కటి ఒక రెండు మూడు నాలుగు ఐదు అయిదు ఆరు ఏడు ఎనిమిది తొమ్మిది వన్ టూ త్రీ థ్రీ ఫోర్ ఫైవ్ సిక్స్ సెవెన్ సెవన్ ఎయిట్ నైన్');
const TIMES = new Map([[2, 'double डबल డబుల్'], [3, 'triple ट्रिपल ట్రిపుల్']].flatMap(([times, words]) => [...set(words as string)].map((word) => [word, times as number])));

const FILLER = set('uh um umm uhm hmm er ah and then aur haan phir हाँ और फिर जी अं उम ఆ అ ఉమ్ మరియు తర్వాత');
const CODE = stems('otp', `code${END}`, `pin${END}`, 'pincode', 'passcode', 'ओटीपी', 'कोड', 'पिन', 'पासकोड', 'ఓటీపీ', 'ఓటిపి', 'కోడ్', 'పిన్', 'పాస్కోడ్');
const REFERENCE = stems(`(?:order|booking|invoice|awb|ref|reference|ticket|tracking|ऑर्डर|आर्डर|बुकिंग|इनवॉइस|टिकट|ट्रैकिंग|रेफरेंस|ఆర్డర్|బుకింగ్|ఇన్వాయిస్|టికెట్|టిక్కెట్|ట్రాకింగ్|రిఫరెన్స్)${END}(?: (?:no|number|id|code|नंबर|नम्बर|आईडी|నంబర్|నెంబర్|ఐడి|ఐడీ)${END})?$`);

/** A word with its joiners, or any other sign than the ones that stand between two digits. */
const PIECE = /[\p{L}\p{M}\p{N}\u200b-\u200d]+|[^\s,.\-–—:;…]/gu;

export function maskSpokenNumbers(text: string): string {
  let out = '', copied = 0, start = -1, end = 0, digits = 0, times = 0, filled = false, words = false, code = false, reference = false;
  /** The last four words before the run: a code word may stand up to three words away. */
  let before: string[] = [];
  const close = () => {
    const mask = !words ? '' : code && digits >= 4 && digits <= 8 ? '[code]' : digits >= MIN_DIGITS && !reference ? '[phone]' : '';
    if (mask) {
      out += text.slice(copied, start) + mask;
      copied = end;
    }
    start = -1; digits = 0; times = 0; filled = false; words = false;
  };
  for (const { 0: piece, index } of text.matchAll(PIECE)) {
    const word = form(piece), spoken = DIGIT.has(word), number = spoken || /^\p{Nd}$/u.test(word);
    if (number || TIMES.has(word)) {
      if (start < 0) {
        start = index;
        code = before.some((one) => CODE.test(one)); reference = REFERENCE.test(before.slice(-2).join(' '));
      }
      if (number) {
        digits += times || 1; words ||= spoken || times > 0; times = 0; end = index + piece.length;
      } else times = TIMES.get(word)!;
      filled = false;
    } else if (start >= 0 && !filled && FILLER.has(word)) filled = true;
    else close();
    before = [...before.slice(-3), oneSpelling(piece).toLowerCase().slice(0, 40)];
  }
  close();
  return out + text.slice(copied);
}
