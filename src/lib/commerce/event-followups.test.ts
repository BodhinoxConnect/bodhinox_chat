import { describe, expect, it } from 'vitest';

import { commerceFollowupsEnabled, followupKey, parseFollowups, parseFollowupsInput } from './event-followups';

const saved = { template_name: 'cart_2', template_language: 'en', delay_minutes: 60, variable_map: { '1': 'customer_name' } };
const typed = { templateName: 'cart_2', templateLanguage: 'en', delayMinutes: 60, variableMap: { '1': 'customer_name' } };
const code = (body: unknown) => {
  try {
    parseFollowupsInput(body);
    return null;
  } catch (err) {
    return (err as { code?: string }).code;
  }
};

describe('saved reminders', () => {
  it('reads what it can and treats anything else as none', () => {
    expect(parseFollowups([saved])).toEqual([saved]);
    for (const junk of [null, undefined, {}, 'x', [1], [{}], [saved, { ...saved, delay_minutes: 5 }], [saved, saved, saved], [{ ...saved, variable_map: [] }]])
      expect(parseFollowups(junk)).toEqual([]);
  });

  it('validates a browser body', () => {
    expect(parseFollowupsInput({ source: 'shopify', steps: [typed, { ...typed, templateLanguage: null, delayMinutes: 10_080, variableMap: undefined }] })).toEqual({
      source: 'shopify', steps: [saved, { ...saved, template_language: null, delay_minutes: 10_080, variable_map: {} }] });
    expect(parseFollowupsInput({ source: 'woocommerce', steps: [] })).toEqual({ source: 'woocommerce', steps: [] });
  });

  it.each([
    ['source_invalid', { source: 'magento', steps: [] }], ['steps_invalid', { source: 'shopify' }], ['steps_invalid', { source: 'shopify', steps: [typed, typed, typed] }],
    ['template_invalid', { source: 'shopify', steps: [{ ...typed, templateName: 'Bad Name' }] }], ['language_invalid', { source: 'shopify', steps: [{ ...typed, templateLanguage: 'english!' }] }],
    ['delay_invalid', { source: 'shopify', steps: [{ ...typed, delayMinutes: 59 }] }], ['delay_invalid', { source: 'shopify', steps: [{ ...typed, delayMinutes: 10_081 }] }],
    ['delay_invalid', { source: 'shopify', steps: [{ ...typed, delayMinutes: '60' }] }], ['variables_invalid', { source: 'shopify', steps: [{ ...typed, variableMap: { '21': 'x' } }] }],
    ['variables_invalid', { source: 'shopify', steps: [{ ...typed, variableMap: { '1': 'Bad Field' } }] }], ['source_invalid', null],
  ])('refuses %s', (expected, body) => {
    expect(code(body)).toBe(expected);
  });

  it('names each step’s intent under its event', () => {
    expect(followupKey('e1', 2)).toBe('commerce:e1:step:2');
  });

  it('is on only for exactly "true"', () => {
    expect([undefined, '', '1', 'True'].map((v) => commerceFollowupsEnabled({ COMMERCE_FOLLOWUPS_ENABLED: v }))).toEqual([false, false, false, false]);
    expect(commerceFollowupsEnabled({ COMMERCE_FOLLOWUPS_ENABLED: 'true' })).toBe(true);
  });
});
