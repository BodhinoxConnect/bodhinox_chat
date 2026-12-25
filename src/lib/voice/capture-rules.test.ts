// ca2-a: what may be believed of a model's reading of a call. Pure rules, no database.
import { describe, expect, it } from 'vitest';
import { callbackAt, needsReadBack, provenTurns, readBackAgreed, says, type Turn } from './capture-rules';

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
  it('is asked for names, addresses, numbers and dates, not for a plain word', () => {
    expect(['name', 'company', 'email'].every((field) => needsReadBack(field, undefined, 'x'))).toBe(true);
    expect(needsReadBack('custom:1', NUMBER, '5')).toBe(true);
    expect(needsReadBack('custom:1', { field_type: 'text' }, 'Flat 12')).toBe(true);
    expect(needsReadBack('city', undefined, 'Pune')).toBe(false);
  });
});

it('a call-back time needs its zone and lies after the call, within 90 days', () => {
  const end = new Date('2027-01-10T10:00:00Z');
  expect(callbackAt('2027-01-11T10:00+05:30', end)?.toISOString()).toBe('2027-01-11T04:30:00.000Z');
  for (const bad of ['2027-01-11T10:00', '2027-01-09T10:00+05:30', '2028-01-11T10:00+05:30', 'tomorrow', '2027-13-41T10:00Z', null]) expect(callbackAt(bad, end)).toBeNull();
});
