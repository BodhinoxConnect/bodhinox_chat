// ca2-a: what may be believed of a model's reading of a call. Pure rules, no database.
import { describe, expect, it } from 'vitest';
import { callbackAt, holdsMask, provenTurns, quoteSupports, readBackAgreed, says, type Turn } from './capture-rules';

const turns = (...lines: string[]): Turn[] => lines.map((line, seq) => ({ seq, speaker: line.startsWith('A:') ? 'agent' : 'caller', content: line.slice(2).trim() }));
const NUMBER = { field_type: 'number' }, DATE = { field_type: 'date' };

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
  const agreed = (value: string, type: { field_type: string } | undefined, ...lines: string[]) => readBackAgreed(turns(...lines), 0, type, value);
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
    expect(readBackAgreed(turns('A: Is this Ravi?', 'C: yes', 'C: I am Ravi'), 2, undefined, 'Ravi')).toBe(false);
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
    expect(readBackAgreed(gap, 0, undefined, 'Ravi')).toBe(false);
  });
  it('an unclear answer to a later read-back takes an earlier yes away', () => {
    expect(agreed('Ravi', undefined, 'C: I am Rabi', 'A: Ravi?', 'C: yes', 'A: So Ravi?', 'C: with a b')).toBe(false);
  });
  it('a number must be the only one in the sentence, and not "5 lakh" for 5', () => {
    expect(agreed('5', NUMBER, 'C: x', 'A: 5 lakh, right?', 'C: yes')).toBe(false);
    expect(agreed('5', NUMBER, 'C: x', 'A: 5 or 10, right?', 'C: yes')).toBe(false);
    expect(agreed('-5', NUMBER, 'C: x', 'A: 5, right?', 'C: yes')).toBe(false);
  });
});

it('a call-back time needs its zone and lies after the call, within 90 days', () => {
  const end = new Date('2027-01-10T10:00:00Z');
  expect(callbackAt('2027-01-11T10:00+05:30', end)?.toISOString()).toBe('2027-01-11T04:30:00.000Z');
  for (const bad of ['2027-01-11T10:00', '2027-01-09T10:00+05:30', '2028-01-11T10:00+05:30', 'tomorrow', '2027-13-41T10:00Z', null]) expect(callbackAt(bad, end)).toBeNull();
});
