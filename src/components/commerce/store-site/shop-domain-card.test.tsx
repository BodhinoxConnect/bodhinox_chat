// The card of an own web address, for the shop (v1.4-f) and for tracked links (backlog 87), in every state and complete language.
import React from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import type { ShopDomainView } from '@/lib/commerce/shop-domains';
import { ShopDomainCard } from './shop-domain-card';

const LOCALES = ['en', 'es', 'ko', 'pt', 'hi', 'bn', 'ta', 'te', 'mr', 'gu', 'kn', 'ml', 'pa'];
const loaded: Record<string, ReturnType<typeof JSON.parse>> = {};
const messages = (locale: string) => (loaded[locale] ??= JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')));
const domain = (over: Partial<ShopDomainView> = {}): ShopDomainView => ({ id: 'd1', hostname: 'links.brand.com', status: 'pending', checkError: null, lastCheckedAt: null, url: null,
  records: [{ purpose: 'ownership', type: 'TXT', name: '_bodhinox-shop.links.brand.com', value: 'bodhinox-verify=abc' }], ...over });
const problems: string[] = [];
const draw = (view: ShopDomainView | null, { locale = 'en', ...over }: { locale?: string } & Partial<React.ComponentProps<typeof ShopDomainCard>> = {}) => renderToStaticMarkup(
  <NextIntlClientProvider locale={locale} messages={messages(locale)} timeZone="Asia/Kolkata" onError={(error) => { problems.push(`${locale}: ${error.message}`); }}>
    <ShopDomainCard canEdit purpose="links" initial={{ domain: view, shopSaved: true }} {...over} />
  </NextIntlClientProvider>).replaceAll('&#x27;', "'");

describe('own address for tracked links', () => {
  it('offers a field, then the record to copy, and only admins can change it', () => {
    expect(draw(null)).toContain('links.yourbrand.com');
    expect(draw(null, { canEdit: false })).not.toContain('<input');
    const pending = draw(domain());
    for (const text of ['Waiting for the DNS record', '_bodhinox-shop.links.brand.com', 'bodhinox-verify=abc', 'Check now', 'Remove address']) expect(pending).toContain(text);
    const agent = draw(domain(), { canEdit: false });
    for (const text of ['Check now', 'Remove address']) expect(agent).not.toContain(text);
  });

  it('says what new links start with: connected, missed once, stopped', () => {
    const active = draw(domain({ status: 'active' }));
    expect(active).toContain('New tracked links start with this address.');
    expect(active).not.toContain('Check now');
    const missed = draw(domain({ status: 'active', checkError: 'not_found', lastCheckedAt: '2027-01-01T00:00:00.000Z' }));
    expect(missed).toContain('new links use the standard address for now');
    expect(missed).not.toContain('Connected.');
    const stopped = draw(domain({ status: 'stopped', checkError: 'not_found' }));
    for (const text of ['Stopped.', 'works again on its own', 'missing when we checked twice', 'Check now']) expect(stopped).toContain(text);
    const silent = draw(domain({ status: 'active', checkError: 'dns_error', lastCheckedAt: '2027-01-01T00:00:00.000Z' }));
    expect(silent).toContain('We could not check your DNS records for 3 days or more, so new links use the standard address for now.');
    expect(silent).not.toContain('Connected.');
  });

  it('has every text in every complete language', { timeout: 60_000 }, () => {
    const states: (ShopDomainView | null)[] = [null, domain(), ...(['not_found', 'mismatch', 'dns_error', 'taken'] as const).map((checkError) => domain({ checkError })), domain({ status: 'verified' }),
      domain({ status: 'active' }), domain({ status: 'active', checkError: 'not_found' }), domain({ status: 'active', checkError: 'dns_error' }), domain({ status: 'stopped', checkError: 'not_found' }), domain({ status: 'stopped', checkError: 'mismatch' })];
    for (const locale of LOCALES) {
      for (const state of states) expect(draw(state, { locale }), locale).not.toContain('storeSite.domain');
      const { links } = messages(locale).Commerce.storeSite.domain;
      for (const key of ['invalid_domain', 'domain_needs_subdomain', 'domain_taken', 'domain_exists']) expect(links.errors[key], `${locale} ${key}`).toBeTruthy();
      expect(links.removeBody, locale).toBeTruthy();
    }
    expect(problems).toEqual([]);
  });

  it('leaves the card of the shop as it is', () => {
    const shop = draw(domain({ status: 'active', checkError: 'not_found', url: 'https://shop.brand.com' }), { purpose: 'shop' });
    for (const text of ['Your own web address', 'Connected. Your shop opens at this address.', 'We did not find your TXT record at the last check.', 'Open shop']) expect(shop).toContain(text);
  });
});
