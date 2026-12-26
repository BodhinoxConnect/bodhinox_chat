import { describe, expect, it } from 'vitest';
import { CAMPAIGN_SEND_EXTRAS_KEY } from '@/lib/whatsapp/template-send-params';
import { otherVersion, prefillFromBroadcast, prefillVersionB } from './wizard-prefill';

const row = { name: 'Diwali', channel: 'whatsapp', template_name: 'offer_a', template_language: 'en_US', template_variables: { '1': { type: 'static', value: 'A' } } };
const version = {
  template_name: 'offer_b', template_language: 'hi',
  template_variables: { '1': { type: 'field', value: 'name' }, '2': { type: 'csv_column', value: 'city' }, [CAMPAIGN_SEND_EXTRAS_KEY]: { couponCode: 'SAVE10' } },
};

describe('the other version of a duplicated A/B campaign', () => {
  const a = { label: 'A', template_name: row.template_name, template_language: row.template_language, template_variables: row.template_variables };
  const b = { label: 'B', ...version };

  it('is B while the campaign holds version A, also when B won after the campaign was read', () => {
    expect(otherVersion(row, [a, b])).toBe(b);
  });

  it('is A once the campaign was rewritten with version B', () => {
    expect(otherVersion({ ...row, ...version }, [a, b])).toBe(a);
  });

  it('tells versions of the same template apart by language and values', () => {
    const values = { ...b, template_name: a.template_name, template_language: a.template_language };
    expect(otherVersion(row, [a, values])).toBe(values);
    const language = { ...a, label: 'B', template_language: 'hi' };
    expect(otherVersion(row, [a, language])).toBe(language);
    expect(otherVersion(row, [])).toBeUndefined();
  });
});

describe('version B of a duplicated A/B campaign', () => {
  it('keeps its own template, values, send extras and the hold-out', () => {
    expect(prefillVersionB(row, version, { percent: 20, metric: 'click', wait_hours: 24 })).toEqual({
      templateName: 'offer_b', templateLanguage: 'hi',
      variables: { '1': { type: 'field', value: 'name' }, '2': { type: 'csv_column', value: 'city' } },
      sendExtras: { couponCode: 'SAVE10' },
      holdout: { percent: 20, metric: 'click', waitHours: 24 },
    });
  });

  it('drops CSV-column values when the campaign used a CSV file, as for version A', () => {
    expect(prefillVersionB({ ...row, audience_filter: { type: 'csv' } }, version, null).variables).toEqual({ '1': { type: 'field', value: 'name' } });
  });

  it('leaves off a missing or out-of-range hold-out', () => {
    for (const holdout of [null, { percent: 5, metric: 'read', wait_hours: 4 }, { percent: 20, metric: 'sales', wait_hours: 4 }, { percent: 20, metric: 'read', wait_hours: 73 }])
      expect(prefillVersionB(row, version, holdout).holdout).toBeNull();
  });
});

it('keeps the fallback texts of a duplicated campaign (v3.1-a)', () => {
  const variables = { '1': { type: 'field', value: 'name', fallback: 'there' }, '2': { type: 'field', value: 'email', fallback: 5 } };
  expect(prefillFromBroadcast({ name: 'x', template_variables: variables }).variables)
    .toEqual({ '1': variables['1'], '2': { type: 'field', value: 'email' } });
});
