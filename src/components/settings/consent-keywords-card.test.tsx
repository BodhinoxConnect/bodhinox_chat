// Settings › Channels: the read-only STOP/START keywords card at the end of each channel page.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));

import { BUILT_IN_OPT_IN, BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import { ConsentKeywordsCard } from './consent-keywords-card';

const render = (channel: 'whatsapp' | 'instagram') => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    <ConsentKeywordsCard channel={channel} />
  </NextIntlClientProvider>,
);

describe('consent keywords card', () => {
  it('shows the built-in opt-out and opt-in words read only on WhatsApp, with no edit link', () => {
    const html = render('whatsapp');
    expect(html).toContain('id="consent-keywords"');
    for (const word of [...BUILT_IN_OPT_OUT, ...BUILT_IN_OPT_IN]) expect(html).toContain(`>${word}</li>`);
    expect(html).toContain('SettingsRedesign.consentKeywords.whatsappNote');
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('<input');
  });

  it('links Instagram to its subscription page, where its own words are edited', () => {
    const html = render('instagram');
    expect(html).toContain('href="/instagram/subscription"');
    expect(html).toContain('SettingsRedesign.consentKeywords.edit');
    expect(html).toContain('SettingsRedesign.consentKeywords.instagramNote');
  });
});
