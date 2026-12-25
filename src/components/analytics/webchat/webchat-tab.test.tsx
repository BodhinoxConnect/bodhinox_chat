// Analytics > Website chat (v1.2-w8): the page body and the Overview card render from a report.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';

const h = vi.hoisted(() => ({ attention: {} as Record<string, unknown>, asked: [] as string[] }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: 'viewer' }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string) => {
    h.asked.push(`${path}?${query}`);
    const data = path === 'webchat' ? { webchat: { totals: { sessions: 1234, chats: 56, leads: 7 } } } : path === 'attention' ? h.attention : null;
    return { data, loading: !data, error: false, status: null, retry: () => {} };
  },
}));

import { AnalyticsFiltersProvider } from '@/components/analytics/insights/context';
import { OverviewTab } from '@/components/analytics/insights/overview-tab';
import type { WebchatReport } from '@/lib/webchat/report';
import { shownOf, WebchatView } from './webchat-tab';

const w = en.Analytics.webchat;
const row = (key: string, sessions: number) => ({ key, sessions, chats: 1, leads: 0 });
const report: WebchatReport = {
  totals: { sessions: 40, chats: 10, leads: 5, leadRate: 0.125, firstReplyMedianSeconds: 75, firstReplyAnswered: 8, firstReplyUnanswered: 2 },
  previous: { sessions: 20, chats: 10, leads: 5, leadRate: 0.25, firstReplyMedianSeconds: 75, firstReplyAnswered: 8, firstReplyUnanswered: 0 },
  series: [{ key: '2026-12-01', sessions: 40, chats: 10, leads: 5 }],
  countries: [row('IN', 30), row('', 10)], devices: [row('mobile', 30), row('', 10)], browsers: [row('samsung', 40)],
  sources: [{ ...row('utm:newsletter', 20), kind: 'campaign' }, { ...row('google.com', 15), kind: 'search' }, { ...row('', 5), kind: 'direct' }],
  pages: [row('https://shop.example.com/pricing', 40)], completeFromDay: '2026-11-17',
};
const COUNTS = { unowned: 0, unread: 0, closingSoon: 0, needsTemplate: 0, failedToday: 0, switchedOff: 0 };
const widgets = [{ id: 'a', name: 'Shop', deleted: false }, { id: 'b', name: 'Blog', deleted: true }];

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const view = (props: Partial<React.ComponentProps<typeof WebchatView>> = {}) =>
  render(<WebchatView report={report} range={{ startDay: '2026-11-17', bucket: 'day' }} widgets={[]} widget="" onWidget={() => {}}
    loading={false} error={false} onRetry={() => {}} onDownload={() => {}} {...props} />);

beforeEach(() => Object.assign(h, { attention: { attention: COUNTS }, asked: [] }));

describe('website chat report page body', () => {
  it('shows the figures, the breakdowns and Unknown for what was not recorded', () => {
    const html = view();
    expect(html).toContain('data-support-area="analytics.webchat"');
    for (const label of [w.stats.visits, w.stats.chats, w.stats.leads, w.stats.leadRate, w.stats.firstReply]) expect(html).toContain(`>${label}<`);
    expect(html).toContain('>12.5%<');
    expect(html).toContain('>1m 15s<');
    expect(html).toContain('2 unanswered');
    expect(html).toContain('>+100%<');
    for (const name of ['India', w.unknownCountry, w.device.mobile, 'Samsung Internet', 'Campaign: newsletter', 'Search: google.com', w.source.direct])
      expect(html).toContain(`>${name}<`);
    expect(html).toContain('>https://shop.example.com/pricing<');
    expect(html).not.toContain('href="https://shop.example.com');
  });

  it('draws the funnel from visit to lead, each outcome as a share of visits', () => {
    const html = view();
    expect(html).toContain(`<section aria-label="${w.funnelTitle}"`);
    for (const label of [w.funnel.visits, w.funnel.chats, w.funnel.leads]) expect(html).toContain(`>${label}<`);
    expect(html).toContain('12.5% of visits');
    expect(html).toContain('25% of visits');
  });

  it('names no change when comparison is off', () => {
    const html = view({ compare: false });
    expect(html).not.toContain('>+100%<');
    expect(html).toContain('2 unanswered');
  });

  it('keeps the old figures on screen, marked, while new ones load', () => {
    const html = view({ refreshing: true });
    expect(html).toContain('data-refreshing="true"');
    expect(html).toContain('>12.5%<');
  });

  it('says earlier days are partial only when the range starts before the complete days', () => {
    expect(view()).not.toContain(w.retentionNote);
    expect(view({ range: { startDay: '2026-11-16', bucket: 'day' } })).toContain(w.retentionNote);
  });

  it('offers the widget picker only with two or more widgets', () => {
    expect(view({ widgets: widgets.slice(0, 1) })).not.toContain(`aria-label="${w.widget.label}"`);
    expect(view({ widgets })).toContain(`aria-label="${w.widget.label}"`);
    expect(view({ widgets, widget: 'b' })).toContain('Blog (removed)');
  });

  it('has an empty state, a loading state and an export error', () => {
    const empty = view({ report: { ...report, totals: { ...report.totals, sessions: 0, leadRate: null }, pages: [] } });
    expect(empty).toContain(w.empty);
    expect(empty).not.toContain(`aria-label="${w.cards.pages}"`);
    expect(view({ report: null, range: null, loading: true })).not.toContain(w.empty);
    expect(view({ report: null, range: null, error: true })).toContain('Retry');
    expect(view({ exportError: true })).toContain(w.exportFailed);
  });

  it('names no comparison period when there is none', () => {
    const range = { startDay: '2026-12-01', endDay: '2026-12-07', days: 7 };
    const previousRange = { startDay: '2026-11-24', endDay: '2026-11-30', days: 7 };
    expect(shownOf({ range, previousRange, webchat: report }).previousRange).toEqual(previousRange);
    expect(shownOf({ range, previousRange, webchat: { previous: null } }).previousRange).toBeNull();
  });
});

describe('website chat card on the Overview', () => {
  const overview = () => render(<AnalyticsFiltersProvider><OverviewTab /></AnalyticsFiltersProvider>);

  it('is absent, and asks for nothing, without webchatReport', () => {
    expect(overview()).not.toContain('/analytics/webchat');
    expect(h.asked.some((x) => x.startsWith('webchat'))).toBe(false);
  });

  it('shows the totals and the link with it', () => {
    h.attention = { attention: COUNTS, webchatReport: true };
    const html = overview();
    expect(html).toContain('href="/analytics/webchat"');
    expect(html).toContain('>1,234<');
    expect(h.asked).toContain('webchat?preset=30d&summary=1');
  });
});
