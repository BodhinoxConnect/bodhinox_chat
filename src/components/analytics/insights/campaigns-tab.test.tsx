// Analytics > Campaigns by role: orders are closed to viewers, so nothing on the screen may say there were none.
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'owner', reports: {} as Record<string, unknown> }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: h.role }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string) => ({ data: h.reports[path] ?? null, error: false, loading: false, refreshing: false, retry: () => {} }),
}));

import en from '../../../../messages/en.json';
import { CampaignsTab } from './campaigns-tab';
import { AnalyticsFiltersProvider } from './context';
import { MessageCostsCard } from './message-costs-card';

const words = en.Analytics.insights.campaigns;
const range = { startDay: '2026-10-01', endDay: '2026-10-31', days: 31, timezone: 'UTC' };
const counts = { sent: 10, delivered: 9, read: 5, replied: 1, clicked: 1, failed: 1 };
const answers = { sent: 10, delivered: 9 };
const render = (role: string, node = <CampaignsTab />) => {
  h.role = role;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en} onError={() => {}}>
      <AnalyticsFiltersProvider>{node}</AnalyticsFiltersProvider>
    </NextIntlClientProvider>,
  );
};

describe('campaign results', () => {
  it('leaves orders and revenue out for a viewer and keeps them from agent up', () => {
    const broadcast = { id: 'b1', name: 'Diwali', templateName: 'offer', at: '2026-10-05T05:00:00Z', channel: 'whatsapp', ...counts };
    h.reports = { campaigns: { range, funnel: { totals: counts, answers, broadcasts: [broadcast] }, previous: { totals: counts, answers, count: 1 } } };
    const texts = [words.ordered, words.cols.orders, words.cols.revenue];
    const viewer = render('viewer'), agent = render('agent');
    expect(viewer).toContain('Diwali');
    for (const text of texts) {
      expect(viewer, text).not.toContain(`>${text}<`);
      expect(agent, text).toContain(`>${text}<`);
    }
    expect(viewer).not.toContain(words.salesNone);
  });

  it('adds the messages by tag only when the server says the campaign reports are on', () => {
    const answer = { range, funnel: { totals: counts, broadcasts: [] }, previous: { totals: counts, count: 0 } };
    h.reports = { campaigns: answer };
    const off = render('viewer');
    h.reports = { campaigns: { ...answer, reports: true } };
    const on = render('viewer');
    expect(on.length).toBeGreaterThan(off.length);
    expect(on.split('h-64 w-full').length).toBe(off.split('h-64 w-full').length + 1);
  });
});

describe('reply rate', () => {
  it('is a share of the campaigns whose answers are counted, as the server says, and an Instagram campaign shows a dash', () => {
    const at = '2026-10-05T05:00:00Z';
    const report = (channel: string) => ({ range, funnel: { totals: { ...counts, delivered: 100, replied: 4 }, answers: { sent: 20, delivered: 16 },
      broadcasts: [{ id: 'b1', name: 'Diwali', templateName: '', at, channel, ...counts, replied: 0 }] }, previous: { totals: counts, answers, count: 1 } });
    h.reports = { campaigns: report('whatsapp') };
    const whatsapp = render('viewer');
    h.reports = { campaigns: report('instagram') };
    const instagram = render('viewer');
    // 4 of 16, not of the 100 delivered in all.
    for (const html of [whatsapp, instagram]) expect(html).toContain('25.0%');
    expect(whatsapp).toContain('0.0%');
    expect(instagram).not.toContain('>0.0%');
  });
});

describe('message costs', () => {
  const card = (firstDay: string | null, gaps?: { waiting: number; never: number; open: boolean }) => {
    h.reports = { 'message-costs': { range, costs: { categories: [], totals: [], free: { customerService: 0, entryPoint: 0, other: 0 }, syncedAt: null, firstDay, gaps, billingUrl: 'https://x.test' } } };
    return render('owner', <MessageCostsCard query="" />);
  };
  it('says from which day Meta figures are stored when the period starts earlier', () => {
    expect(card('2026-10-12')).toContain('Meta figures from Oct 12, 2026');
    for (const day of ['2026-10-01', '2026-09-20', null]) expect(card(day)).not.toContain('Meta figures from');
  });
  it('says how many days are not in the figures, and only then', () => {
    expect(card(null, { waiting: 4, never: 0, open: false })).toContain('4 days of this period have no figures here.');
    const last = card(null, { waiting: 0, never: 2, open: true });
    expect(last).toContain('2 days of this period have no figures and may never have any.');
    expect(last).toContain('The figures of the last days can still change.');
    expect(last).not.toContain('added month by month');
    expect(card(null)).not.toContain('no figures here');
  });
});
