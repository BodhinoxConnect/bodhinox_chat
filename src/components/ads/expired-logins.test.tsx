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
import { ExpiredLogins, usableAccounts } from './expired-logins';

const login = (id: string, status: string, manage: string[] = []) => ({ id, status, adAccountName: `Shop ${id}`, missingScopes: { insights: [], leads: [], capi: [], manage } }) as unknown as MetaAdsLogin;
const account = (adAccountId: string, connectionId?: string) => ({ adAccountId, connectionId, isPrimary: false }) as LinkedAdAccount;
beforeEach(() => { h.multi = true; });

it('offers the ad accounts of logins that work and may manage ads; with one login all, as before', () => {
  const accounts = [account('1', 'a'), account('2', 'b'), account('3', 'c'), account('4', 'b')];
  expect(usableAccounts(accounts, [login('a', 'token_invalid'), login('b', 'active'), login('c', 'active', ['ads_management'])]).map((a) => a.adAccountId)).toEqual(['2', '4']);
  const one = [account('1')];
  expect(usableAccounts(one, undefined)).toBe(one);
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
