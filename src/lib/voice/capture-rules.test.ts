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
