import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { safeHttpUrl, WebsiteVisitFacts, type WebsiteVisit } from './website-visit-section';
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
