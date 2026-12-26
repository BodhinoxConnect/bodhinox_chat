/**
 * A phone number said in words (ca2-d): 8 or more digit words in a row, also with "double" and "triple", become "[phone]", as
 * redactForProvider does with digits. A single digit between the words counts too. Voice only, pure, one pass over the text.
 * Known gaps: pairs ("ninety-eight"), and a number half in words and half in groups of digits.
 */
import { oneSpelling } from './sensitive';

const MIN_DIGITS = 8;
const set = (words: string): Set<string> => new Set(oneSpelling(words).split(' '));

// NOT CHECKED YET: no native reader has read the Hindi and Telugu words, which hold the English ones in their scripts too.
const DIGIT = set('zero oh o one two three four five six seven eight nine '
  + 'shunya ek do teen tin char chaar paanch panch che chhe chhah saat sat aath nau sunna okati rendu moodu mudu nalugu naalugu aidu aaru aru edu enimidi tommidi '
  + 'शून्य ज़ीरो एक दो तीन चार पांच छह छः छ छे छै सात आठ नौ वन टू थ्री फोर फाइव सिक्स सेवन एट नाइन '
  + 'సున్నా సున్న జీరో ఒకటి ఒక్కటి ఒక రెండు మూడు నాలుగు ఐదు అయిదు ఆరు ఏడు ఎనిమిది తొమ్మిది వన్ టూ త్రీ థ్రీ ఫోర్ ఫైవ్ సిక్స్ సెవెన్ సెవన్ ఎయిట్ నైన్');
const TIMES = new Map([[2, 'double डबल డబుల్'], [3, 'triple ट्रिपल ట్రిపుల్']].flatMap(([times, words]) => [...set(words as string)].map((word) => [word, times as number])));

/** A word with its joiners, or any other sign than the ones that stand between two digits. */
const PIECE = /[\p{L}\p{M}\p{N}\u200b-\u200d]+|[^\s,.\-–—:;…]/gu;

export function maskSpokenNumbers(text: string): string {
  let out = '', copied = 0, start = -1, end = 0, digits = 0, times = 0, timesAt = 0, words = false;
  const close = () => {
    if (words && digits >= MIN_DIGITS) {
      out += `${text.slice(copied, start)}[phone]`;
      copied = end;
    }
    start = -1; digits = 0; words = false;
  };
  for (const { 0: piece, index } of text.matchAll(PIECE)) {
    const word = oneSpelling(piece).toLowerCase(), spoken = DIGIT.has(word);
    if (TIMES.has(word)) {
      times = TIMES.get(word)!; timesAt = index;
    } else if (spoken || /^\p{Nd}$/u.test(word)) {
      if (start < 0) start = times ? timesAt : index;
      digits += times || 1; words ||= spoken || times > 0; times = 0; end = index + piece.length;
    } else {
      close();
      times = 0;
    }
  }
  close();
  return out + text.slice(copied);
}
