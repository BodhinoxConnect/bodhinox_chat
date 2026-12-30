// v2.4-h: Instagram › Insights › Account. Static rendering of the three empty states, the figures, and the
// Automations / Account control the insights page shows only while the switch is on.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { expect, it, vi } from 'vitest';
import messages from '../../../messages/en.json';
import type { AccountInsightsReport } from '@/lib/instagram/account-insights-report';

vi.mock('@/lib/auth/client', () => ({ authFetch: vi.fn() }));

import { accountNotice, AccountInsightsView, accountViewActive, InsightsViewControl } from './account-insights';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);
const t = messages.Instagram.insights.account;
const base: AccountInsightsReport = {
  account: { id: 'a', username: 'shop' }, status: 'ok', followersNow: 1250, followersChange: 40,
  series: [{ day: '2026-12-18', followersTotal: 1250, newFollowers: 12, reach: 3400 }],
  audience: { day: '2026-12-18', age: [{ key: '25-34', value: 600, share: 48 }], gender: [{ key: 'F', value: 700, share: 56 }], city: [{ key: 'Pune', value: 90, share: 7 }] },
  smallAccount: false,
};
const view = (data: AccountInsightsReport | null) => render(<AccountInsightsView data={data} loading={false} error={false} onRetry={() => {}} />);

it('says when there are no figures yet, or the permission is missing', () => {
  expect(accountNotice({ ...base, status: 'none', series: [] })).toBe('noData');
  expect(accountNotice({ ...base, account: null, status: 'none' })).toBe('noData');
  expect(accountNotice({ ...base, status: 'no_permission' })).toBe('noPermission');
  expect(accountNotice(base)).toBeNull();
  expect(view({ ...base, status: 'none', series: [] })).toContain(t.noData.title);
  const refused = view({ ...base, account: null, status: 'no_access' });
  expect(refused).toContain(t.noAccess);
  expect(refused).not.toContain(t.noData.body);
  const denied = view({ ...base, status: 'no_permission' });
  expect(denied).toContain(t.noPermission.title);
  expect(denied).not.toContain(t.reach);
});

it('says Meta shows the audience from 100 followers for a small account', () => {
  const html = view({ ...base, followersNow: 40, smallAccount: true, audience: null });
  expect(html).toContain(t.smallAccount.body);
  expect(html).toContain(t.smallAccount.title);
  expect(html).toContain(t.audienceHelp);
});

it('shows followers, the change, reach and the audience with its share', () => {
  const html = view(base);
  expect(html).toContain('1,250');
  expect(html).toContain('+40');
  expect(html).toContain('3,400');
  expect(html).toContain(t.reachHelp);
  expect(html).toContain('25-34');
  expect(html).toContain(t.genderF);
  expect(html).toContain('56%');
  expect(html).toContain('Pune');
  expect(html).not.toContain(t.smallAccount.body);
});

it('hides the Automations / Account control while the switch is off', () => {
  expect(render(<InsightsViewControl enabled={false} value="automations" onChange={() => {}} />)).toBe('');
  const html = render(<InsightsViewControl enabled value="account" onChange={() => {}} />);
  expect(html).toContain(t.viewAutomations);
  expect(html).toContain(t.viewAccount);
  // Choosing Account hides By post / By flow on the page; with the switch off the page never shows it.
  expect(accountViewActive(true, 'account')).toBe(true);
  expect(accountViewActive(true, 'automations')).toBe(false);
  expect(accountViewActive(false, 'account')).toBe(false);
});
