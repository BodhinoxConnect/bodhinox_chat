import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import type { PhoneHealth } from '@/lib/whatsapp/phone-health';
import { WhatsAppHealthStripView } from './whatsapp-health-strip';

const render = (health: PhoneHealth | null, failed = false) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <WhatsAppHealthStripView health={health} failed={failed} onRetry={() => {}} />
    </NextIntlClientProvider>,
  );

describe('WhatsAppHealthStripView', () => {
  it('shows number status, quality rating and messaging limit on its card', () => {
    const html = render({ state: 'connected', displayPhoneNumber: '+1 555 0100', quality: 'GREEN', limit: { kind: 'tier', perDay: 1000 } });
    for (const text of ['WhatsApp', 'Connected', '+1 555 0100', 'Quality rating', '>Good<', 'Messaging limit', '1,000 / day', 'data-quality="GREEN"'])
      expect(html).toContain(text);
    expect(html).toContain('href="/settings?tab=whatsapp"');
    expect(html).not.toContain('Retry');
  });

  it('says it is checking while loading, and offers Retry when the status cannot be read', () => {
    expect(render(null)).toContain('Checking connection');
    const failed = render(null, true);
    expect(failed).toContain('Status unavailable');
    expect(failed).toContain('data-quality="UNKNOWN"');
    expect(failed).toContain('Retry');
  });

  it('names a low rating and an unlimited tier', () => {
    const html = render({ state: 'connected', displayPhoneNumber: null, quality: 'RED', limit: { kind: 'unlimited' } });
    expect(html).toContain('>Low<');
    expect(html).toContain('>Unlimited<');
  });

  it('offers to connect a disconnected number, without figures it does not have', () => {
    const html = render({ state: 'disconnected', displayPhoneNumber: null, quality: 'UNKNOWN', limit: null });
    expect(html).toContain('Disconnected');
    expect(html).toContain('>Connect<');
    expect(html).not.toContain('Quality rating');
  });
});
