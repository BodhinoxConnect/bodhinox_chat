import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => async () => true }));
vi.mock('./meta-ad-accounts', () => ({ MetaAdAccounts: ({ login, canEdit }: { login: { id: string }; canEdit: boolean }) => <i data-accounts-of={login.id} data-edit={canEdit} /> }));

import en from '../../../messages/en.json';
import type { LinkedPage } from '@/lib/meta-ads/pages';
import { CapiOfLogins } from './meta-ads-card';
import { MetaLogins } from './meta-logins';
import type { MetaAdsLogin, useMetaConnection } from './use-meta-connection';

const text = en.Settings.metaAds;
const login = (over: Partial<MetaAdsLogin>): MetaAdsLogin => ({
  id: 'a', status: 'active', businessId: null, adAccountId: '11', adAccountName: 'Asha Sweets Ads', adAccountCurrency: 'INR', pageId: 'p1', pageName: 'Asha Sweets',
  tokenExpiresAt: null, scopes: [], pageSubscribedAt: null, capiEnabled: false, capiDatasetId: null, capiWhatsappConfigId: null, capiAutoPurchase: false, capiAutoLead: false,
  capiDealEvents: false, insightsSyncedAt: null, leadsSyncedAt: null, lastErrorCode: null, connectedAt: null, missingScopes: { insights: [], leads: [], capi: [] }, ...over,
});
const page = (over: Partial<LinkedPage>): LinkedPage => ({ pageId: 'p1', name: 'Asha Sweets', connectionId: 'a', isFirst: true, subscribed: true, lastErrorCode: null, countryCode: null, ...over });
const second = login({ id: 'b', adAccountId: '22', adAccountName: 'Asha Cafe Ads', pageId: 'p2', pageName: 'Asha Cafe' });
const fresh = login({ id: 'n', status: 'pending', adAccountId: null, adAccountName: null, pageId: null, pageName: null });

const render = (logins: MetaAdsLogin[], pages: LinkedPage[], { multi = true, canEdit = true } = {}) => {
  const meta = {
    status: { enabled: true, manageEnabled: true, appId: '1', loginConfigId: '2', connection: logins[0], connections: logins, pages, missingScopes: logins[0].missingScopes },
    logins, multi, pending: logins.at(-1)!.status === 'pending', busy: false, choicesFailed: false, adAccountId: '', pageId: '',
    choices: { adAccounts: [{ id: '33', name: 'New Ads', currency: 'USD' }], pages: [{ id: 'p3', name: 'New Page' }] },
  } as unknown as ReturnType<typeof useMetaConnection>;
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en}><MetaLogins meta={meta} canEdit={canEdit} /></NextIntlClientProvider>);
};
const count = (html: string, part: string) => html.split(part).length - 1;

it('lists each login with its own ad accounts and Pages, and offers another one', () => {
  const html = render([login({}), second], [page({}), page({ pageId: 'p2', name: 'Asha Cafe', connectionId: 'b' }), page({ pageId: 'p9', name: 'Asha Events', connectionId: 'b', isFirst: false, countryCode: '91' })]);
  expect(count(html, 'data-testid="meta-login"')).toBe(2);
  const [a, b] = html.split('data-testid="meta-login"').slice(1);
  expect([a.includes('data-accounts-of="a"'), count(a, 'data-testid="meta-login-page"'), count(b, 'data-testid="meta-login-page"')]).toEqual([true, 1, 2]);
  expect(html).toContain(text.logins.connectAnother);
  // Only a further Page can be removed; the first goes with its login.
  expect([a.includes('More for Asha Sweets"'), b.includes('More for Asha Cafe"'), b.includes('More for Asha Events"')]).toEqual([false, false, true]);
  expect(b).toMatch(/<input[^>]*value="91"/);
  expect(html).not.toContain(text.logins.late);
});

it('says when leads of a Page come late, with Reconnect; an expired login says that instead', () => {
  expect(render([login({})], [page({ subscribed: false })])).toMatch(/meta-page-late[\s\S]*Reconnect<\/button>/);
  const expired = render([login({ status: 'token_invalid' })], [page({ subscribed: false })]);
  expect(expired).not.toContain('meta-page-late');
  expect(expired).toContain(en.Ads.setup.page.expired);
  expect(expired).toContain('data-edit="false"');
  const lacking = render([login({ missingScopes: { insights: [], leads: ['leads_retrieval'], capi: [] } })], [page({ subscribed: false })]);
  expect(lacking).toContain('leads_retrieval');
  expect(lacking).not.toContain('meta-page-late');
  expect(render([login({ missingScopes: { insights: [], leads: [], capi: [], manage: ['ads_management'] } })], [page({})])).toMatch(/Reconnect Meta and allow managing ads[\s\S]*Reconnect<\/button>/);
});

it('a new login asks for its ad account and Page; only one at a time', () => {
  const html = render([login({}), fresh], [page({})]);
  expect(html).toContain('id="meta-ad-account"');
  expect(html).toContain('id="meta-page"');
  expect(html).toContain(text.logins.newLogin);
  expect(html).not.toContain(text.logins.connectAnother);
});

it('with the switch off several logins stay listed and can end, but nothing is added', () => {
  const html = render([login({}), second], [page({ subscribed: false })], { multi: false });
  for (const gone of [text.logins.connectAnother, text.logins.addPage, 'Reconnect</button>', '<input']) expect(html).not.toContain(gone);
  expect(html).toContain('Meta ads: Asha Cafe Ads"');
});

it('a member who is not an admin only reads', () => {
  const html = render([login({ status: 'token_invalid' }), second, fresh], [page({ countryCode: '91' })], { canEdit: false });
  for (const gone of [text.logins.connectAnother, text.logins.addPage, 'Reconnect</button>', '<input', 'id="meta-page"', 'Meta ads: Asha Cafe Ads"']) expect(html).not.toContain(gone);
  expect(html).toContain('+91');
});

it('shows the conversions of each connected login, under its name only when there are several', () => {
  const html = (logins: MetaAdsLogin[]) => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}><CapiOfLogins logins={logins} canEdit busy={false} numbers={[]} onSave={async () => {}} /></NextIntlClientProvider>);
  expect(html([login({}), second])).toContain('Conversions API: Asha Cafe Ads');
  expect(html([login({}), { ...second, status: 'token_invalid' }, fresh])).not.toContain('Conversions API: ');
});
