import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import es from '../../../messages/es.json';
import { linkVisitor, safeHttpUrl, WebsiteVisitFacts, type WebsiteVisit } from './website-visit-section';
import { ChannelBadge, conversationChannel } from './channel-badge';
import { ChannelGlyph } from './channel-glyph';

const wrap = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}}
      getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      {node}
    </NextIntlClientProvider>,
  );

const VISIT: WebsiteVisit = {
  widget_name: 'Shop chat',
  page_url: 'https://shop.example.com/pricing?plan=pro',
  referrer_host: 'google.com',
  utm: { source: 'newsletter', medium: null, campaign: 'spring' },
  device: 'mobile',
  browser: null,
  country: 'IN',
  first_seen_at: '2027-01-05T10:00:00Z',
  last_seen_at: '2027-01-05T10:05:00Z',
  visits: 3,
};

describe('website visit facts (v1.2-w3)', () => {
  it('shows only the facts that are present', () => {
    const html = wrap(<WebsiteVisitFacts visit={VISIT} />);
    for (const key of ['page', 'referrer', 'source', 'campaign', 'device', 'country', 'firstSeen', 'visits'])
      expect(html).toContain(`data-visit-fact="${key}"`);
    for (const key of ['medium', 'browser']) expect(html).not.toContain(`data-visit-fact="${key}"`);
    expect(html).toContain('Shop chat');
    expect(html).toContain('Inbox.visit.title');
  });

  it('names the device, browser and country in the language of the page, never the stored code', () => {
    const show = (visit: WebsiteVisit) => renderToStaticMarkup(
      <NextIntlClientProvider locale="es" timeZone="UTC" messages={es}><WebsiteVisitFacts visit={visit} /></NextIntlClientProvider>);
    const fact = (html: string, key: string) => html.match(new RegExp(`data-visit-fact="${key}".*?<dd[^>]*>(.*?)</dd>`))?.[1];
    const html = show({ ...VISIT, browser: 'other', country: 'ES' });
    expect([fact(html, 'device'), fact(html, 'browser'), fact(html, 'country')]).toEqual(['Teléfono', 'Otro', 'España']);
    const odd = show({ ...VISIT, device: 'watch', browser: 'lynx', country: 'not a code' });
    expect([fact(odd, 'device'), fact(odd, 'browser'), fact(odd, 'country')]).toEqual(['watch', 'lynx', 'not a code']);
  });

  it('links an http(s) page in a new tab without opener or referrer', () => {
    const html = wrap(<WebsiteVisitFacts visit={VISIT} />);
    expect(html).toContain('href="https://shop.example.com/pricing?plan=pro"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });

  it('keeps any other page value as plain text', () => {
    for (const page of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'not a url']) {
      const html = wrap(<WebsiteVisitFacts visit={{ ...VISIT, page_url: page }} />);
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('href=');
    }
    expect(safeHttpUrl('http://a.example/x')).toBe('http://a.example/x');
    expect(safeHttpUrl('ftp://a.example')).toBeNull();
    expect(safeHttpUrl(null)).toBeNull();
  });

  it('shows the heading alone for a visit with no facts', () => {
    const html = wrap(<WebsiteVisitFacts visit={{ widget_name: null, page_url: null, referrer_host: null,
      utm: { source: null, medium: null, campaign: null }, device: null, browser: null, country: null,
      first_seen_at: null, last_seen_at: null, visits: 0 }} />);
    expect(html).not.toContain('data-visit-fact');
    expect(html).not.toContain('<dl');
  });
});

describe('website chat badge and glyph (v1.2-w3)', () => {
  it('reads webchat off the row and draws the globe', () => {
    expect(conversationChannel({ channel: 'webchat' })).toBe('webchat');
    expect(wrap(<ChannelBadge channel="webchat" />)).toContain('Inbox.channel.webchat');
    expect(wrap(<ChannelGlyph channel="webchat" />)).toContain('bg-sky-600');
  });
});

describe('pre-chat details (v1.2-w5)', () => {
  const details = { lead_at: '2027-01-05T10:00:00Z', consent_at: '2027-01-05T10:00:00Z', consent_version: 'v1', whatsapp_opt_in_at: null,
    typed_phone: '+919876543210', phone_match: { contact_id: 'c2', name: 'Ravi' } };

  it('shows consent and the unverified phone, and the link button only to those who may link', () => {
    const html = wrap(<WebsiteVisitFacts visit={{ ...VISIT, details }} />);
    expect(html).toContain('data-visit-fact="consent"');
    expect(html).toContain('data-visit-fact="typedPhone"');
    expect(html).not.toContain('data-visit-fact="whatsappOffers"');
    expect(html).toContain('data-testid="visit-phone-match"');
    expect(html).not.toContain('data-testid="visit-link-contact"');
    expect(wrap(<WebsiteVisitFacts visit={{ ...VISIT, details }} onLink={() => {}} />)).toContain('data-testid="visit-link-contact"');
    expect(wrap(<WebsiteVisitFacts visit={{ ...VISIT, details: { ...details, phone_match: null } }} onLink={() => {}} />)).not.toContain('visit-link-contact');
  });

  it('links through the contact merge route, keeping the existing contact, and maps refusals', async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const send = (status: number, code?: string) => async (url: string, init?: RequestInit) => { calls.push([url, init]); return new Response(JSON.stringify({ code }), { status }); };
    expect(await linkVisitor(send(200), 'keep', 'merge')).toBeNull();
    expect(calls[0][0]).toBe('/api/contacts/merge');
    expect(JSON.parse(calls[0][1]?.body as string)).toEqual({ keep_id: 'keep', merge_id: 'merge' });
    expect(await linkVisitor(send(409, 'identity_conflict'), 'k', 'm')).toBe('linkConflict');
    expect(await linkVisitor(send(409, 'phone_conflict'), 'k', 'm')).toBe('linkConflict');
    expect(await linkVisitor(send(409, 'contact_busy'), 'k', 'm')).toBe('linkBusy');
    expect(await linkVisitor(send(403), 'k', 'm')).toBe('linkForbidden');
    expect(await linkVisitor(async () => { throw new Error('offline'); }, 'k', 'm')).toBe('linkFailed');
  });
});
