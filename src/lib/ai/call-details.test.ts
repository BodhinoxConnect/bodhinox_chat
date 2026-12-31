// v3.4-b: what the AI may take from a call's text. The job on PostgreSQL: call-details.integration.test.ts.
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { CALL_DETAILS_MIN_CONFIDENCE, callDetailsPrompt, callDetailsSchema, customersOwn, ownIdentities } from './call-details';
import { acceptExtracted, extractContactPoints, typedLeadValues } from './goals';

const NUMBER = 'custom:77777777-7777-4777-8777-777777777771', DATE = 'custom:77777777-7777-4777-8777-777777777772',
  CHOICE = 'custom:77777777-7777-4777-8777-777777777773', TEXT = 'custom:77777777-7777-4777-8777-777777777774';
const types = {
  [NUMBER]: { field_type: 'number', field_options: null }, [DATE]: { field_type: 'date', field_options: null },
  [CHOICE]: { field_type: 'choice', field_options: ['Red', 'Blue'] }, [TEXT]: { field_type: 'text', field_options: null },
};
const own = ownIdentities([{ name: 'Priya  Sharma', email: 'Priya@Shop.example' }, { name: null, email: null }], ['Shop & Co', null, 'Shop Support']);

describe('whose detail it is', () => {
  it('knows staff by full and first name and address, and the business by its names', () => {
    expect([...own].sort()).toEqual(['priya', 'priya sharma', 'priya@shop.example', 'shop & co', 'shop support']);
  });

  it('drops what is the staff member\'s or the business\'s own, and keeps the customer\'s', () => {
    for (const name of ['Priya Sharma', ' priya  sharma ', 'PRIYA', 'Shop & Co']) expect(customersOwn({ name }, own, types), name).toEqual({});
    expect(customersOwn({ name: 'Priya Nair', company: 'shop support', [TEXT]: 'Priya' }, own, types)).toEqual({ name: 'Priya Nair' });
    expect(customersOwn({ company: 'x'.repeat(256) }, own, types)).toEqual({});
  });

  it('does not compare a number, date or choice of the admin\'s own with names', () => {
    expect(customersOwn({ [CHOICE]: 'Red', [NUMBER]: '5' }, new Set(['red', '5']), types)).toEqual({ [CHOICE]: 'Red', [NUMBER]: '5' });
  });

  it('never takes a staff address for the customer\'s', async () => {
    const text = 'write to priya@shop.example. mine is Asha@Example.com';
    expect(await extractContactPoints(text, ['email'], (value) => own.has(value))).toEqual({ email: 'asha@example.com' });
    expect(await extractContactPoints('write to priya@shop.example', ['email'], (value) => own.has(value))).toEqual({});
  });
});

describe('what the model answered', () => {
  const accepted = async (values: Record<string, unknown>, fields: string[], confidence = 1) => {
    const parsed = callDetailsSchema.parse({ values, confidence: Object.fromEntries(Object.keys(values).map((k) => [k, confidence])) });
    return typedLeadValues((await acceptExtracted(parsed, fields, CALL_DETAILS_MIN_CONFIDENCE)).values, types);
  };

  it('needs a higher confidence than a typed message', async () => {
    expect(CALL_DETAILS_MIN_CONFIDENCE).toBe(0.9);
    expect(await accepted({ name: 'Asha Rao' }, ['name'], 0.89)).toEqual({});
    expect(await accepted({ name: 'Asha Rao' }, ['name'], 0.9)).toEqual({ name: 'Asha Rao' });
  });

  it('takes only fields it was asked for: never a phone number, an email or consent', async () => {
    expect(await accepted({ name: 'Asha Rao', phone: '+919999999999', email: 'a@example.com', opted_in_at: '2026-01-01', custom: 'x' }, ['name', 'company']))
      .toEqual({ name: 'Asha Rao' });
  });

  it('checks a number, a date and a choice against the field', async () => {
    const fields = [NUMBER, DATE, CHOICE];
    expect(await accepted({ [NUMBER]: 42, [DATE]: '2027-02-03', [CHOICE]: 'red' }, fields)).toEqual({ [NUMBER]: '42', [DATE]: '2027-02-03', [CHOICE]: 'Red' });
    expect(await accepted({ [NUMBER]: 'a few', [DATE]: '2027-02-31', [CHOICE]: 'Green' }, fields)).toEqual({});
  });

  it('drops one bad value and keeps the others: a masked part, a link, a claim, anything that is not text', async () => {
    expect(callDetailsSchema.parse({ values: {
      name: 'Asha Rao', company: 'https://evil.example/x', [TEXT]: 'call [phone]', a: 'your payment has been received', b: { c: 1 }, d: null,
    } }).values).toEqual({ name: 'Asha Rao' });
    expect(callDetailsSchema.parse({})).toEqual({ values: {}, confidence: {} });
  });
});

it('the prompt names the fields and says that staff details are left out', () => {
  const prompt = callDetailsPrompt(['name', TEXT], { name: 'full name', [TEXT]: 'Pet' });
  expect(prompt).toContain(`name: full name; ${TEXT}: Pet`);
  expect(prompt).toContain('Leave out everything about the member of staff');
});
