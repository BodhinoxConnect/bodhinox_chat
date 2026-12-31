// Settings › Channels: the STOP/START keywords card at the end of each channel page. Read-only until
// GET /api/account/consent-settings answers (v1.1-h, switch on); then WhatsApp gets a form.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ canEdit: true }));
vi.mock('@/hooks/use-can', () => ({ useCan: () => h.canEdit }));
vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn(() => new Promise(() => {})) }));

import { authFetch } from '@/lib/auth/client';
import { BUILT_IN_OPT_IN, BUILT_IN_OPT_OUT } from '@/lib/contacts/consent';
import { ConsentKeywordsCard, InstagramAllChannels, latestWithAllChannels, WhatsAppConsentForm, type ConsentSettingsData } from './consent-keywords-card';

const markup = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
    {node}
  </NextIntlClientProvider>,
);
const render = (channel: 'whatsapp' | 'instagram') => markup(<ConsentKeywordsCard channel={channel} />);
const T = 'SettingsRedesign.consentKeywords.';
const data = (settings: Partial<ConsentSettingsData['settings']> = {}, instagram = true, messenger = false): ConsentSettingsData => ({
  settings: { opt_out_keywords: ['basta'], opt_in_keywords: [], opt_out_reply: null, opt_in_reply: null,
    resubscribe_button: false, resubscribe_label: null, all_channels: false, marketing_enabled: true, api_opt_out_enabled: false, ...settings },
  limits: { reply_chars: 1000, label_chars: 20 }, default_label: 'Resubscribe', channels: { instagram, messenger },
});
/** The opening tag of the switch with this label. */
const switchTag = (html: string, key: string) => (html.match(/<[^>]*role="switch"[^>]*>/g) ?? []).find((tag) => tag.includes(`aria-label="${T}${key}"`)) ?? '';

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

describe('WhatsApp consent form (v1.1-h)', () => {
  beforeEach(() => { h.canEdit = true; });

  it('lets an admin edit words, replies and switches, and save', () => {
    const html = markup(<WhatsAppConsentForm data={data({ opt_out_reply: 'Done.', resubscribe_button: true })} />);
    expect(html).toContain('id="consent-keywords"');
    for (const id of ['wa-opt-out-words', 'wa-opt-in-words', 'wa-opt-out-reply', 'wa-opt-in-reply', 'wa-resubscribe-label']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('basta');
    expect(html).toContain('>Done.</textarea>');
    expect(html).toContain('placeholder="Resubscribe"');
    expect(html).toContain(`${T}save`);
    expect(switchTag(html, 'resubscribeButton')).toContain('aria-checked="true"');
  });

  it('keeps the Resubscribe switch off and disabled without an opt-out reply', () => {
    const html = markup(<WhatsAppConsentForm data={data({ opt_out_reply: ' ' })} />);
    expect(switchTag(html, 'resubscribeButton')).toContain('aria-disabled="true"');
    expect(switchTag(html, 'allChannels')).not.toContain('aria-disabled="true"');
    expect(html).not.toContain('id="wa-resubscribe-label"');
  });

  it('shows every other member the values only', () => {
    h.canEdit = false;
    const html = markup(<WhatsAppConsentForm data={data({ opt_out_reply: 'Done.' })} />);
    expect(html).toContain('>Done.</textarea>');
    expect(html).toContain(`${T}adminOnly`);
    expect(html).not.toContain(`${T}useSuggested`);
    expect(html).not.toContain('id="wa-opt-out-words"');
    for (const tag of html.match(/<textarea[^>]*>/g) ?? []) expect(tag).toContain('disabled');
    expect(switchTag(html, 'allChannels')).toContain('aria-disabled="true"');
  });

  it('offers the every-channel switch only when Instagram or Messenger is available, and alone on the Instagram tab', () => {
    expect(switchTag(markup(<WhatsAppConsentForm data={data({}, false)} />), 'allChannels')).toBe('');
    // The help names Messenger only where the workspace has it.
    const help = (instagram: boolean, messenger: boolean) => markup(<WhatsAppConsentForm data={data({}, instagram, messenger)} />).match(/allChannels\w*Help/g);
    expect([help(true, false), help(false, true), help(true, true)]).toEqual([['allChannelsHelp'], ['allChannelsMessengerHelp'], ['allChannelsMessengerHelp']]);
    expect(markup(<InstagramAllChannels data={data({}, true, true)} />)).toContain('allChannelsMessengerHelp');
    const html = markup(<InstagramAllChannels data={data({ all_channels: true })} />);
    expect(switchTag(html, 'allChannels')).toContain('aria-checked="true"');
    expect(html).not.toContain('<textarea');
  });

  it('changes the every-channel flag on the settings saved now, not on the copy loaded earlier', async () => {
    const saved = data({ opt_out_keywords: ['salir'], opt_out_reply: 'Saved by someone else.' });
    vi.mocked(authFetch).mockResolvedValueOnce(Response.json(saved));
    expect(await latestWithAllChannels(true)).toEqual({ ...saved.settings, all_channels: true });
    expect(authFetch).toHaveBeenLastCalledWith('/api/account/consent-settings', { cache: 'no-store' });
    vi.mocked(authFetch).mockResolvedValueOnce(new Response('{}', { status: 500 }));
    await expect(latestWithAllChannels(true)).rejects.toThrow();
  });
});
