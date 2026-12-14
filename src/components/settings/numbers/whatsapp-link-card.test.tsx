// Settings -> WhatsApp chat link card: only numbers the member may work on, the
// link built from the number's own phone, and nothing injected into the page.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { WhatsAppLinkCard } from './whatsapp-link-card';
import type { WhatsAppNumberDto } from '@/lib/whatsapp/number-admin';

const number = (over: Partial<WhatsAppNumberDto> = {}): WhatsAppNumberDto => ({
  id: '33333333-3333-4333-8333-333333333333',
  phone_number_id: '123',
  waba_id: '456',
  display_name: 'Support',
  display_phone_number: '919876543210',
  status: 'connected',
  is_default: true,
  quality_rating: null,
  messaging_limit_tier: null,
  name_status: null,
  health_checked_at: null,
  connected_at: null,
  created_at: null,
  removed: false,
  needs_reconnect: false,
  accessible: true,
  ...over,
});

const render = (numbers: WhatsAppNumberDto[]) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <WhatsAppLinkCard numbers={numbers} />
    </NextIntlClientProvider>,
  );

describe('WhatsAppLinkCard', () => {
  it('renders nothing without a usable number', () => {
    expect(render([])).toBe('');
    expect(render([number({ removed: true }), number({ id: 'n2', accessible: false })])).toBe('');
  });

  it('shows the chat link, copy and download buttons for the default number', () => {
    const html = render([number({ id: 'n0', is_default: false, display_phone_number: '15550001111' }), number()]);
    expect(html).toContain('data-testid="whatsapp-link-card"');
    expect(html).toContain('https://wa.me/919876543210');
    expect(html).toContain('+919876543210');
    for (const key of ['copyLink', 'downloadPng', 'downloadSvg', 'copySnippet', 'qrLabel']) {
      expect(html).toContain(`whatsappNumbers.link.${key}`);
    }
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it('never offers a removed number or one the member may not access', () => {
    const html = render([
      number(),
      number({ id: 'gone', is_default: false, display_name: 'Old line', display_phone_number: '911111111111', removed: true }),
      number({ id: 'hidden', is_default: false, display_name: 'Sales only', display_phone_number: '912222222222', accessible: false }),
    ]);
    expect(html).toContain('919876543210');
    for (const leaked of ['911111111111', '912222222222', 'Old line', 'Sales only']) expect(html).not.toContain(leaked);
    // Only one usable number: no picker.
    expect(html).not.toContain('whatsappNumbers.link.number');
  });

  it('asks for the phone when the number is not known yet, and shows no link', () => {
    const html = render([number({ display_phone_number: null })]);
    expect(html).toContain('whatsappNumbers.link.phoneMissing');
    expect(html).toContain('inputMode="tel"');
    expect(html).not.toContain('https://wa.me/');
  });

  it('asks for the phone when the stored number cannot make a wa.me link', () => {
    for (const stored of ['123', 'n/a', '1234567890123456']) {
      const html = render([number({ display_phone_number: stored })]);
      expect(html).toContain('whatsappNumbers.link.phoneMissing');
      expect(html).not.toContain('https://wa.me/');
    }
  });

  it('puts no script into the page', () => {
    const html = render([number({ display_name: '<script>alert(1)</script>' }), number({ id: 'n2', is_default: false })]);
    expect(html).not.toMatch(/<script/i);
  });
});
