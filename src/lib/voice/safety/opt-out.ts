/**
 * "Stop calling me", said in a call (ca3-d1): English, Hinglish, Hindi and Telugu in its own script. Pure, and linear in the length of the text.
 *
 * The second way to hear it, beside the agent's own tool. So it takes only a clear wish for good and leaves every doubt to the agent: "not now",
 * "I will call you", a condition, a question, and what somebody else said. A false hit costs the business a number; an admin can take it out.
 * Give it the caller's words only. Never log its answer together with a call.
 * Known gaps: Telugu in Latin letters, Latin and Devanagari mixed inside one phrase, and a wish in the middle of a long sentence without commas.
 */
import { END, oneSpelling } from './sensitive';

const START = '(?<![\\p{L}\\p{M}\\p{N}])';
const any = (...list: string[]) => `(?:${list.map(oneSpelling).join('|')})`;
/** Whole words, anywhere in a text. */
const words = (...list: string[]) => new RegExp(`${START}${any(...list)}${END}`, 'u');
/** What may follow a wish: nothing, a comma or one of these words. "Stop calling me at night" and "stop calling me sir" are other wishes. */
const followedBy = (...list: string[]) => new RegExp(`^(?:$| ?[.!?,;:")]| ${any(...list)}${END})`, 'u');

interface Rule {
  said: RegExp;
  after: RegExp;
  /** English only: what stands right before it, so "they stop calling me" and "you never call me any more" are none. */
  before?: RegExp;
}
const rule = (said: string[], after: RegExp, before?: RegExp): Rule => ({ said: new RegExp(`${START}${any(...said)}${END}`, 'gu'), after, before });

// ---------------------------------------------------------------------------------------------------------------- English
const ME = '(?:me|us|(?:on )?(?:this|my) number|here)';
const CALL = '(?:call|phone|ring|contact)';
const AGAIN = '(?:again(?! and again)|any ?more|ever(?: again)?)';
const NOT = '(?:do not|dont)';
const LIST = '(?:your |the )?(?:(?:call|calling|phone|contact|marketing|customer) )?(?:list|lists|database|system|records)';
const EN_BEFORE = new RegExp(`(?:^|[.!?,;:]|${START}(?:please|pls|plz|kindly|just|now|and|so|but|because|ok|okay|no|yes|hey|hello|hi|sir|madam|maam|from (?:now|today)(?: on| onwards)?`
  + '|(?:i|im|ive)(?: [a-z]+){0,2} (?:said|told|telling|saying)(?: you)?(?: people| guys| all)?(?: already|(?: [a-z]+){1,3} times)?'
  + '|(?:can|could|would|will|should|must) you(?: people| guys| all)?|you(?: people| guys| all)? (?:must|should)|not interested(?: at all)?'
  + '|(?:you|your)(?: [a-z]+){0,2} to)) ?$', 'u');
const EN_AFTER = ['please', 'pls', 'plz', 'ok', 'okay', 'thanks', 'thank you', 'forever', 'for ever', 'at all', 'permanently', 'completely', 'immediately', 'from now on', 'from today'];
const EN_WISH = followedBy(...EN_AFTER, AGAIN, 'and', 'or', 'because', 'i', 'im');

// NOT CHECKED YET: no native reader has read the Hindi and Telugu lists. "Phone" is left out where it can be the thing in a shop.
// --------------------------------------------------------------------------------------------------------------- Hinglish
const HL_ME = '(?:mujhe|mujhko|mereko|mere ko|hame|hamein|hume|humein|humko|(?:mere|is) number (?:par|pe))';
const HL_CALL = '(?:calls?|phone|fone|contact)';
const HL_AGAIN = '(?:dobara|dubara|dobaara|phir se|phirse|fir se|phir kabhi|kabhi(?: bhi)?|aage se|aaj ke baad|ab se|aainda|ainda)';
const HL_DONT = '(?:(?:mat|na) (?:karna|karo|kariye|kariyega|kijiye|kijiyega|karein|karen)|(?:nahi|nahin) (?:karo|kariye|kariyega|kijiye|kijiyega|karein|karen))';
const HL_DO = '(?:karo|kar do|kar dena|kar dijiye|kar dijie|kijiye|kariye|karein|karen|kar dein)';
const HL_AFTER = ['please', 'plz', 'pls', 'ji', '(?:bhai|bhaiya|sir|madam)(?! ko)', 'yaar', 'ok', 'okay', 'theek', 'thik', 'thanks', 'thank you', 'dhanyavad', 'samjhe'];
// ------------------------------------------------------------------------------------------------------------------ Hindi
const HI_ME = '(?:मुझे|मुझको|मेरे को|हमें|हमको|(?:मेरे|इस) (?:नंबर|नम्बर) पर)';
const HI_CALL = '(?:कॉल|कॉल्स|फोन)';
const HI_AGAIN = '(?:दोबारा|दुबारा|फिर से|फिर कभी|कभी(?: भी)?|आगे से|आज के बाद|अब से|आइंदा|आईंदा)';
const HI_DONT = '(?:(?:मत|ना|न) (?:करना|करो|करिए|करिएगा|करियेगा|कीजिए|कीजिये|कीजिएगा|कीजियेगा|करें)|नहीं (?:करो|करिए|कीजिए|कीजिये|कीजिएगा|करें))';
const HI_DO = '(?:करो|कर दो|कर देना|कर दीजिए|कर दीजिये|कीजिए|कीजिये|करिए|करें|कर दें)';
const HI_AFTER = ['प्लीज', 'जी', '(?:भाई|सर|मैडम)(?! को)', 'ओके', 'ठीक', 'धन्यवाद', 'थैंक', 'समझे'];
// ----------------------------------------------------------------------------------------------------------------- Telugu
const TE_NUMBER = '(?:నంబర్|నెంబర్|నంబరు|నెంబరు)';
const TE_ME = `(?:నాకు|మాకు|(?:నా|ఈ) ${TE_NUMBER} ?కి)`;
const TE_CALL = '(?:కాల్|కాల్స్|ఫోన్)';
const TE_AGAIN = '(?:(?<!మళ్ళీ |మళ్లీ )(?:మళ్ళీ|మళ్లీ)|ఇంకెప్పుడూ|ఇంకెప్పుడు|ఎప్పుడూ|ఎప్పటికీ|ఇక|ఇకపై|ఇకమీదట|ఇక మీదట|ఇక నుంచి|ఇకనుంచి|ఇంకోసారి|మరోసారి)';
const TE_DONT = '(?:చేయ|చెయ్య)(?:కండి|కు|కూడదు|ొద్దు|వద్దు|ద్దు)';
const TE_AFTER = ['ప్లీజ్', 'అండి', '(?:సార్|సర్|మేడం)(?! కి)', 'దయచేసి', 'ఓకే', 'సరే', 'థాంక్స్', 'థాంక్యూ', 'ధన్యవాదాలు', 'అని (?:మీకు )?(?:చెప్పాను|చెప్పా|చెప్తున్నాను|చెప్తున్నా|చెబుతున్నాను)'];

const RULES: Rule[] = [
  rule([`stop (?:calling|phoning|ringing|contacting)(?: ${ME})?`, 'stop (?:all )?(?:these|the|your|all)(?: phone| sales| marketing)? calls',
    `never(?: ever)? ${CALL} ${ME}`,
    `(?:i|we) (?:really )?${NOT} want (?:to (?:receive|get) )?(?:(?:any|more|any more|your|these|such|phone|sales|marketing) ){0,3}calls(?: from you)?`,
    `(?:i|we) (?:really )?${NOT} want you to ${CALL} ${ME} ${AGAIN}`, 'no more (?:phone |sales |marketing )?calls(?: from you)?',
    '(?:unsubscribe me from|opt me out of) (?:your |these |all |the )?calls', '(?:remove|take) me (?:off|from|out of) (?:your|the) (?:call|calling|phone) list',
    '(?:put|add) (?:me|my number|this number) (?:on|in|to) (?:your |the )?(?:do not call|dnd|do not disturb)(?: list| registry)?'], EN_WISH, EN_BEFORE),
  // Here "sir" is only a form of address: "do not call me again sir".
  rule([`(?:never(?: ever)?|${NOT}(?: you)?(?: ever)?) ${CALL}(?: ${ME})? ${AGAIN}`], followedBy(...EN_AFTER, AGAIN, 'and', 'or', 'because', 'i', 'im', 'sir', 'madam', 'maam'), EN_BEFORE),
  rule([`(?:remove|delete|erase) my (?:phone |mobile |contact )?number(?: from ${LIST})?`, `take my (?:phone |mobile |contact )?number (?:off|out of|from) ${LIST}`],
    followedBy(...EN_AFTER, `and (?:stop|never|${NOT})`), EN_BEFORE),
  rule([`${HL_AGAIN} (?:${HL_ME} )?${HL_CALL} ${HL_DONT}`, `${HL_CALL} ${HL_DONT} ${HL_AGAIN}`, `${HL_CALL} karna (?:band|bandh) ${HL_DO}`, `calls (?:band|bandh) ${HL_DO}`,
    '(?:aapke|aap ke|aapki|tumhare|aise|ye|yeh|koi|aur) calls? (?:nahi|nahin) chahiye'], followedBy(...HL_AFTER, HL_AGAIN, HL_ME, 'aur', 'main', 'warna', 'varna')),
  rule([`mera (?:phone |mobile )?number (?:(?:(?:apni|apne|aapki|aap ki|aapke|is|call|calling) )?(?:list|database|system|records?) (?:se|me se|mein se) )?`
    + `(?:(?:hata|nikal|nikaal|mita) (?:do|dena|dijiye|dijie|dein)|(?:delete|remove) ${HL_DO})`], followedBy(...HL_AFTER)),
  rule([`${HI_AGAIN} (?:${HI_ME} )?${HI_CALL} ${HI_DONT}`, `${HI_CALL} ${HI_DONT} ${HI_AGAIN}`, `${HI_CALL} करना (?:बंद|बन्द) ${HI_DO}`, `कॉल्स (?:बंद|बन्द) ${HI_DO}`,
    '(?:आपके|आपकी|आपका|ऐसे|ये|कोई|और) (?:कॉल|कॉल्स) नहीं चाहिए', 'स्टॉप कॉलिंग(?: मी)?', '(?:डोंट|डोन्ट|नेवर) कॉल (?:मी |अस )?(?:अगेन|एनीमोर)'], followedBy(...HI_AFTER, HI_AGAIN, HI_ME, 'और', 'मैं', 'वरना')),
  rule([`मेरा (?:फोन |मोबाइल )?(?:नंबर|नम्बर) (?:(?:(?:अपनी|अपने|आपकी|आपके|इस|कॉल|कॉलिंग) )?(?:लिस्ट|सूची|डेटाबेस|सिस्टम|रिकॉर्ड) (?:से|में से) )?`
    + `(?:(?:हटा|निकाल|मिटा) (?:दो|देना|दीजिए|दीजिये|दें)|(?:डिलीट|रिमूव) ${HI_DO})`], followedBy(...HI_AFTER)),
  rule([`${TE_AGAIN} (?:${TE_ME} )?${TE_CALL} ${TE_DONT}`, `${TE_CALL} (?:చేయడం|చెయ్యడం|చేయటం) (?:ఆపండి|ఆపేయండి|ఆపెయ్యండి|ఆపు|మానేయండి|మానెయ్యండి|మానండి)`,
    `మీ (?:కాల్|కాల్స్) (?:${TE_ME} )?(?:వద్దు|అవసరం లేదు|అక్కర్లేదు)`, 'స్టాప్ కాలింగ్(?: మీ)?'], followedBy(...TE_AFTER, TE_ME, 'నేను')),
  rule([`నా (?:ఫోన్ |మొబైల్ )?${TE_NUMBER}(?:ని|ను)? (?:(?:మీ )?(?:లిస్ట్|లిస్టు|జాబితా|డేటాబేస్|సిస్టమ్)(?: నుంచి| నుండి| లోంచి|లోంచి|లో నుంచి|లో నుండి) )?`
    + '(?:తీసేయండి|తీసెయ్యండి|తీసివేయండి|తొలగించండి|డిలీట్ (?:చేయండి|చెయ్యండి))'], followedBy(...TE_AFTER)),
];

// --------------------------------------------------------------------------------------------------------- what is no wish
/** "From now on" is taken out before the words of time are looked for. */
const FOR_GOOD = new RegExp(`${START}${any('from (?:now|today)(?: on| onwards)?', 'aaj ke baad', 'आज के बाद')}${END}`, 'gu');
const NOT_NOW = words('today', 'tonight', 'tomorrow', 'this (?:week|month|time)', 'morning', 'afternoon', 'evening', 'night', 'weekend', 'later', 'busy', 'meeting', 'driving', 'sleeping', 'office',
  'abhi', 'aaj', 'kal', 'subah', 'shaam', 'raat', 'dopahar', 'gaadi', 'अभी', 'आज', 'कल', 'सुबह', 'शाम', 'रात', 'दोपहर', 'मीटिंग', 'ऑफिस', 'बिजी', 'व्यस्त', 'गाड़ी',
  'ఇప్పుడు', 'ఇప్పుడే', 'ఈరోజు', 'ఈ రోజు', 'రేపు', 'ఉదయం', 'సాయంత్రం', 'రాత్రి', 'మధ్యాహ్నం', 'మీటింగ్(?:లో)?', 'ఆఫీస్(?:లో)?', 'బిజీ(?:గా)?', 'డ్రైవింగ్');
/** A day of the week or an hour, also before the last comma: "on Mondays, don't call me again". But "you call me every Monday, stop calling me" is a wish. */
const DAY_OR_HOUR = words('(?:sun|mon|tues|wednes|thurs|fri|satur|week)days?', '(?:som|mangal|budh|guru|veer|vir|brihaspati|shukra?|shani|ravi|it)[vw]aa?r', 'baje',
  '(?:at|before|after|until|till|between) (?:[0-9]{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|lunch|dinner)', '(?:is|us) (?:time|samay|waqt)',
  '(?:सोम|मंगल|बुध|गुरु|गुरू|वीर|बृहस्पति|शुक्र|शनि|रवि|इत)वार', 'संडे', 'मंडे', 'ट्यूजडे', 'वेडनेसडे', 'थर्सडे', 'फ्राइडे', 'फ्राईडे', 'सैटरडे', 'बजे', '(?:इस|उस) (?:समय|टाइम|वक्त)',
  '(?:ఆది|సోమ|మంగళ|బుధ|గురు|శుక్ర|శని)వార(?:ం|ంనాడు|ాలు|ాల్లో|ాలలో)', 'సండే', 'మండే', 'ట్యూస్డే', 'వెడ్నెస్డే', 'థర్స్డే', 'ఫ్రైడే', 'సాటర్డే', 'గంట(?:ల|లకు|లకి|లలోపు|లలో|ల్లో|లోపు|కి|కు)', 'సమయంలో', 'టైమ్లో', 'టైంలో');
const CALLS = words('calls?', 'called', 'calling', 'phoned?', 'कॉल', 'फोन', 'కాల్', 'ఫోన్');
/** In the same clause: before, after or during something, or for some time. "Aaj ke baad", "is call ke baad", "is se pehle" and "ab tak" set no limit. */
const TIME_LIMIT = words('(?<!is )se pehle', '(?<!(?:is|ab|is call) )ke baad', '(?<!इस )से पहले', '(?<!(?:इस|अब|इस कॉल) )के बाद', '(?<!(?:ఇక|ఇంతకు) )ముందు(?! కూడా)', 'లోపు', '(?<!దీని )తర్వాత',
  '(?<!ab )tak', '(?<!अब )तक', '(?:is|agle) (?:hafte|mahine)', '(?:इस|अगले) (?:हफ्ते|महीने)', 'next (?:week|month)', '(?:ఈ|వచ్చే) వారం', 'ke time', 'के टाइम', '(?:lunch|dinner) time', 'గంటలు', 'నిమిషాలు');
/** After it only: "now stop calling me" is a wish. */
const NOW = words('now');
/** Before it in the sentence, or after it: only under a condition. */
const CONDITION = words('if', 'unless', 'until', 'till', 'when', 'whenever', 'once', 'agar', 'jab', 'jab tak', 'अगर', 'यदि', 'जब', '(?!అయితే)[\\p{L}\\p{M}]{2,20}తే');
/** Before it, back to the last comma: a question about it, or the opposite. */
const TURNED = words('why', 'how', 'what', 'who', 'did', 'didnt', 'does', 'doesnt', 'dont', 'not(?! interested)', 'never', 'cannot', 'cant', 'wont', 'without', 'you (?:really |just )?(?:want|wanted|wish|going|able|used|plan|planning)', 'kyu', 'kyun', 'kyon', 'kya', 'kaise',
  'क्यों', 'क्या', 'कैसे', 'ఎందుకు', 'ఎలా');
/** Somewhere in the turn: the caller will phone, asks for a call, or changes the number. */
const STAYS = words('(?:ill|i (?:will|shall|can|would))(?: (?!never)[a-z]+)? (?:call|ring|phone|contact) (?:you|u|back|later|when|if|again|myself)',
  '(?:call|phone|ring) (?:me|us) (?:back )?(?:tomorrow|later|next|after)', '(?:new|another|other|different|alternate|naya|dusra|doosra) (?:phone |mobile )?number',
  '(?:number|नंबर|नम्बर) (?:badal|change|बदल|चेंज)', '(?:ka|का) (?:number|नंबर|नम्बर) (?:daal|dal|likh|use|add|save|note|डाल|लिख|सेव|नोट)',
  '(?<!(?:not|dont|never|to) )(?:use|add|save|note) (?!(?:my|this)(?: phone| mobile)? number)(?:[a-z]+ ){1,3}number', `${TE_NUMBER} (?:మారింది|మారిపోయింది|మార్చండి)`,
  '(?:call|phone) (?:karunga|karungi|karenge|kar lunga|kar lungi|kar lenge|kar dunga|kar dungi)', 'kal (?:[a-z]+ ){0,2}(?:call|phone) (?:karna|karo|kijiye|kariye|karein|karen)',
  '(?:कॉल|फोन) (?:करूंगा|करूंगी|करेंगे|कर लूंगा|कर लूंगी|कर लेंगे|कर दूंगा|कर दूंगी)', 'कल (?:[\\p{L}\\p{M}]+ ){0,2}(?:कॉल|फोन) (?:करना|करो|कीजिए|कीजिये|करिए|करें)', '(?:नया|दूसरा) (?:नंबर|नम्बर)',
  '(?:కాల్|ఫోన్) (?:చేస్తాను|చేస్తా|చేస్తాం)', 'రేపు (?:[\\p{L}\\p{M}]+ ){0,2}(?:కాల్|ఫోన్) (?:చేయండి|చెయ్యండి)', `(?:కొత్త|వేరే) ${TE_NUMBER}`);

/** The same, when the turn speaks of a number: "I don't need another one" may be a loan. */
const OTHER_ONE = words('(?:a|my|the) (?:new|another|other|different) one', 'another one');

// Somebody else's words: a word of saying without "I" or "you", or with a third person. "I told you" and "tell your team" are the caller's own.
const SAID = any('sa(?:id|ys?|ying)', 'told', 'tell(?:s|ing)?', 'ask(?:s|ed|ing)?', 'shout(?:s|ed|ing)?', 'scream(?:s|ed|ing)?', 'yell(?:s|ed|ing)?', 'wrote', 'writes', 'texted', 'replied',
  'bol(?:a|i|e|ta|ti|te|ke|kar)?', 'kaha', 'keh(?:ta|ti|te)?', 'bataya', 'कहा', 'कह', 'कहता', 'कहती', 'कहते', 'बोल', 'बोला', 'बोली', 'बोले', 'बोलता', 'बोलती', 'बताया',
  'అన్నాడు', 'అన్నారు', 'అంది', 'చెప్పాడు', 'చెప్పింది', 'చెప్పారు', 'చెప్పాను', 'చెప్పా');
const SAYS = new RegExp(`${START}${SAID}${END}`, 'u');
const OWN = words('i', 'im', 'ive', 'we', 'you', 'your', 'maine', 'main', 'humne', 'hamne', 'aapko', 'apko', 'aap logon', 'आप लोगों', 'aapse', 'tumko', 'tumse', 'tumhe', 'मैंने', 'मैं', 'हमने', 'आपको', 'आपसे', 'तुमको', 'तुमसे', 'तुम्हें',
  'నేను', 'మీకు', 'చెప్పాను', 'చెప్పా');
const THIRD = words('he', 'she', 'they', 'him', 'her', 'them', 'his', 'their', 'somebody', 'someone', `(?:my|our|the) [a-z]+ (?:has |had |just |also )?${SAID}`, `${SAID} (?:to )?(?:my|our|the|a|some) [a-z]+`,
  'usne', 'us ne', 'unhone', 'unhonne', 'usko', 'us ko', 'unko', 'usse', 'unse', 'wo', 'woh', 'voh', 'kisi ne', 'kisine', 'isne', 'inhone',
  'उसने', 'उन्होंने', 'उसको', 'उसे', 'उनको', 'उन्हें', 'उससे', 'उनसे', 'वो', 'वह', 'किसी ने', 'इसने', 'इन्होंने',
  'వాడు', 'అతను', 'ఆమె', 'తను', 'వాళ్ళు', 'వాళ్లు', 'వాడికి', 'అతనికి', 'ఆమెకి', 'వాళ్ళకి', 'వాళ్లకి');
/** An errand for somebody else: "driver ko bolo ...". "Apni team ko bolo" is the caller's own wish. */
const ERRAND = '(?:(?<!(?:apni|apne|aapki|aapke|अपनी|अपने|आपकी|आपके) (?:team|staff|company|logon|टीम|स्टाफ|कंपनी|लोगों)) (?:ko|se|को|से) '
  + '(?:bolo|bolna|boliye|kaho|kehna|kahiye|(?:bol|keh|bata) (?:do|dena|dijiye)|batao|बोलो|बोलना|बोलिए|कहो|कहना|कहिए|(?:बोल|कह|बता) (?:दो|देना|दीजिए|दीजिये)|बताओ)'
  + '|(?<!మీ (?:టీమ్|కంపెనీ|స్టాఫ్) ?)(?:కి|కు) (?:చెప్పండి|చెప్పు))';
const SENDS = new RegExp(oneSpelling(ERRAND) + END, 'u');
const PHONE = '(?:phone|mobile|फोन|मोबाइल)';
/** Right before a wish in Hindi or Telugu, the one or the phone not to be called: "usko", "mere bhai ko", "purane number par", "నా భార్యకి". */
const FILLERS = `(?: ${any('aap', 'tum', 'please', 'plz', 'ab', 'kabhi', 'bhi', 'phir', 'आप', 'तुम', 'प्लीज', 'अब', 'कभी', 'भी', 'फिर', 'మీరు', 'దయచేసి', 'ప్లీజ్')}){0,3}[ ,]*$`;
const SOMEBODY = new RegExp(`(?:${START}(?:${any('usko', 'unko', 'usse', 'unse', 'isko', 'inko', 'kisiko', 'sabko', 'use', 'unhe', 'unhen', 'inhe', 'उसे', 'उसको', 'उन्हें', 'उनको', 'इसे', 'इसको', 'इन्हें', 'इनको', 'किसीको', 'सबको')}`
  + `|[\\p{L}\\p{M}\\p{N}]+ (?:ko|को)|${any(`[\\p{L}\\p{M}]+ (?:number|नंबर|नम्बर|${PHONE}) (?:par|pe|पर|पे)`, '(?:landline|लैंडलाइन) (?:par|pe|पर|पे)')})|[\\p{L}\\p{M}] ?(?:కి|(?<!చేయ|చెయ్య)కు))${FILLERS}`, 'u');
/** The same, but the caller: "mere ko", "is number ko", "mere phone par", "mujhe phone par", "నా నంబర్ కి". */
const MYSELF = new RegExp(`(?:${START}${any('(?:mere|mujh|ham|hum|hamare|humare|मेरे|मुझ|हम|हमारे) (?:ko|को)',   `(?:mere|is|iss|hamare|humare|मेरे|इस|हमारे) (?:(?:${PHONE} )?(?:number|नंबर|नम्बर) (?:ko|को|par|pe|पर|पे)|${PHONE} (?:par|pe|पर|पे))`, `(?:${HL_ME}|${HI_ME}) ${PHONE} (?:par|pe|पर|पे)`,
  'నాకు', 'మాకు', `(?:నా|ఈ|మా) (?:(?:ఫోన్ |మొబైల్ )?${TE_NUMBER}|ఫోన్|మొబైల్) ?(?:కి|కు)`)}|^${any('(?:number|नंबर|नम्बर) (?:ko|को)', `${TE_NUMBER} ?(?:కి|కు)`)})${FILLERS}`, 'u');
/** "Stop calling me", he said. */
const SAID_AFTER = new RegExp(`^[ ,;:"]*(?:${any('he', 'she', 'they', 'somebody', 'someone', '(?:my|the|his|her) [a-z]+', 'usne', 'unhone', 'उसने', 'उन्होंने', 'అతను', 'ఆమె', 'వాళ్ళు')} (?:[\\p{L}\\p{M}]+ )?${SAID}`
  + '|అని (?:[\\p{L}\\p{M}]+ )?(?:అన్నాడు|అన్నారు|అంది|చెప్పాడు|చెప్పింది|చెప్పారు)'
  + `|${SAID} ${any('he', 'she', 'they', 'usne', 'unhone', 'उसने', 'उन्होंने')})(?: (?:to )?(?:me|us|him|her|them))? ?(?:$|[,;:"])`, 'u');
/** The end of a sentence, but not in "He told me. Stop calling me." Kept by split(), to know a question. */
const SENTENCE = new RegExp(`(?<!${START}${SAID}(?: (?:me|us|him|her|them|you))?|${oneSpelling(ERRAND)})([.!?\\u0964]+)`, 'u');
/** With a question mark and still a wish: "can you stop calling me?", "stop calling me, okay?" */
const ASKS_FOR_IT = words('(?:can|could|will|would) you');
const TAG = new RegExp(`^(?:[ ,]*${any('okay', 'ok', 'alright', 'please', 'pls', 'plz', 'will you', 'got it', 'understood', 'is that clear', 'do you understand', 'theek hai', 'thik hai', 'samjhe', 'samajh gaye',
  'ठीक है', 'ओके', 'समझे', 'समझ गए', 'ఓకే', 'ఓకేనా', 'సరేనా', 'అర్థమైందా')}${END})+$`, 'u');
/** After it, also in a later sentence: the caller takes it back, meant somebody else or is on the way. */
const TAKEN_BACK = words('no,? wait', 'wait,? no', '(?<!(?:not|dont|never) )please (?:do )?call (?:me|us)', '(?<!you )do call (?:me|us)', 'you can (?:still )?call (?:me|us)',
  '(?<!(?:not|dont|never|you to) )keep (?:it(?! in mind)|my number)', 'i (?:didnt|did not|never) (?:say|said|mean|meant) (?:that|it|this|so)', '(?:just|only|was|im) (?:kidding|joking)', 'never ?mind', 'forget it',
  'i take (?:it|that) back', 'changed my mind', 'actually,? no(?! one)', 'leave it', 'wrong person', 'i was talking to(?! your?)', '(?:im|i am) coming', 'aa rah[ai] h(?:oon|un|u)', 'आ रह[ाी] हूं', 'వస్తున్నాను', 'rehne do', 'mazaa?k', 'nahi,? nahi', 'रहने दो', 'मजाक', 'नहीं,? नहीं', 'ఉంచండి', 'జోక్');

/** How far a wish is judged by the words around it. Bounded, so a long text stays linear. */
const NEAR = 200;

/** Whether the caller asks in this turn, clearly and for good, not to be phoned any more. */
export function callerOptsOut(content: string): boolean {
  const text = oneSpelling(content.toLowerCase().replace(/['`\u2018\u2019\u02bc]/g, '').replace(/[\u201c\u201d\u201e\u00ab\u00bb]/g, '"')
    .replace(/[\u2013\u2014]/g, ', ').replace(/[-\u2010\u2011]/g, ' ')).trim();
  if (STAYS.test(text) || (text.includes('number') && OTHER_ONE.test(text))) return false;
  const parts = text.split(SENTENCE), sentences = parts.filter((_, i) => i % 2 === 0).map((part) => part.trim());
  const takenBack = sentences.reduce((last, sentence, i) => TAKEN_BACK.test(sentence) ? i : last, -1);
  return sentences.some((sentence, i) => i >= takenBack && RULES.some((wish) => {
    for (const match of sentence.matchAll(wish.said)) {
      const end = match.index + match[0].length;
      const before = sentence.slice(Math.max(0, match.index - NEAR), match.index), after = sentence.slice(end, end + NEAR);
      if (!wish.after.test(after) || (wish.before && !wish.before.test(before))) continue;
      const clause = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';'), before.lastIndexOf(':')) + 1);
      const later = after.replace(FOR_GOOD, ''), around = `${clause}|${match[0]}|`.replace(FOR_GOOD, '') + later;
      if (parts[2 * i + 1]?.includes('?') && !ASKS_FOR_IT.test(clause) && !TAG.test(after)) continue;
      const told = CALLS.test(before.slice(0, before.length - clause.length));
      if (TAKEN_BACK.test(after) || DAY_OR_HOUR.test(`${told ? clause : before}|${later}`) || TIME_LIMIT.test(around)) continue;
      if (!wish.before && (SENDS.test(before) || (SOMEBODY.test(before) && !MYSELF.test(before)))) continue;
      if (NOT_NOW.test(around) || NOW.test(later) || CONDITION.test(before) || CONDITION.test(after) || TURNED.test(clause)) continue;
      if (before.trimEnd().endsWith('"') || (SAYS.test(before) && (!OWN.test(before) || THIRD.test(before)))) continue;
      if (SAID_AFTER.test(after) || (!after && SAID_AFTER.test((sentences[i + 1] ?? '').slice(0, NEAR)))) continue;
      return true;
    }
    return false;
  }));
}
