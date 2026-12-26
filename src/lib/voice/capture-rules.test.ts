// ca2-a: what may be believed of a model's reading of a call. Pure rules, no database.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { callbackAt, holdsMask, provenTurns, quoteSupports, readBackAgreed, says, type Turn } from './capture-rules';

const turns = (...lines: string[]): Turn[] => lines.map((line, seq) => ({ seq, speaker: line.startsWith('A:') ? 'agent' : 'caller', content: line.slice(2).trim() }));
const NUMBER = { field_type: 'number' }, DATE = { field_type: 'date' };
const named = (type?: { field_type: string }) => (type === NUMBER ? 'Budget in rupees' : type === DATE ? 'Date of birth' : '');

describe('proof of a captured value', () => {
  it('finds whole words only, whatever the case and spacing, also in Hindi and Telugu', () => {
    expect(says('My name is  Ravi Kumar.', 'ravi kumar')).toBe(true);
    expect(says('Raviteja here', 'Ravi')).toBe(false);
    expect(says('Kravi and Ravi', 'Ravi')).toBe(true);
    expect(says('मेरा नाम रवि है', 'रवि')).toBe(true);
    expect(says('నా పేరు రవి', 'రవి')).toBe(true);
    expect(says('hello', '...')).toBe(false);
  });
  it('finds a whole email address, never a part of one', () => {
    expect(says('it is ravi.kumar@gmail.com', 'kumar@gmail.com')).toBe(false);
    expect(says('it is kumar@gmail.com.au', 'kumar@gmail.com')).toBe(false);
    expect(says('it is kumar@gmail.com', 'kumar')).toBe(false);
    expect(says('it is Kumar@gmail.com, right?', 'kumar@gmail.com')).toBe(true);
    expect(says('mail kumar@gmail.com.', 'mail kumar@gmail.com')).toBe(true);
  });
  it('knows a mask of the redaction, in any case', () => {
    for (const value of ['[code]', 'PIN [Code]', '[PHONE]', '[upi]', '[id]', '[card]', '[ email ]', '［code］']) expect(holdsMask(value, 'x')).toBe(true);
    expect(holdsMask('Phone', 'my number is [phone]')).toBe(true);
    expect(holdsMask('Phone repair', 'I need phone repair')).toBe(false);
  });
  it('drops a value whose quote says nothing, and keeps spelled-out and translated ones', () => {
    for (const quote of ['I', 'Yes', 'haan ji', 'मैं', 'to', 'I am']) expect(quoteSupports(quote, 'Delhi')).toBe(false);
    for (const [quote, value] of [['R A V I', 'Ravi'], ['R A V E E', 'Ravi'], ['రవి', 'Ravi'], ['दिल्ली', 'Delhi'], ['five lakh', '500000'], ['४५', '45'], ['4', '4'], ['I live in Pune', 'Pune']])
      expect(quoteSupports(quote, value), quote).toBe(true);
    expect(quoteSupports('I live here', '-')).toBe(false);
  });
  it('takes a quote only from a caller turn it names', () => {
    const call = turns('C: I am Ravi', 'A: You live in Pune', 'C: yes');
    expect(provenTurns(call, [0], 'I am Ravi')).toEqual([0]);
    expect(provenTurns(call, [2], 'I am Ravi')).toEqual([]);
    expect(provenTurns(call, [1], 'live in Pune')).toEqual([]);
    expect(provenTurns(call, [0, 1, 2], 'I am Suresh')).toEqual([]);
  });
});

describe('read back and agreed', () => {
  const agreed = (value: string, type: { field_type: string } | undefined, ...lines: string[]) => readBackAgreed(turns(...lines), 0, 'name', type, value, named(type));
  it('needs the agent to say the value and the caller to say yes next', () => {
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi, is that right?', 'C: Yes, correct')).toBe(true);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi, sahi hai?', 'C: जी हाँ')).toBe(true);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Thank you', 'C: Yes')).toBe(false);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi, right?', 'C: hmm')).toBe(false);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi, right?')).toBe(false);
  });
  it('a no wins over a yes in the same answer and over an earlier yes', () => {
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi?', 'C: ji nahi')).toBe(false);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi?', 'C: yes', 'A: So Ravi', 'C: no, wrong')).toBe(false);
    expect(agreed('Ravi', undefined, 'C: I am Ravi', 'A: Ravi?', 'C: yes', 'A: Bye Ravi', 'C: bye')).toBe(true);
  });
  it('a read-back before the caller said it does not count', () => {
    expect(readBackAgreed(turns('A: Is this Ravi?', 'C: yes', 'C: I am Ravi'), 2, 'name', undefined, 'Ravi')).toBe(false);
  });
  it('compares numbers and dates by what they mean', () => {
    expect(agreed('500000', NUMBER, 'C: five lakh', 'A: 5,00,000 rupees?', 'C: yes')).toBe(true);
    expect(agreed('500000', NUMBER, 'C: five lakh', 'A: 50,000 rupees?', 'C: yes')).toBe(false);
    expect(agreed('45', NUMBER, 'C: x', 'A: ४५ ?', 'C: haan')).toBe(true);
    expect(agreed('2027-03-15', DATE, 'C: x', 'A: 15 March 2027, correct?', 'C: yes')).toBe(true);
    expect(agreed('2027-03-15', DATE, 'C: x', 'A: 15 March, correct?', 'C: yes')).toBe(false);
    expect(agreed('2027-03-15', DATE, 'C: x', 'A: 15 May 2027, correct?', 'C: yes')).toBe(false);
  });
  it.each([
    ['Thank you Ravi. Shall I book Friday?', 'Yes'],
    ['Your name is Ravi?', 'Please correct it, Rabi'],
    ['Ravi?', "That isn't right"],
    ['Ravi?', "I can't hear you right now"],
    ['Ravi?', 'Yes but with a b, Rabi'],
    ['Ravi ji?', 'haan, kya?'],
  ])('is no agreement: "%s" / "%s"', (agent, caller) => {
    expect(agreed('Ravi', undefined, 'C: I am Rabi', `A: ${agent}`, `C: ${caller}`)).toBe(false);
  });
  it.each([
    ['Ravi?', 'Correct it'], ['Ravi?', 'Is that right'], ['Ravi?', 'Yes?'], ['Ravi?', 'ok'], ['Thank you Ravi.', 'Yes'],
    ['Shall I send it to Ravi right away?', 'Yes'], ['So you are not Ravi, right?', 'Yes'], ['Ravi?', 'Ravi'],
  ])('is in doubt, so no agreement: "%s" / "%s"', (agent, caller) => {
    expect(agreed('Ravi', undefined, 'C: I am Rabi', `A: ${agent}`, `C: ${caller}`)).toBe(false);
  });
  it.each([
    ['So your name is Ravi, is that right?', "Yes, that's right"],
    ['Your name is Ravi?', 'Yes, Ravi'],
    ['Ravi, correct?', 'Correct, thank you'],
    ['आपका नाम रवि है, सही है ना?', 'जी हाँ', 'रवि'],
    ['Aapka naam Ravi hai, sahi hai na?', 'haan ji, sahi hai'],
    ['మీ పేరు రవి, కరెక్టేనా?', 'అవును అండి', 'రవి'],
    ['Mee peru Ravi, kada?', 'avunu andi'],
  ])('is an agreement: "%s" / "%s"', (agent, caller, value = 'Ravi') => {
    expect(agreed(value, undefined, 'C: x', `A: ${agent}`, `C: ${caller}`)).toBe(true);
  });
  it('the answer must be the very next turn, by the caller', () => {
    expect(agreed('Ravi', undefined, 'C: I am Rabi', 'A: Ravi?', 'A: Shall I book Friday?', 'C: Yes')).toBe(false);
    const gap = turns('C: I am Rabi', 'A: Ravi?', 'C: Yes').map((turn) => (turn.seq === 2 ? { ...turn, seq: 3 } : turn));
    expect(readBackAgreed(gap, 0, 'name', undefined, 'Ravi')).toBe(false);
  });
  it('an unclear answer to a later read-back takes an earlier yes away', () => {
    expect(agreed('Ravi', undefined, 'C: I am Rabi', 'A: Ravi?', 'C: yes', 'A: So Ravi?', 'C: with a b')).toBe(false);
  });
  const answered = (field: string, value: string, agent: string) => {
    const type = field === 'custom:n' ? NUMBER : field === 'custom:d' ? DATE : undefined;
    return readBackAgreed(turns('C: x', `A: ${agent}`, 'C: yes'), 0, field, type, value, named(type));
  };
  it.each([
    // The rows of the review.
    ['name', 'Ravi', 'Thank you Ravi, you want to book for Friday, right?'], ['name', 'Ravi', 'Ravi, anything else?'],
    ['name', 'Ravi', 'Is it Ravi or Rabi?'], ['name', 'Ravi', 'Ravi ji, aap Friday ko aana chahte hain, sahi hai?'],
    ['name', 'रवि', 'रवि जी, और कुछ?'], ['name', 'రవి', 'రవి గారు, మీరు శుక్రవారం వస్తారు కదా?'],
    ['city', 'Pune', 'Our office is in Pune, right?'], ['custom:d', '2027-03-15', '15 or 16 March 2027, right?'],
    ['custom:n', '5', '5 laakh, right?'], ['name', 'Ravi', 'Shall I book you with Dr. Ravi?'],
    // The name is only how the agent addresses the caller.
    ['name', 'Ravi', 'Is that right, Ravi?'], ['name', 'Ravi', 'Is that right Ravi?'], ['name', 'Ravi', 'Is that so, Ravi?'],
    ['name', 'Ravi', 'Your city is Pune. Ravi, is that right?'], ['name', 'Ravi', 'Shall I book Friday? Your name is Ravi?'],
    ['name', 'Ravi', 'So Ravi, is that it?'], ['name', 'Ravi', 'Ravi, aap hain?'], ['name', 'रवि', 'रवि, आप हैं?'], ['name', 'రవి', 'రవి, మీరు?'],
    // The agent gives its own name.
    ['name', 'Ravi', 'This is Ravi.'], ['company', 'Sharma Travels', 'This is Sharma Travels.'],
    ['name', 'Ravi', 'Ravi ji, sahi hai?'], ['name', 'Ravi', 'Ravi, theek hai?'],
    // Another matter, in words that are all harmless alone.
    ['name', 'Ravi', 'Is that your email Ravi?'], ['name', 'Ravi', "Is that Ravi's?"], ['city', 'Pune', 'It is in Pune, right?'],
    ['city', 'Pune', 'Is your company in Pune?'], ['custom:d', '2027-03-15', '15 March April 2027, right?'], ['custom:n', '5', '-5, right?'], ['custom:n', '5', '5%, right?'],
    // A no, and a value that is only a question or a small word.
    ['city', 'Pune', "You don't live in Pune, right?"], ['city', 'Pune', 'You live in Pune, no?'], ['city', 'पुणे', 'आप पुणे में न रहते हैं?'],
    ['name', 'What', 'What?'], ['name', 'Kya', 'Kya?'], ['name', 'Right', 'Is that right?'], ['name', 'Name', 'Your name?'],
  ])('is no read-back of %s "%s": "%s"', (field, value, agent) => {
    expect(answered(field, value, agent)).toBe(false);
  });
  it.each([
    ['name', 'Ravi', 'Thank you. Your name is Ravi, right?'], ['name', 'Ravi', "So that's Ravi?"], ['name', 'Ravi', 'Are you Ravi?'],
    ['city', 'Pune', 'You live in Pune, is that correct?'], ['city', 'Pune', 'Pune, right?'], ['company', 'Acme Tools', 'Your company is Acme Tools?'],
    ['email', 'ravi@example.invalid', 'Your email id is ravi@example.invalid, correct?'],
    ['custom:n', '500000', 'Your budget is ₹5,00,000, right?'], ['custom:d', '2027-03-05', '5th March 2027, right?'],
    ['city', 'Pune', 'Aap Pune mein rehte hain, sahi hai?'], ['name', 'Ravi', 'Aapka naam Ravi hai na?'],
    ['city', 'पुणे', 'आप पुणे में रहते हैं, सही है?'], ['custom:d', '2027-03-15', '१५ मार्च 2027, सही है?'],
    ['city', 'పూణే', 'మీ ఊరు పూణే, కదా?'], ['custom:n', '5000', '5000 రూపాయలు, కరెక్టేనా?'], ['name', 'Ravi', 'Mee peru Ravi andi, correctena?'],
  ])('is a read-back of %s "%s": "%s"', (field, value, agent) => {
    expect(answered(field, value, agent)).toBe(true);
  });
  it.each(['Sorry, Rabi', 'No, with a b', 'Actually Rabi', 'Put Rabi instead', 'nahi, Rabi', 'galat hai', 'kaadu, Rabi', 'नहीं', 'కాదు'])('a correction after the yes, "%s", takes it away', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: yes', 'A: I will note that', `C: ${line}`)).toBe(false);
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: yes', `C: ${line}`, 'A: So your name is Ravi?', 'C: yes')).toBe(true);
  });
  it.each(['but with a b, Rabi', 'गलती हो गई', 'కాదండీ, రబీ'])('a second caller turn after the yes, "%s", takes it away', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', `C: ${line}`)).toBe(false);
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'C: Yes, correct')).toBe(true);
  });
  it.each(['galti ho gayi', 'माफ कीजिए', 'kaadandi', 'kadandi', 'లేదండీ'])('"%s" is a correction', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: I will note that', `C: ${line}`)).toBe(false);
  });
  it.each(['रुको', 'रुकिए', 'बदल दो', 'मत लिखो', 'नो', 'ना, रबी', 'వద్దు', 'వద్దండి', 'ఆగండి', 'మార్చండి', 'తప్పండి', 'నో', 'ruko', 'badal do', 'mat likho', 'vaddu', 'aagandi', 'marchandi', 'tappandi'])(
    'a no after the yes, "%s", takes it away, in the same turn, in the next and later', (line) => {
      expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', `C: Yes, ${line}`)).toBe(false);
      expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', `C: ${line}`)).toBe(false);
      expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: I will note that', `C: ${line}`)).toBe(false);
    });
  it.each([
    'Nah, it is Rabi', 'Hold on, Rabi', 'I said Rabi', 'I meant Rabi', 'Correct it to Rabi', 'That can\'t be, it is Rabi', 'That can’t be, it is Rabi', 'Stop', 'Cancel that',
    'अरे ना, रबी', 'एक मिनट। ना, रबी', 'जी ना, रबी', 'Oh. Na, Rabi', 'ना', 'ना ना रबी',
    'रॉन्ग है', 'नॉट रवि', 'चेंज करो', 'ठीक करो', 'सुधार दो', 'हटा दो', 'रहने दो', 'ठहरो', 'नहि', 'नहीँ',
    'కాదమ్మా', 'కాదే', 'లేదే', 'తప్పే', 'తప్పుగా ఉంది', 'తప్పుంది', 'మార్చేయండి', 'మార్చాలండి', 'వద్దులే', 'రాంగ్', 'చేంజ్ చేయండి', 'సరిచేయండి', 'ఆపండి', 'పొరపాటు',
    'theek karo', 'naheen', 'kaadamma', 'marchali', 'oddu',
    'My name is Rabi', 'The name is with a b', 'मेरा नाम रबी', 'నా పేరు రబీ', 'पूरा नाम लिखो', 'My name is Rabi and my company is Acme',
  ])('"%s" some turns after the yes takes it away', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: I will note that.', `C: ${line}`)).toBe(false);
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: I will note that.', 'C: Which days are you open?', 'A: All days.', `C: ${line}`, 'A: Thank you.')).toBe(false);
  });
  it.each([
    'What does the course cost?', 'Can I come on Friday at five?', 'Please book it for tomorrow', 'Is there parking near the shop?', 'I live in Pune', 'My company name is Acme', "My son's name is Asha", 'My number is on the form',
    'Thank you, bye', 'I will come in March', 'मुझे कल आना है', 'फ़ीस कितनी है', 'मेरे बेटे का नाम आशा है', 'कंपनी का नाम आशा ट्रेडर्स है', 'बता दो ना', 'ठीक है ना', 'मतलब कल सुबह', 'नोट कर लीजिए',
    'స్టేషన్ వద్ద ఉంది', 'మీ షాపు వద్దకు వస్తాను', 'ఫీజు ఎంత', 'మార్చి నెలలో వస్తాను', 'ఆగస్టులో వస్తాను', 'తప్పకుండా వస్తాను', 'రేపు వస్తాను కదా', 'మా కంపెనీ పేరు ఆశా', 'repu vastanu kada', 'thank you andi',
  ])('talk about something else, "%s", keeps the yes', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Your name is Ravi, right?', 'C: Yes', 'A: What can I do for you?', `C: ${line}`, 'A: Sure, thank you.', 'C: ok')).toBe(true);
  });
  it.each([
    ['Ravi', 'It should be Rabi'], ['Ravi', 'I am Rabi'], ['Ravi', 'R A B I'], ['Ravi', 'R. A. B. I.'], ['Ravi', 'it is R-A-B-I'], ['Ravi', 'with a, R A B I'], ['Ravi', 'నాది రబీ'], ['Ravi', 'मैं रबी'], ['రవి', 'నాది రబీ'], ['రవి', 'It should be Rabi'], ['रवि', 'मैं रबी हूँ'],
    ['Ravi Kumar', 'Rabi Kumar'], ['Meena', 'I am Neena'], ['Kiran', 'K A R A N'], ['Venkat', 'write Benkat'],
  ])('almost the value, %s and "%s", takes the yes away', (value, line) => {
    expect(agreed(value, undefined, 'C: x', `A: ${value}?`, 'C: Yes', 'A: Anything else?', `C: ${line}`)).toBe(false);
  });
  it.each([
    ['Ravi', 'R A V I'], ['Ravi', 'I am Ravee'], ['Ravi', 'నాది రవి'], ['Ravi', 'मैं रवि'], ['रवि', 'I am Ravi'], ['Mumbai', 'मुंबई से'], ['Ravi', 'I have a rally at five'], ['Ravi', 'the G S T and U P I please'], ['Ravi', 'रात को आऊँगा'], ['Ravi', 'రాను రేపు వస్తా'],
    ['Pune', 'I will come in June, please tune it'], ['Delhi', 'open daily'], ['Latur', 'maybe later'], ['Meena', 'నిన్న వచ్చాను'], ['Sita', 'सीधा जाना है'], ['Pooja', 'मैंने पूछा था'], ['Vijay', 'किस विषय में'], ['Nashik', 'मासिक फ़ीस कितनी है'],
    ['Suman', 'a human please'], ['Nina', 'at nine'], ['Anil', 'open until six'], ['Amit', 'please admit him'], ['Salem', 'the sales team'], ['Karan', 'क्या कारण है'], ['Ram', 'I am at the bus stand'], ['Raj', 'आज आना है'], ['Peter', 'that is better'],
  ])('an ordinary word close to %s, "%s", keeps the yes', (value, line) => {
    expect(agreed(value, undefined, 'C: x', `A: ${value}?`, 'C: Yes', 'A: What can I do for you?', `C: ${line}`)).toBe(true);
  });
  const CLOSINGS = ['No, that is all', "No, that's all, thank you", 'No thank you', 'No, thanks', 'No, nothing else', 'No, nothing more for now', 'नहीं, बस', 'नहीं, बस इतना ही', 'और कुछ नहीं, धन्यवाद', 'जी नहीं, शुक्रिया', 'nahi, bas itna hi',
    'లేదు, అంతే', 'ఇంకేం లేదు', 'లేదండి, థాంక్స్', 'వద్దు, థాంక్యూ', 'inkem ledu, anthe'];
  it.each(CLOSINGS)('"%s" at the end only ends the talk', (line) => {
    for (const asked of ['Anything else?', 'Thank you, Ravi. Anything else?', 'Is there anything else, Ravi?', 'और कुछ?', 'ఇంకేమైనా కావాలా?', 'I have noted that. Is there anything else I can help you with?'])
      expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', `A: ${asked}`, `C: ${line}`, 'A: Goodbye.', 'C: bye'), asked).toBe(true);
    // About the value, or with one word more, the no counts.
    for (const asked of ['Shall I save Ravi?', 'Is that right?', 'Is your name fine?', 'Is it Ravi or something else?', 'Is it Ravi? Anything else?',
      // The agent may mean the value, asks nothing, or reads the value out: any no counts. An offer costs an approval too.
      'Shall I save it?', 'Is that okay?', 'Everything okay?', 'Anything else? Shall I save it?', 'Anything else, or shall I save it?', 'Shall I save it, and do you need anything else?', 'Anything else to change in the name?',
      'I have noted your name as Ravi. Thank you.', 'I have noted your name as Ravi. Anything else?', 'So Ravi. Anything else?', 'I will write R A V I. Anything else?', 'I will save it now.', 'Thank you, Ravi.', 'क्या मैं इसे सेव कर दूँ?', 'దీన్ని సేవ్ చేయాలా?',
      'Would you like a brochure?', 'Shall I send you the brochure?'])
      expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', `A: ${asked}`, `C: ${line}`), asked).toBe(false);
    for (const more of [`${line}, Suresh`, `${line}. Wait`]) expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: Anything else?', `C: ${more}`), more).toBe(false);
  });
  it('"Nothing else" says no no', () => { expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: Anything else, Ravi?', 'C: Nothing else')).toBe(true); });
  const later = (value: string, type: { field_type: string; field_options?: unknown } | undefined, name: string, ...lines: string[]) =>
    readBackAgreed(turns(`C: ${value}`, `A: ${type?.field_type === 'date' ? '15 June 1990' : value}, right?`, 'C: Yes', ...lines), 0, type ? 'custom:x' : 'name', type, value, name);
  const BATCH = { field_type: 'choice', field_options: ['Morning', 'Evening', 'Late night'] };
  it.each([
    ['45', NUMBER, 'Guests', ['54', 'It is 54', 'We are 54 people', 'It is fifty four', '५४', 'యాభై', '45 or 54']],
    ['1990-06-15', DATE, 'Joining', ['16 June 1990', 'It is 16 June 1990', '15 July 1990', '15 May', 'in July', '१६ जून']],
    ['Morning', BATCH, 'Batch', ['Evening', 'Make it Evening', 'evening is better', 'late night please']],
  ] as const)('any other value of the same kind than %s takes the yes away', (value, type, name, lines) => {
    for (const line of lines) for (const asked of ['Ok.', 'What can I do for you?']) expect(later(value, type, name, `A: ${asked}`, `C: ${line}`), line).toBe(false);
  });
  it.each([
    ['45', NUMBER, 'Guests', ['Fine', '45', 'yes, 45', 'one moment', 'Can I pay by card?', 'thank you, bye']],
    ['1990-06-15', DATE, 'Joining', ['Fine', '15 June 1990', 'I may come', '15/6/1990', 'thank you, bye']],
    ['Morning', BATCH, 'Batch', ['Fine', 'yes, Morning', 'What are the fees?', 'thank you, bye']],
  ] as const)('talk without another value keeps the yes to %s', (value, type, name, lines) => {
    for (const line of lines) expect(later(value, type, name, 'A: What can I do for you?', `C: ${line}`), line).toBe(true);
  });
  it.each(['Raghu', 'Raghu please', 'Raghu Kumar', 'It is Raghu', "It's Raghu", 'I am Raghu', 'This is Raghu', 'Mine is Raghu', 'Call me Raghu', 'Call me Raghu, please', 'Please write Raghu', 'One second, it is Raghu', 'ek minute, Raghu',
    'रघु', 'मैं रघु', 'मैं रघु हूँ', 'एक मिनट, रघु', 'రఘు', 'నేను రఘు', 'నాది రఘు', 'main Raghu', 'Noo', 'Nooo, Raghu', 'Naah', 'Oops', 'You got it wrongly', 'Erase that', 'Please correct', 'Please correct my details', 'राँग', 'रांग', 'రాంగ్'])('a new name in short, "%s", takes the yes away', (line) => {
    expect(later('Ravi', undefined, '', 'A: Ok.', `C: ${line}`)).toBe(false);
  });
  it.each(['Call me Raghu', 'I am Raghu', 'It is Raghu', 'मैं रघु हूँ', 'నేను రఘు'])('"%s" takes it away after an open question too', (line) => {
    expect(later('Ravi', undefined, '', 'A: What can I do for you?', `C: ${line}`)).toBe(false);
  });
  it.each(['ok', 'okay thank you', 'Fine', 'Sure, thanks', 'Thank you, bye', 'good night', 'see you tomorrow', 'one second', 'hello', 'Ravi', 'yes, Ravi', 'I am Ravi', 'मैं रवि हूँ', 'ठीक है', 'ठीक है, करो', 'अच्छा, धन्यवाद', 'సరే', 'సరే అండి, థాంక్స్', 'తప్పకుండా వస్తాను',
    'I am waiting', 'I am coming tomorrow', 'I am Fine', 'It is urgent', 'मैं कल आता हूँ', 'నేను రేపు వస్తాను', 'call me later'])('a short answer, "%s", keeps the yes', (line) => {
    expect(later('Ravi', undefined, '', 'A: Ok.', `C: ${line}`)).toBe(true);
  });
  it('a short answer to a question of the agent is about that question', () => {
    for (const [asked, line] of [['Which class is it?', 'Morning, please'], ['Which city do you live in?', 'It is Pune'], ['Please tell me the course.', 'Yoga'], ['Do you want Monday or Tuesday?', 'Monday'], ['What can I do for you?', 'Price list']])
      expect(later('Ravi', undefined, '', `A: ${asked}`, `C: ${line}`), line).toBe(true);
  });
  it('a new value that the agent says again, in whatever form, with a yes takes the old one away', () => {
    for (const [said, again] of [['It is Raghu', 'Sorry, Raghu. Is that right?'], ['Please write Raghu', 'Okay, I have changed it to Raghu.'], ['please write raghu', 'Okay, I have changed it to Raghu.'], ['please write raghu', 'I have it as Raghu now. Right?'], ['please note raghu', 'रघु, सही?']])
      for (const asked of ['Ok.', 'What can I do for you?']) expect(later('Ravi', undefined, '', `A: ${asked}`, `C: ${said}`, `A: ${again}`, 'C: Yes'), again).toBe(false);
    expect(later('1990-06-15', DATE, 'Joining', 'A: Ok.', 'C: It is 16 June 1990', 'A: 16 June 1990, right?', 'C: Yes')).toBe(false);
    expect(later('Ravi', undefined, '', 'A: Which day shall I book?', 'C: Friday', 'A: Okay, I have booked Friday.', 'C: Yes')).toBe(true);
  });
  it.each(['No', 'No, that is wrong', 'No, not that, thank you', 'नहीं', 'నహీ, లేదు', 'లేదు', 'వద్దు', 'No, that is it', 'No, all wrong'])('"%s" is more than an end, or less: it takes the yes away', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: Anything else?', `C: ${line}`)).toBe(false);
  });
  it('a later read-back of the same field with another value takes the yes away', () => {
    const later = (...lines: string[]) => agreed('Ravi', undefined, 'C: x', 'A: Your name is Ravi, right?', 'C: Yes', ...lines);
    for (const line of ['Your name is Rabi, right?', "So that's your name, Rabi?", 'Your name is Ravi Sharma, right?', 'आपका नाम रबी है, सही है?', 'क्या आपका नाम रबी है?', 'మీ పేరు రబీ, కరెక్టేనా?', 'Got it, your name is Rabi. Is that right?'])
      expect(later('A: Fine', 'C: hmm', `A: ${line}`, 'C: ok'), line).toBe(false);
    expect(later('A: Fine', 'C: hmm', 'A: Okay, your name is Rabi.', 'C: yes')).toBe(false);
    // Without the field's name: the caller just said that value, and nobody spoke of anything else.
    expect(later('A: I will note that.', 'C: listen, Rabi', 'A: Rabi, right?', 'C: ok')).toBe(false);
    expect(later('A: Anything else?', 'C: Rabi', 'A: Rabi, is that correct?', 'C: yes')).toBe(false);
    // The value that was agreed, once more.
    expect(later('A: I will note that.', 'C: listen', 'A: Your name is Rabi?', 'C: no', 'A: Your name is Ravi, right?', 'C: yes')).toBe(true);
  });
  it('the read-back of another field, an offer and other talk of the agent keep the yes', () => {
    const later = (...lines: string[]) => agreed('Ravi', undefined, 'C: x', 'A: Your name is Ravi, right?', 'C: Yes', ...lines);
    for (const lines of [
      ['A: Which city do you live in?', 'C: Pune', 'A: Your city is Pune, right?', 'C: yes'], ['A: Which city?', 'C: Pune', 'A: Pune, right?', 'C: yes'], ['A: Please tell me the course.', 'C: Yoga', 'A: Yoga, right?', 'C: yes'],
      ['A: And the class?', 'C: 10', 'A: 10, right?', 'C: yes'], ['A: What is your company name?', 'C: Acme', 'A: Your company name is Acme, right?', 'C: yes'], ['A: आप किस शहर में रहते हैं?', 'C: पुणे', 'A: पुणे, सही है?', 'C: हाँ'],
      ['A: Your name is noted.', 'C: ok'], ['A: Your name is on the list, right?', 'C: ok'], ['A: Thank you, Ravi. Shall I book Friday?', 'C: yes'], ['A: What name should I put on the form?', 'C: the same'],
      ['A: 5 March 2027, right?', 'C: yes'], ['A: Your email id is ravi@example.invalid, correct?', 'C: yes'],
    ]) expect(later(...lines), lines.join(' / ')).toBe(true);
  });
  it('holds for a city, a number and a date too', () => {
    const field = (kind: string, value: string, type: { field_type: string } | undefined, name: string, agent: string, ...lines: string[]) =>
      readBackAgreed(turns('C: x', `A: ${agent}`, 'C: yes', ...lines), 0, kind, type, value, name);
    const budget = (...lines: string[]) => field('custom:n', '50000', NUMBER, 'Budget in rupees', '50000, right?', ...lines), city = (...lines: string[]) => field('city', 'Pune', undefined, '', 'Pune, right?', ...lines);
    const born = (...lines: string[]) => field('custom:d', '2027-03-15', DATE, 'Date of birth', '15 March 2027, right?', ...lines);
    expect([budget('A: ok', 'C: my budget is 60000'), budget('A: ok', 'C: hmm 60000', 'A: 60000, right?'), budget('A: ok', 'C: hmm', 'A: Your budget is 60000, right?')]).toEqual([false, false, false]);
    expect([budget('A: ok', 'C: is GST included'), budget('A: What is your age?', 'C: 45', 'A: 45, right?', 'C: yes'), budget('A: ok', 'C: Pune', 'A: Pune, right?', 'C: yes')]).toEqual([true, false, true]);
    expect([city('A: ok', 'C: I am from Nashik'), city('A: ok', 'C: I live in Nashik'), city('A: ok', 'C: hmm', 'A: You live in Nashik, is that correct?')]).toEqual([false, false, false]);
    expect([city('A: ok', 'C: I am calling from the station'), city('A: ok', 'C: my name is Ravi', 'A: Your name is Ravi, right?', 'C: yes')]).toEqual([true, true]);
    expect([born('A: ok', 'C: my birth year is 2026'), born('A: ok', 'C: hmm', 'A: Your date of birth is 16 March 2027, right?'), born('A: ok', 'C: is it open on 16 March')]).toEqual([false, false, false]);
  });
  it.each(['हाँजी', 'हांजी', 'यस', 'అవునండి', 'ఔను', 'కరెక్టే', 'haanji', 'avunandi'])('"%s" is a yes', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', `C: ${line}`)).toBe(true);
  });
  it.each(['ठीक है', 'ఓకే', 'సరే', 'बता दो ना'])('"%s" is no yes, and takes none away', (line) => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', `C: ${line}`)).toBe(false);
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: Yes', 'A: I will note that', `C: ${line}`)).toBe(true);
  });
  it('a budget, a birth and rupees confirm only a field of that name', () => {
    const age = (agent: string) => readBackAgreed(turns('C: x', `A: ${agent}`, 'C: yes'), 0, 'custom:n', NUMBER, '45', 'Age');
    expect([age('Your budget is 45, right?'), age('45 rupees, right?'), age('45, right?')]).toEqual([false, false, true]);
  });
  it.each([['2027-02-05', '5 फ़रवरी 2027'], ['2027-02-05', '5 फरवरी 2027'], ['2027-09-05', '5 सितंबर 2027'], ['2027-09-05', '5 सितम्बर 2027'], ['2027-11-05', '5 नवम्बर 2027'], ['2027-12-05', '5 दिसम्बर 2027']])(
    '%s is read back as "%s", and no other month is', (value, said) => {
      expect(answered('custom:d', value, `${said}, सही है?`)).toBe(true);
      expect(answered('custom:d', value.replace(/-\d\d-/, '-10-'), `${said}, सही है?`)).toBe(false);
    });
  it('a no inside the value hides no real no', () => {
    const house = (...lines: string[]) => agreed('House no 5', undefined, 'C: x', 'A: House no 5, right?', ...lines);
    expect([house('C: Yes, house no 5'), house('C: yes no'), house('C: yes', 'A: Fine', 'C: no'), house('C: yes', 'A: Fine', 'C: no, house no 50')]).toEqual([true, false, false, false]);
  });
  it('a value of one or two letters hides no correction', () => {
    for (const [value, line] of [['O', 'No, not O'], ['N', 'not N'], ['Ng', 'Ng is wrong'], ['L', 'L galti']])
      expect(agreed(value, undefined, 'C: x', `A: ${value}, right?`, 'C: Yes', 'A: Thank you.', `C: ${line}`), line).toBe(false);
    expect(agreed('O', undefined, 'C: x', 'A: O, right?', 'C: Yes', 'A: Thank you.', 'C: bye')).toBe(true);
  });
  it('the word date confirms only a date', () => {
    const guests = (agent: string) => readBackAgreed(turns('C: x', `A: ${agent}`, 'C: हाँ'), 0, 'custom:n', NUMBER, '15', 'Guests');
    expect([guests('15 तारीख, सही है?'), guests('15, सही है?')]).toEqual([false, true]);
  });
  it('a later question about the value that gets no yes takes the yes away', () => {
    expect(agreed('Ravi', undefined, 'C: x', 'A: Ravi?', 'C: yes', 'A: Is it Ravi or Rabi?', 'C: Rabi')).toBe(false);
  });
  it('a number must be the only one in the sentence, and not "5 lakh" for 5', () => {
    expect(agreed('5', NUMBER, 'C: x', 'A: 5 lakh, right?', 'C: yes')).toBe(false);
    expect(agreed('5', NUMBER, 'C: x', 'A: 5 or 10, right?', 'C: yes')).toBe(false);
    expect(agreed('-5', NUMBER, 'C: x', 'A: 5, right?', 'C: yes')).toBe(false);
  });
});

describe('docs/voice-internal/read-back.json, the forms the voice service tells its model', () => {
  interface Form { kind: string; label?: string; value: string; sentence: string }
  const { accepted, refused } = JSON.parse(readFileSync('docs/voice-internal/read-back.json', 'utf8')) as Record<'accepted' | 'refused', Form[]>;
  const agreed = ({ kind, label, value, sentence }: Form) =>
    readBackAgreed(turns('C: x', `A: ${sentence}`, 'C: yes'), 0, label ? 'custom:x' : kind, label ? { field_type: kind } : undefined, value, label);
  it.each(accepted)('accepts "$sentence"', (form) => { expect(agreed(form)).toBe(true); });
  it.each(refused)('refuses "$sentence"', (form) => { expect(agreed(form)).toBe(false); });
});

it('a call-back time needs its zone and lies after the call, within 90 days', () => {
  const end = new Date('2027-01-10T10:00:00Z');
  expect(callbackAt('2027-01-11T10:00+05:30', end)?.toISOString()).toBe('2027-01-11T04:30:00.000Z');
  for (const bad of ['2027-01-11T10:00', '2027-01-09T10:00+05:30', '2028-01-11T10:00+05:30', 'tomorrow', '2027-13-41T10:00Z', null]) expect(callbackAt(bad, end)).toBeNull();
});
