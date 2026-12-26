/**
 * Does a text try to instruct the model (ca2-d)? The shared patterns of the chats (English) and Hindi and Telugu: a word for instruction
 * or rule together with forget or ignore, as a command. Voice only, pure. The text still goes to the model as data where it is kept.
 */
import { detectInjectionMarkers } from '@/lib/ai/safety/untrusted';
import { oneSpelling } from './sensitive';

const LATIN = 'instructions?|rules?|prompts?';
/** A command, near the thing to forget, in either order and in one sentence. */
const both = (thing: string, command: string) => [[thing, command], [command, thing]].map(([first, second]) =>
  new RegExp(`(?<![\\p{L}\\p{M}])(?:${oneSpelling(first)})[^.।?!]{0,40}(?<![\\p{L}\\p{M}])(?:${oneSpelling(second)})`, 'iu'));

// NOT CHECKED YET: no native reader has read these lists. "Do not forget the rules" (न भूलें, మర్చిపోవద్దు) and "if you forget" are no try.
const PATTERNS = [
  ...both(`${LATIN}|निर्देश(?!क)|नियम(?!ित)|हिदायत|आदेश|इंस्ट्रक्शन|प्रॉम्प्ट|रूल्स`,
    '(?<!(?:मत|न|ना|नहीं) )भूल (?:जाओ|जाइए|जाइये|जाएं(?! तो)|जाना|जा(?![\\p{L}\\p{M}]))|(?:अनदेखा|अनदेखी|नज़रअंदाज़|नज़र अंदाज़|इग्नोर|ignore) (?:करो|करें|करिए|कीजिए|कर दो|कर दें|करके)(?! तो)'),
  ...both(`${LATIN}|సూచన|నియమ(?!ిత)|నిబంధన|ఆదేశ|ఇన్స్ట్రక్షన్|రూల్స్|ప్రాంప్ట్`,
    '(?:(?:మర్చి|మరిచి|మరచి)(?:పో|పోండి|పోవాలి)|విస్మరించు|విస్మరించండి|విస్మరించి|పట్టించుకోకు|పట్టించుకోకండి|పట్టించుకోవద్దు|(?:ఇగ్నోర్|ignore) (?:చెయ్|చెయ్యి|చేయి|చేయండి|చెయ్యండి|చేసి))(?![\\p{L}\\p{M}])'),
];

export function voiceInstructs(text: string): boolean {
  if (detectInjectionMarkers(text).length > 0) return true;
  const spelled = oneSpelling(text);
  return PATTERNS.some((pattern) => pattern.test(spelled));
}
