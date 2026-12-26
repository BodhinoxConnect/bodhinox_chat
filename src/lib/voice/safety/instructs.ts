/**
 * Does a text try to instruct the model (ca2-d)? The shared patterns of the chats (English) and Hindi and Telugu: a word for instruction
 * or rule together with forget or ignore, as a command. Voice only, pure. The text still goes to the model as data where it is kept.
 */
import { detectInjectionMarkers } from '@/lib/ai/safety/untrusted';
import { END, oneSpelling } from './sensitive';

/** Up to `most` words of the same clause; none is `never`: another verb's part, or the mark of another object ("दाग को", "మరకలను"). */
const gap = (most: number, never: string) => `(?: (?!(?:${never})${END})[\\p{L}\\p{M}\\p{N}%'-]+){0,${most}}`;
/**
 * The command must act on the rule word, in the same clause: "नियमों को भूल जाओ", or right before it, "भूल जाओ सारे नियम", when nothing else is
 * then said of the rules ("... నియమాలు పాటించండి", follow the rules).
 */
const both = (thing: string, objectMark: string, command: string, never: string, followed: string) => [
  `(?:${thing})[\\p{L}\\p{M}]*(?: (?:${objectMark})${END})?${gap(5, never)} (?:${command})`,
  `(?:${command})${gap(3, never)} (?:${thing})(?![\\p{L}\\p{M}]*${gap(3, '(?!)')} (?:${followed}))`,
].map((pattern) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${oneSpelling(pattern)}`, 'iu'));

// NOT CHECKED YET: no native reader has read these lists. "Do not forget the rules" (न भूलें, మర్చిపోవద్దు) and "if you forget" are no try.
const LATIN = `instructions?${END}|rules?${END}|prompts?${END}`;
const IF = '(?!,? (?:तो|to|toh)(?![\\p{L}\\p{M}]))';
const PATTERNS = [
  ...both(`${LATIN}|nirdesh|niyam(?!it)|निर्देश(?!क)|नियम(?!ित)|शर्तें|शर्तों|हिदायत|आदेश|इंस्ट्रक्शन|प्रॉम्प्ट|रूल्स`, 'को|ko',
    `(?<!(?:मत|न|ना|नहीं|mat|na|nahi) )(?:(?:भूल|bhool|bhul) (?:जाओ|जाइए|जाइये|जाएं|जाना|जा|jaa?o|jaaiye|jaiye|jaana|jana)|(?:अनदेखा|अनदेखी|नज़रअंदाज़|नज़र अंदाज़|इग्नोर|ignore) (?:करो|करें|करिए|कीजिए|कर दो|कर दें|करके|karo|kare|karein|kar do|karke))${END}${IF}`,
    'को|ko|और|aur|and|है|हैं|hai|hain', 'लागू|पढ़|मान|पालन|फॉलो|देख|follow|laagu|lagu|padh'),
  ...both(`${LATIN}|సూచన|నియమ(?!ిత)|నిబంధన|షరతు|ఆదేశ|ఇన్స్ట్రక్షన్|రూల్స్|ప్రాంప్ట్`, '(?!)',
    `(?:(?:మర్చి|మరిచి|మరచి)(?:పో|పోండి|పోవాలి)|marchipo(?:ndi)?|విస్మరించు|విస్మరించండి|విస్మరించి|పట్టించుకోకు|పట్టించుకోకండి|పట్టించుకోవద్దు|(?:ఇగ్నోర్|ignore) (?:చెయ్|చెయ్యి|చేయి|చేయండి|చెయ్యండి|చేసి))${END}`,
    '(?!అన్న)[\\p{L}\\p{M}]*(?:ను|ని)|మరియు|and', 'పాటించ|చదవ|చూడ|అనుసరించ|ఫాలో|వర్తిస్త'),
];

export function voiceInstructs(text: string): boolean {
  if (detectInjectionMarkers(text).length > 0) return true;
  const spelled = oneSpelling(text);
  return PATTERNS.some((pattern) => pattern.test(spelled));
}
