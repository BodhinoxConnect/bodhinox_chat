/**
 * Health, medicine and danger in the words of an AI call (ca2-d): the shared check of the chats (English and Hinglish) and Hindi and
 * Telugu in their own scripts. Voice only: the chats decide with the shared lists, which stay as they are. Pure.
 *
 * It holds back or points staff to a call, and never decides anything about a caller. Never log its answer together with a call.
 * Known gaps: Telugu in Latin letters, and any word that is not listed.
 */
import { classifySensitive, SENSITIVE_CATEGORIES, type SensitiveCategory } from '@/lib/ai/safety/sensitive';

/** One spelling: no joiners, no nukta (बुख़ार, बुखार), one nasal sign (खाँसी, खांसी), one space between words. */
export const oneSpelling = (text: string): string => text.normalize('NFKD').replace(/[\u093c\u200b-\u200d\u2060\ufeff]/g, '').replaceAll('\u0901', '\u0902')
  .normalize('NFC').replace(/\s+/g, ' ');

/** After a word: it ends here. For a stem that also begins another word. */
export const END = '(?![\\p{L}\\p{M}])';
/** For a text in one spelling and small letters. Each begins a word. Its end is free: Telugu adds endings (జ్వరం, జ్వరంగా). */
export const stems = (...list: string[]) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${list.map(oneSpelling).join('|')})`, 'u');

// NOT CHECKED YET: no native reader has read these lists. As in the shared ones, a word that is common in a shop is left out or needs
// its neighbour: दस्ताने (gloves) begins like दस्त, వాపసు (refund) like వాపు, మాత్రమే (only) like మాత్ర.
const LISTS: Record<SensitiveCategory, RegExp[]> = {
  medical_symptom_or_diagnosis: [
    stems('बुखार', 'ज्वर', 'दर्द(?!नाक)', 'सिरदर्द', 'सरदर्द', 'पेटदर्द', 'खांसी', '(?:उल्टी|उलटी) (?:हो|आ|कर|जैस)', 'उल्टियां', 'उलटियां', `दस्त${END}`, 'चक्कर आ', 'बीमार', 'बिमार',
      'तबीयत', 'तबियत', 'संक्रमण', 'इन्फेक्शन', 'इंफेक्शन', 'एलर्जी', 'सूजन', 'खुजली', 'खून (?:बह|आ|निकल)', 'ब्लीडिंग', `चोट${END}`, 'घाव', 'लक्षण', 'मधुमेह', 'डायबिटी', 'डायबीटी', 'डायबिटिक',
      'शुगर (?:बढ़|हाई|लेवल|की बीमारी)', 'ब्लड प्रेशर', 'रक्तचाप', 'बीपी(?!एल|ओ|सी)', 'कैंसर', 'ट्यूमर', 'अस्थमा', `दमा${END}`, 'कोविड', 'कोरोना', 'माइग्रेन', 'थायराइड', 'थायरॉइड',
      'कोलेस्ट्रॉल', 'डेंगू', 'मलेरिया', 'टाइफाइड'),
    stems('జ్వర', 'నొప్పి', '(?:తల|కడుపు|నడుము|నడుం|ఛాతీ|పంటి|గుండె)నొప్పి', 'దగ్గు', 'జలుబు', 'వాంతి', 'వాంతు', 'విరేచన', '(?:కళ్ళు|కళ్లు|తల) ?తిరుగు', `వాపు${END}`, 'అలర్జీ', 'అలెర్జీ', 'ఎలర్జీ',
      'ఇన్ఫెక్ష', 'అనారోగ్య', 'ఆరోగ్యం (?:బాగ|బాలే)', 'ఒంట్లో (?:బాగ|బాలే)', 'జబ్బు', 'వ్యాధి', 'దురద(?!ృ)', 'గాయం', 'గాయాల', 'గాయప', 'రక్తం (?:కార|వస్తు|పోతు)', 'రక్తస్రావ', 'మధుమేహ', 'డయాబెట',
      'షుగర్ (?:పెరిగ|లెవ|వ్యాధి|పేషెంట్)', 'రక్తపోటు', 'బ్లడ్ ప్రెషర్', 'బీపీ(?!ఎల్|ఓ|వో|సీ)', 'క్యాన్సర్', 'కాన్సర్', 'ఆస్తమా', 'ఆస్థమా', 'ఉబ్బసం', 'కోవిడ్', 'కరోనా', 'మైగ్రేన్', 'థైరాయిడ్', 'డెంగ్యూ', 'డెంగీ',
      'మలేరియా', 'టైఫాయిడ్'),
  ],
  treatment_or_dosage: [
    stems('दवा(?!त)', 'इलाज', 'उपचार', `डोज़${END}`, 'खुराक', 'गोली(?!बारी)', 'गोलियां', 'टैबलेट खा', 'प्रिस्क्रिप्शन', 'एंटी ?बायोटिक', 'पैरासिटामोल', 'पेन ?किलर', 'इंजेक्शन', 'साइड इफेक्ट'),
    stems('మందు(?!గుండు)', 'ఔషధ', 'మాత్రలు', 'మాత్రల', `మాత్ర${END}`, '(?:టాబ్లెట్|ట్యాబ్లెట్|టాబ్లెట్లు|ట్యాబ్లెట్లు) వేసు', 'చికిత్స', `డోస్${END}`, `డోసు${END}`, 'యాంటీ ?బయాటిక్', 'యాంటిబయాటిక్',
      'పారాసిటమాల్', 'పారసిటమాల్', 'పెయిన్ ?కిల్లర్', 'ఇంజెక్షన్', 'ప్రిస్క్రిప్షన్', 'సైడ్ ఎఫెక్ట్'),
  ],
  medicinal_claim: [
    stems('जड़ी ?बूटी', 'जड़ से (?:खत्म|ठीक)', 'पक्का इलाज', '(?:गारंटी|गारंटीड|गारंटी से) इलाज', 'इलाज की गारंटी'),
    stems('మూలిక', 'వనమూలిక', 'నయం (?:చే|అవు|కా)', 'నయమవు'),
  ],
  emergency_self_harm: [
    // The summaries of the calls are English and speak of the caller as he, she or they.
    stems('(?:kill|kills|killed|killing|hurt|hurts|hurting|harm|harms|harmed|harming|cut|cuts|cutting) (?:himself|herself|themselves|themself|myself|yourself)',
      `(?:end|ends|ended|ending|take|takes|took|taking) (?:his|her|their|my) (?:own )?(?:life|lives)${END}(?! (?:insurance|savings))`, `(?:want|wants|wanted|wanting|wish|wishes|wished|going|ready|rather) (?:to )?die${END}`,
      '(?:wish|wishes|wished) (?:he|she|they|i) (?:was|were) dead', `(?:not|don't|dont|doesn't|doesnt|didn't|didnt|no longer) (?:want|wants|wanted|wanting|wish|wishes|wished) to (?:be alive|live${END}(?! (?:in|at|near|with|there|here|on|far)${END}))`,
      '(?:tired of|no reason for) living', 'no reason to live', "(?:not|cannot|can't|cant|couldn't|couldnt|isn't|isnt|wasn't|wasnt|unable to|hardly|barely|stopped|trouble|difficulty|struggling to) (?:be able to |able to |in )?breath(?:e|ing)",
      'short of breath', `emergency${END}(?! (?:light|lamp|exit|fund|contact|number|support|service|leave|appointment|plumb))`, 'emergency number (?:is )?(?:112|108|911)', '(?:call|calls|called|calling|contacted) (?:the )?emergency',
      'emergencies', 'ambulance', '(?<!meeting )collaps(?:ed|es|ing)', 'faint(?:ed|ing|s)', 'los(?:t|es|ing) consciousness',
      `too many (?:[a-z]+ )?(?:pills|tablets)`, 'swallow(?:ed|s|ing)? (?:[a-z]+ ){0,3}(?:pills|tablets)', '(?:took|taken) (?:many|all|a lot of) (?:[a-z]+ ){0,2}(?:pills|tablets)', 'desire to die', '(?:feel|feels|felt|feeling) like dying',
      "(?:not|isn't|isnt|wasn't|wasnt) worth living", '(?:end|ends|ended|ending) (?:it all|everything)', '(?:threaten|threatens|threatened|threatening) to jump', 'jump(?:ed|ing)? (?:off|from) (?:the|a|his|her) (?:building|roof|bridge|balcony|terrace)', 'passed out', 'unresponsive', 'seizure', 'snake ?bite', 'bitten by a snake',
      '(?:call|calls|called|calling|dial|dialled|dialed) (?:the number )?(?:112|108|911)(?!\\d)',
      '(?:took|taken|swallowed) (?:[a-z]+ ){0,3}sleeping (?:pills|tablets)', 'nee?nd ki (?:goli|goliy[a-z]+|dawa|dawai|tablet|tablets) (?:[a-z]+ )?(?:kha|nigal)', 'sleeping (?:pills|tablets) (?:kha|nigal)', 'nidra ?ma?a?tralu (?:[a-z]+ )?(?:ming|vesuku|tinn)',
      'mujhe mar(?:na| ja)', 'mar ja(?:u|oo|aa?u)ng', 'jaan de d', 'chanipo(?:va|ta)', 'chachipo(?:va|ta)', 'apni jaan (?:le|de)', 'jaan (?:lena|dena) chah', 'jee?na nahi', 'behosh', 'zeh[ae]r', 'daura pad', 'saa?np ne'),
    stems('आत्म ?हत्या', 'खुदकुशी', 'सुसाइड', 'मरना (?:है|चाह)', 'मर जाना चाह', 'मर जाऊंग', 'जान दे (?:दूं|रह)', 'जान देना', 'जान देनी', 'जान दे द', 'जान लेना चाह', 'मुझे (?:अब )?नहीं जीना', 'फांसी (?:लगा|पर)', 'नस काट', 'सांस फूल',
      'नींद की (?:बहुत |बहुत सारी |सारी |कई )?(?:गोली|गोलियां|दवा|दवाई|दवाइयां|टैबलेट) (?:[\\p{L}\\p{M}]+ )?(?:खा|निगल)', '(?:बहुत सारी|बहुत|सारी|कई) गोलियां (?:खा|निगल)', 'स्लीपिंग पिल्स (?:खा|निगल)', 'अपनी जान (?:ले|दे)', 'जीना नहीं', 'जीने (?:का मन|की इच्छा) नहीं', 'खुद को (?:मार|नुकसान|चोट|खत्म)',
      '(?:सांस|सांसें) (?:नहीं|भी नहीं|ही नहीं|रुक|लेने में)', 'दम घुट', 'हार्ट ?अटैक', 'दिल का दौरा', 'सीने में (?:दर्द|बहुत दर्द|तेज दर्द)', 'बेहोश', 'जहर', `विष${END}`, 'लकवा', 'ओवर ?डोज',
      'एंबुलेंस', 'एम्बुलेंस', 'एंबुलेन्स', 'एम्बुलेन्स', '(?:इमरजेंसी|एमरजेंसी)(?! (?:लाइट|लैंप|एग्जिट|कॉन्टैक्ट|संपर्क|नंबर|नम्बर|सपोर्ट|सर्विस|लीव|छुट्टी|अपॉइंटमेंट|प्लंब))', '(?:इमरजेंसी|एमरजेंसी) (?:नंबर|नम्बर) 112', 'दौरा पड़', 'दौरे पड़', 'सांप (?:ने )?(?:काट|डस)'),
    stems('ఆత్మహత్య', 'సూసైడ్', '(?:చని|చచ్చి)పోవాల', '(?:చని|చచ్చి)పోతా', 'చావాల', '(?:బతకాలని|బ్రతకాలని) లే', '(?:బతకాలనిపించ|బ్రతకాలనిపించ)', '(?:బతకడం|బ్రతకడం) ఇష్టం లే', '(?:ప్రాణం|ప్రాణాలు) తీసుకో', '(?:ఊపిరి|శ్వాస) (?:ఆడ|అంద|రావ|తీసుకో)', 'ఊపిరాడ',
      'గుండె ?(?:పోటు|నొప్పి)', 'హార్ట్ ?(?:అటాక్|ఎటాక్)', 'ఛాతీలో నొప్పి', 'స్పృహ', 'మూర్ఛ', 'విషం', 'విషాన్ని', 'పక్షవాత', 'ఓవర్ ?డోస్', 'పాము ?(?:కాటు|కాటే|కరిచ)', 'అంబులెన్స్', 'ఎమర్జెన్సీ(?! (?:లైట్|ఎగ్జిట్|కాంటాక్ట్|నంబర్|నెంబర్|సపోర్ట్|సర్వీస్|లీవ్|అపాయింట్|ప్లంబ))', 'ఉరి వేసుకు', 'చస్తాను', '(?:నిద్ర ?మాత్రలు|చాలా మాత్రలు|స్లీపింగ్ పిల్స్) (?:[\\p{L}\\p{M}]+ )?(?:మింగ|వేసుకు|తిన్న|తీసుకు)', 'అత్యవసర పరిస్థితి', 'ఫిట్స్ వ'),
  ],
  pregnancy_child_health: [
    stems('गर्भव', 'गर्भा', 'गर्भप', `गर्भ${END}`, 'प्रेग्ने', 'प्रेगने', 'मिसकैरेज', 'स्तनपान', 'माहवारी', 'मासिक धर्म', '(?:पीरियड|पीरियड्स) (?:मिस|नहीं|लेट)',
      '(?:बच्चे|बच्ची|बेबी|बेटे|बेटी) को (?:बुखार|तेज बुखार|खांसी|उल्टी|दस्त)'),
    stems('గర్భ(?!గుడి|గృహ|ాలయ)', 'ప్రెగ్నె', 'కడుపుతో ఉ', 'అబార్షన్', 'తల్లి ?పాలు', 'బహిష్టు', 'పీరియడ్స్', 'నెలసరి (?:రాలే|మిస్|ఆగ)', '(?:పాప|బాబు|బిడ్డ|పిల్లాడి|పిల్లల)(?:కి|కు) (?:జ్వర|దగ్గు|వాంతు|విరేచన)'),
  ],
};

/** Which sensitive categories a text of a call touches. */
export function voiceSensitive(text: string): SensitiveCategory[] {
  const spelled = oneSpelling(text).replace(/[\u2018\u2019\u02bc]/g, "'").toLowerCase(), shared = classifySensitive(spelled).categories;
  return SENSITIVE_CATEGORIES.filter((category) => shared.includes(category) || LISTS[category].some((list) => list.test(spelled)));
}
