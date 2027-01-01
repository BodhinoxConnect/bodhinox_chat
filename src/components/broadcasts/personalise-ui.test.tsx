// v3.1-a on screen: Step 3 shows fallback texts, the missing-value choice and the column picker only where they apply.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MessageTemplate } from '@/types';

vi.mock('@/components/appointments/booking-page-link-picker', () => ({ BookingPageLinkPicker: () => null }));
import { sentMappings } from '@/lib/broadcast-create';
import { Step3Personalize } from './step3-personalize';

const template = { id: 't', name: 'promo', status: 'APPROVED', body_text: 'Hi {{1}}, use {{2}}', header_type: 'image',
  header_media_url: 'https://cdn.example.org/sample.png' } as MessageTemplate;
const variables = { '1': { type: 'field' as const, value: 'name' }, '2': { type: 'static' as const, value: 'DIWALI' } };
const step3 = (props: Partial<React.ComponentProps<typeof Step3Personalize>> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <Step3Personalize template={template} variables={variables} onUpdate={vi.fn()} headerMediaUrl="https://cdn.example.org/a.png"
      onHeaderMediaUrlChange={vi.fn()} csvColumns={['photo', 'code']} onNext={vi.fn()} onBack={vi.fn()} {...props} />
  </NextIntlClientProvider>);
const NEW = /personalize\.(fallback|missing|mediaSame|mediaPerPerson|mediaColumn)/;

describe('safer personalised campaigns in Step 3', () => {
  it('shows nothing new while both are off', () => {
    expect(step3()).not.toMatch(NEW);
    expect(step3()).toContain('personalize.imageUrl');
  });

  it('offers a fallback text on per-person variables only', () => {
    const out = step3({ fallbackEnabled: true });
    expect(out).toContain('id="fallback-1"');
    expect(out).not.toContain('id="fallback-2"');
  });

  it('asks what happens to people with a missing value while someone can have one, never in an A/B test', () => {
    expect(step3({ fallbackEnabled: true })).toContain('personalize.missingSkip');
    expect(step3({ fallbackEnabled: true, hideMissingChoice: true })).not.toContain('personalize.missing');
    expect(step3({ fallbackEnabled: true, variables: { ...variables, '1': { ...variables['1'], fallback: 'there' } } })).not.toContain('personalize.missing');
    expect(step3({ fallbackEnabled: true, variables: { ...variables, '1': { type: 'static', value: 'x' } } })).not.toContain('personalize.missing');
  });

  it('offers a file per person only with a CSV and a media header', () => {
    expect(step3({ mediaPerPersonEnabled: true })).toContain('personalize.mediaPerPerson');
    expect(step3({ mediaPerPersonEnabled: true, csvColumns: [] })).not.toMatch(NEW);
    expect(step3({ mediaPerPersonEnabled: true, template: { ...template, header_type: undefined } })).not.toMatch(NEW);
    // The server takes a file per person for an approved template only.
    expect(step3({ mediaPerPersonEnabled: true, template: { ...template, status: 'PENDING' } })).not.toMatch(NEW);
  });

  it('replaces the shared link with the column once one is chosen, and needs no shared link then', () => {
    const next = (out: string) => out.match(/<button[^>]*>(?:(?!<\/button>).)*wizard\.next/)?.[0] ?? '';
    const out = step3({ mediaPerPersonEnabled: true, headerMediaColumn: 'photo', headerMediaUrl: '' });
    expect(out).toContain('personalize.mediaColumnHint');
    expect(out).not.toContain('personalize.imageUrl');
    expect(next(out)).not.toBe('');
    expect(next(out)).not.toMatch(/ disabled=""/);
    expect(next(step3({ headerMediaUrl: '' }))).toMatch(/ disabled=""/);
  });
});

it('sends fallback texts only while they are on, and never a blank one or one on a static text', () => {
  const mixed = {
    '1': { type: 'field' as const, value: 'name', fallback: 'there' }, '2': { type: 'csv_column' as const, value: 'code', fallback: '  ' },
    '3': { type: 'static' as const, value: 'x', fallback: 'y' },
  };
  const bare = { '1': { type: 'field', value: 'name' }, '2': { type: 'csv_column', value: 'code' }, '3': { type: 'static', value: 'x' } };
  expect(sentMappings(mixed, true)).toEqual({ ...bare, '1': mixed['1'] });
  expect(sentMappings(mixed, false)).toEqual(bare);
});

it('shows a recommended product as a choice of its own, never as its token (backlog 357)', () => {
  const pick = { ...variables, '2': { type: 'static' as const, value: '{{product_pick}}' } };
  // Also in an old draft after the switch went off, so that it can be changed.
  for (const productPicksEnabled of [true, false]) {
    const out = step3({ variables: pick, productPicksEnabled });
    expect(out).toContain('personalize.productPickHint');
    expect(out).toContain('personalize.productPick<');
    expect(out.split('personalize.productPickHint')[1]).not.toContain('value="{{product_pick}}"');
  }
  expect(step3({ productPicksEnabled: true })).not.toContain('personalize.productPick');
});

it('says that one code per person does not go with duplicate numbers, and does not go on (backlog 341)', () => {
  const disabled = (out: string) => (out.match(/ disabled=""/g) ?? []).length;
  const sendExtras = { oneTimeCode: { percent: 10, hours: 24 } };
  const refused = step3({ sendExtras, duplicatesAllowed: true }), fine = step3({ sendExtras });
  expect(refused).toContain('personalize.oneTimeDuplicates');
  expect(disabled(refused)).toBe(disabled(fine) + 1);
  expect(fine).not.toContain('personalize.oneTimeDuplicates');
  expect(step3({ duplicatesAllowed: true })).not.toContain('personalize.oneTimeDuplicates');
});
