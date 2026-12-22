// ie-b on screen: the paste card, the number check and the link tag fields exist only when the server offers the tools.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageTemplate } from '@/types';

vi.mock('@/components/appointments/booking-page-link-picker', () => ({ BookingPageLinkPicker: () => null }));
// Static rendering runs no effects: the page origin Step 3 reads after mount is given as the state's first value.
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: (initial: unknown) => react.useState(initial === '' ? 'https://app.example.com' : initial) };
});
import { Step2SelectAudience } from './step2-select-audience';
import { Step3Personalize } from './step3-personalize';

const html = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
    getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>{node}</NextIntlClientProvider>);
const tools = { defaultCountryCode: '91', pasteLimit: 500 };
const step2 = (props: Partial<React.ComponentProps<typeof Step2SelectAudience>>) => html(
  <Step2SelectAudience audience={{ type: 'csv' }} onUpdate={vi.fn()} onNext={vi.fn()} onBack={vi.fn()} {...props} />);
const template = { id: 't', name: 'promo', status: 'APPROVED', body_text: 'Hi',
  buttons: [{ type: 'URL', text: 'Shop', url: 'https://app.example.com/r/{{1}}' }] } as MessageTemplate;
const step3 = (props: Partial<React.ComponentProps<typeof Step3Personalize>>) => html(
  <Step3Personalize template={template} variables={{}} onUpdate={vi.fn()} headerMediaUrl="" onHeaderMediaUrlChange={vi.fn()}
    trackedUrl="https://shop.example/sale" onNext={vi.fn()} onBack={vi.fn()} {...props} />);

beforeEach(() => vi.stubGlobal('window', { location: { origin: 'https://app.example.com' } }));
afterEach(() => vi.unstubAllGlobals());

describe('the audience step', () => {
  it('shows neither tool without listTools', () => {
    expect(step2({})).not.toMatch(/checkNumbers|selectAudience\.paste/);
  });

  it('shows both with listTools, and no paste card for Instagram', () => {
    const out = step2({ listTools: tools });
    expect(out).toContain('selectAudience.checkNumbers.title');
    expect(out).toContain('selectAudience.paste.title');
    expect(step2({ listTools: tools, channel: 'instagram', audience: { type: 'all' } })).not.toContain('selectAudience.paste');
  });

  it('locks the country code of a reopened draft, whose file is gone', () => {
    const input = (out: string) => out.match(/<input[^>]*id="csv-country-code"[^>]*>/)?.[0] ?? '';
    const reopened = step2({ listTools: tools, audience: { type: 'csv', csvContacts: [{ phone: '+919876543210' }] } });
    expect(reopened).toContain('checkNumbers.uploadAgain');
    expect(reopened).not.toContain('checkNumbers.hint');
    expect(input(reopened)).toMatch(/ disabled=""/);
    expect(input(reopened)).toContain('value=""');
    const fresh = step2({ listTools: tools });
    expect(fresh).toContain('checkNumbers.hint');
    expect(input(fresh)).not.toMatch(/ disabled=""/);
    expect(input(fresh)).toContain('value="91"');
  });

  it('counts what the check did with the file', () => {
    const csvText = 'phone\n9876543210\n+919876543210\n12';
    const out = step2({ listTools: tools, audience: { type: 'csv', csvText, csvCountryCode: '91', csvContacts: [{ phone: '+919876543210' }] } });
    for (const key of ['ready', 'completed', 'duplicates', 'invalid']) expect(out).toContain(`checkNumbers.${key}`);
    expect(step2({ listTools: tools, audience: { type: 'csv', csvText, csvCountryCode: '' } })).not.toContain('checkNumbers.completed');
    expect(step2({ listTools: tools, audience: { type: 'csv', csvText: 'phone\n98', csvCountryCode: '91' } })).toContain('checkNumbers.none');
  });
});

describe('the personalize step', () => {
  it('shows the link tag fields only with utmEnabled', () => {
    expect(step3({})).toContain('personalize.trackedUrl');
    expect(step3({})).not.toContain('personalize.utm');
    const out = step3({ utmEnabled: true, utm: { source: 'whatsapp' } });
    expect(out).toContain('personalize.utm.hint');
    expect(out).toContain('title="https://shop.example/sale?utm_source=whatsapp"');
    expect(step3({ utmEnabled: true, utm: { source: ' ' } })).not.toContain('personalize.utm.preview');
  });
});
