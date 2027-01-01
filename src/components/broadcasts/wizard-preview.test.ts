import { describe, expect, it } from 'vitest';
import type { MessageTemplate } from '@/types';
import { previewTemplate, previewValue, type PreviewSample } from './wizard-preview';
import { campaignFunnel } from './broadcast-display';

const sample: PreviewSample = {
  contact: { name: 'Asha', phone: '+14155550123', email: 'asha@example.com', company: null },
  customValues: new Map([['cf-city', 'Pune']]),
  csv: { coupon: 'SAVE10' },
};
const none: PreviewSample = { contact: null, customValues: new Map() };

const template = (extra: Partial<MessageTemplate> = {}) => ({
  id: 't', name: 'promo', language: 'en_US', category: 'MARKETING', status: 'APPROVED',
  body_text: 'Hi {{1}}, your code is {{2}} in {{3}}', sample_values: { body: ['Sam', 'CODE', 'Delhi'] },
  ...extra,
}) as unknown as MessageTemplate;

describe('wizard preview values', () => {
  it('fills each mapping type from what the member entered or the sample contact', () => {
    expect(previewValue({ type: 'static', value: 'Hello' }, none)).toBe('Hello');
    // Backlog 357: a sample stands for each person's recommended product.
    expect(previewValue({ type: 'static', value: '{{product_pick}}: {{product_pick_link}}' }, none)).toBe('Sample product: https://example.com/p/sample');
    expect(previewValue({ type: 'field', value: 'name' }, sample)).toBe('Asha');
    expect(previewValue({ type: 'custom_field', value: 'cf-city' }, sample)).toBe('Pune');
    expect(previewValue({ type: 'csv_column', value: 'coupon' }, sample)).toBe('SAVE10');
  });

  it('leaves a value unknown when nothing is mapped or the contact lacks it', () => {
    expect(previewValue(undefined, sample)).toBe('');
    expect(previewValue({ type: 'static', value: '' }, sample)).toBe('');
    expect(previewValue({ type: 'field', value: 'name' }, none)).toBe('');
    expect(previewValue({ type: 'field', value: 'company' }, sample)).toBe('');
    expect(previewValue({ type: 'custom_field', value: 'missing' }, sample)).toBe('');
  });

  it('shows the fallback text where the sample has no value (v3.1-a)', () => {
    const none = { contact: { name: ' ', email: null }, customValues: new Map<string, string>() };
    expect(previewValue({ type: 'field', value: 'name', fallback: 'there' }, none)).toBe('there');
    expect(previewValue({ type: 'csv_column', value: 'code', fallback: 'SALE' }, none)).toBe('SALE');
    expect(previewValue({ type: 'field', value: 'name', fallback: 'there' }, { ...none, contact: { name: 'Asha' } })).toBe('Asha');
    expect(previewValue({ type: 'field', value: '', fallback: 'there' }, none)).toBe('');
  });

  it('puts mapped values into the body and keeps the approved sample for the rest', () => {
    const out = previewTemplate(template(), { 1: { type: 'field', value: 'name' }, 2: { type: 'static', value: 'WELCOME' } }, sample);
    expect(out.sample_values?.body).toEqual(['Asha', 'WELCOME', 'Delhi']);
    expect(out.language).toBe('en_US');
  });

  it('shows the {{n}} chip (an empty sample) when neither a value nor an approved sample exists', () => {
    const out = previewTemplate(template({ sample_values: undefined }), {}, none);
    expect(out.sample_values?.body).toEqual(['', '', '']);
  });

  it('fills carousel card variables by their c<card>_<n> keys', () => {
    const cards = [{ header_type: 'image', body_text: 'Card {{1}}', buttons: [], sample_values: { body: ['one'] } }];
    const out = previewTemplate(template({ cards } as unknown as Partial<MessageTemplate>), { c1_1: { type: 'static', value: 'First' } }, none);
    expect(out.cards?.[0].sample_values?.body).toEqual(['First']);
  });
});

describe('report funnel', () => {
  it('gives Sent and Failed as a share of the audience and the rest as a share of sent', () => {
    const steps = campaignFunnel({ total_recipients: 200, sent_count: 100, delivered_count: 90, read_count: 45, replied_count: 9, failed_count: 20 });
    expect(steps.map((s) => [s.key, s.value, s.percent])).toEqual([
      ['sent', 100, 50], ['delivered', 90, 90], ['read', 45, 45], ['replied', 9, 9], ['failed', 20, 10],
    ]);
  });

  it('shows 0% rather than dividing by zero before anything is sent', () => {
    const steps = campaignFunnel({ total_recipients: 0, sent_count: 0, delivered_count: 0, read_count: 0, replied_count: 0, failed_count: 0 });
    expect(steps.every((s) => s.percent === 0)).toBe(true);
  });
});
