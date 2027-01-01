// Several Facebook logins on the Ads page: which ad accounts something can be made in, and who is told which login expired.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ multi: true }));
vi.mock('@/components/settings/use-meta-connection', () => ({
  loginName: (l: { adAccountName: string }) => l.adAccountName,
  useMetaConnection: () => ({ multi: h.multi, busy: false, status: {}, reconnect: vi.fn() }),
}));

import en from '../../../messages/en.json';
import type { MetaAdsLogin } from '@/components/settings/use-meta-connection';
import type { LinkedAdAccount } from '@/lib/meta-ads/accounts';
import { ExpiredLogins, pageNameOf, usableAccounts } from './expired-logins';

const login = (id: string, status: string, manage: string[] = [], create = manage) => ({ id, status, adAccountName: `Shop ${id}`, pageName: `Page ${id}`, missingScopes: { insights: [], leads: [], capi: [], manage, create } }) as unknown as MetaAdsLogin;
const account = (adAccountId: string, connectionId?: string) => ({ adAccountId, connectionId, isPrimary: false }) as LinkedAdAccount;
beforeEach(() => { h.multi = true; });

it('offers the ad accounts of logins that work and may manage ads; with one login all, as before', () => {
  const accounts = [account('1', 'a'), account('2', 'b'), account('3', 'c'), account('4', 'b')];
  expect(usableAccounts(accounts, [login('a', 'token_invalid'), login('b', 'active'), login('c', 'active', ['ads_management'])]).map((a) => a.adAccountId)).toEqual(['2', '4']);
  const one = [account('1')];
  expect(usableAccounts(one, undefined)).toBe(one);
});

it('offers no ad in an ad account whose login may not make ads, but still an audience; and names the Page of the chosen one', () => {
  const accounts = [account('1', 'a'), account('2', 'b')];
  const logins = [login('a', 'active', [], ['pages_manage_ads']), login('b', 'active')];
  expect(usableAccounts(accounts, logins, 'create').map((a) => a.adAccountId)).toEqual(['2']);
  expect(usableAccounts(accounts, logins)).toHaveLength(2);
  expect(usableAccounts(accounts, undefined, 'create')).toBe(accounts);
  expect(accounts.map((a) => pageNameOf(a, logins, 'First Page'))).toEqual(['Page a', 'Page b']);
  expect(pageNameOf(account('1'), undefined, 'First Page')).toBe('First Page');
});

it('says which login may not make ads, with Reconnect, only to those who can add ads', () => {
  const html = (canMake: boolean) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Ads: en.Ads, Settings: { metaAds: en.Settings.metaAds } }}>
      <ExpiredLogins logins={[login('a', 'active', [], ['pages_manage_ads']), login('b', 'active')]} isAdmin canMake={canMake} onChanged={() => {}} onSetup={() => {}} />
    </NextIntlClientProvider>);
  expect(html(true).match(/data-testid="ads-login-limited"/g)).toHaveLength(1);
  expect(html(true)).toMatch(/Shop a<.*Reconnect Meta and allow managing ads.*>Reconnect<\/button>/);
  expect(html(true)).not.toContain('Shop b');
  expect(html(false)).toBe('');
});

it('names each expired login, with Reconnect for admins where it can be renewed in place', () => {
  const html = (isAdmin: boolean) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ Ads: en.Ads, Settings: { metaAds: en.Settings.metaAds } }}>
      <ExpiredLogins logins={[login('a', 'token_invalid'), login('b', 'active'), login('c', 'token_invalid')]} isAdmin={isAdmin} onChanged={() => {}} onSetup={() => {}} />
    </NextIntlClientProvider>);
  expect(html(true).match(/data-testid="ads-login-expired"/g)).toHaveLength(2);
  expect(html(true)).toMatch(/Shop a<.*Shop c</);
  expect(html(true)).not.toContain('Shop b');
  expect(html(true).match(/>Reconnect<\/button>/g)).toHaveLength(2);
  expect(html(false)).not.toContain('<button');
  h.multi = false;
  expect(html(true)).not.toContain('>Reconnect<');
  expect(html(true).match(/<button/g)).toHaveLength(2);
});
