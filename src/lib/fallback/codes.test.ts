import { describe, expect, it } from 'vitest';

import { FINAL_RECIPIENT_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { FALLBACK_CODES, mayFallBack } from './codes';
import { sendFallbackEnabled } from './flag';
import { FallbackRuleError, parseFallbackRule, readFallbackRule, resolveFallbackValues } from './rule';

const template_id = '3f0f7a52-0d3f-4a55-9a0e-6f1f5b8f7a10';
const raw = (values: Record<string, unknown> = {}, extra = {}) => ({ steps: [{ channel: 'sms', template_id, values }], ...extra });

describe('which failures may start a backup (v2.3-d)', () => {
  it('only a number that cannot receive it, and the marketing limit when ticked', () => {
    // 131050 stopped marketing, 130403 blocked by the business, 131042 payment, 131048 spam limit, 131047 window, 132xxx template, 130472 experiment, 131000 and rate limits.
    for (const code of [131050, 130403, 131042, 131048, 131047, 132000, 132015, 132016, 130472, 131000, 131056, 130429, 4, 190, 0, -4701, null, undefined])
      for (const on_marketing_limit of [true, false]) expect(mayFallBack(code, { on_marketing_limit }), String(code)).toBe(false);
    expect([true, false].map((on_marketing_limit) => mayFallBack(131026, { on_marketing_limit }))).toEqual([true, true]);
    expect([true, false].map((on_marketing_limit) => mayFallBack(131049, { on_marketing_limit }))).toEqual([true, false]);
  });

  it('every code is final for "Retry failed", which so never sends the WhatsApp message beside the backup', () => {
    expect([...FALLBACK_CODES].filter((code) => !FINAL_RECIPIENT_CODES.has(code))).toEqual([]);
    expect(FALLBACK_CODES.size).toBe(2);
  });
});

describe('the switch (v2.3-d)', () => {
  it('needs exactly true, SMS and SMS in campaigns', () => {
    const on = { SMS_ENABLED: 'true', SMS_CAMPAIGNS_ENABLED: 'true', SEND_FALLBACK_ENABLED: 'true' };
    expect(sendFallbackEnabled(on)).toBe(true);
    for (const key of Object.keys(on)) for (const value of ['', 'false', 'TRUE', '1']) expect(sendFallbackEnabled({ ...on, [key]: value }), key).toBe(false);
  });
});

describe('the rule (v2.3-d)', () => {
  it('takes one SMS step, and only the server says whether the message is marketing', () => {
    expect(parseFallbackRule(raw({ who: { type: 'field', value: 'name' } }), 'campaign', true)).toEqual({
      steps: [{ channel: 'sms', template_id, values: { who: { type: 'field', value: 'name' } } }], on_marketing_limit: false, marketing: true });
    for (const bad of [null, [], {}, { steps: [] }, raw({}, { marketing: false }), { steps: [raw().steps[0], raw().steps[0]] }, { steps: [{ channel: 'email', template_id, values: {} }] },
      { steps: [{ channel: 'sms', template_id: 'x', values: {} }] }, raw({ who: { type: 'csv_column', value: 'a' } }), raw({ who: 'Asha' })])
      expect(() => parseFallbackRule(bad, 'campaign', true), JSON.stringify(bad)).toThrow(FallbackRuleError);
    // A contact field a campaign does not know; a custom field where there is no contact field to read.
    expect(() => parseFallbackRule(raw({ who: { type: 'field', value: 'order_number' } }), 'campaign', true)).toThrow(FallbackRuleError);
    expect(() => parseFallbackRule(raw({ who: { type: 'custom_field', value: template_id } }), 'flow', true)).toThrow(FallbackRuleError);
  });

  it('a stored rule that does not say what the message is counts as marketing; a broken one is none', () => {
    expect(readFallbackRule(raw())?.marketing).toBe(true);
    expect(readFallbackRule({ ...raw(), marketing: false })?.marketing).toBe(false);
    for (const bad of [null, 'x', [], {}, { ...raw(), steps: 'x' }]) expect(readFallbackRule(bad)).toBeNull();
  });

  it('fills typed texts itself; what is looked up counts as chosen by the customer, but not what a store or an order says itself', () => {
    const rule = parseFallbackRule(raw({ a: { type: 'static', value: ' Shop ' }, b: { type: 'static', value: 'Hi {{contact.name}}' }, c: { type: 'field', value: 'order_number' }, d: { type: 'stop_link' }, e: { type: 'field', value: 'customer_name' } }), 'flow', false);
    expect(resolveFallbackValues(rule, (v) => (v.type === 'static' ? v.value.replace('{{contact.name}}', 'Asha') : '1042')))
      .toEqual({ values: { a: 'Shop', b: 'Hi Asha', c: '1042', e: '1042' }, stop_links: ['d'], customer_values: ['b', 'e'] });
  });
});
