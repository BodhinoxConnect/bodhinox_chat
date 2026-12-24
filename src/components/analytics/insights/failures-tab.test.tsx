import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ attention: null as unknown }));

vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ accountRole: null }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string) => ({ data: path === 'attention' ? h.attention : null, error: false, loading: false, retry: () => {} }),
}));

import { buildReport } from '@/lib/analytics/failures';
import { tabOf } from './analytics-header';
import { AnalyticsFiltersProvider } from './context';
import { FAILED_CHATS_HREF, FailuresView, RangeTooLong } from './failures-tab';
import { OverviewTab } from './overview-tab';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      {node}
    </NextIntlClientProvider>,
  );
const view = (report: ReturnType<typeof buildReport> | null) =>
  render(<FailuresView report={report} loading={false} error={false} onRetry={() => {}} onDownload={() => {}} />);
const section = (html: string, label: string) => {
  const start = html.indexOf(`<section aria-label="${label}"`);
  return start < 0 ? '' : html.slice(start, html.indexOf('</section>', start));
};

describe('failed messages page', () => {
  it('maps its path to the failures tab', () => {
    expect(tabOf('/analytics/failures')).toBe('failures');
  });

  it('shows the Meta limits in their own section, with their own empty text', () => {
    const html = view(buildReport([{ code: 131047, uncertain: false, chat: 2, campaign: 0 }], null));
    const limits = section(html, 'Analytics.failures.limitsTitle');
    expect(limits).toContain('Analytics.failures.limitsEmpty');
    expect(limits).toContain('href="https://business.facebook.com/latest/whatsapp_manager/"');
    expect(limits).toContain('rel="noopener noreferrer"');
    expect(section(html, 'Analytics.failures.allTitle')).toContain('FailureReasons.reasons.window_closed.title');
    expect(html).toContain(`href="${FAILED_CHATS_HREF}"`);
    expect(FAILED_CHATS_HREF).toBe('/inbox?filter=failed');
  });

  it('shows the automatic-retry column only when the report has the figure', () => {
    const rows = [{ code: 131056, uncertain: false, chat: 0, campaign: 3 }];
    expect(section(view(buildReport(rows, null)), 'Analytics.failures.limitsTitle')).not.toContain('Analytics.failures.cols.autoRetried');
    const admin = section(view(buildReport(rows, new Map([[131056, 4]]))), 'Analytics.failures.limitsTitle');
    expect(admin).toContain('Analytics.failures.cols.autoRetried');
    expect(admin).toContain('>4<');
  });

  it('draws the failures over time, chats and campaigns named, and says when nothing failed', () => {
    const rows = [{ code: 131047, uncertain: false, chat: 2, campaign: 1, day: '2026-10-02' }];
    const keys = ['2026-10-01', '2026-10-02'];
    const trend = section(view(buildReport(rows, null, keys)), 'Analytics.failures.trendTitle');
    expect(trend).toContain('Analytics.failures.stats.chat');
    expect(trend).toContain('Analytics.failures.stats.campaign');
    expect(trend).toContain('Analytics.showTable');
    expect(trend).not.toContain('Analytics.failures.allEmpty');
    expect(section(view(buildReport([], null, keys)), 'Analytics.failures.trendTitle')).toContain('Analytics.failures.allEmpty');
    // Failures with no series behind them: the chart is left out rather than shown empty.
    expect(view(buildReport(rows, null))).not.toContain('Analytics.failures.trendTitle');
  });

  it('says the range is too long once, with no Retry', () => {
    const html = render(<RangeTooLong />);
    expect(html).toContain('Analytics.failures.rangeTooLong');
    expect(html).not.toContain('Analytics.failures.limitsTitle');
  });

  it('links an action only when it has a fixed page', () => {
    const html = view(buildReport([{ code: 131042, uncertain: false, chat: 1, campaign: 0 }, { code: 131047, uncertain: false, chat: 1, campaign: 0 }], null));
    expect(html).toContain('href="https://business.facebook.com/latest/billing_hub/"');
    expect(html).not.toContain('FailureReasons.actions.send_template');
  });
});

describe('overview link to the failure report', () => {
  const counts = { unowned: 0, unread: 0, closingSoon: 0, needsTemplate: 0, failedToday: 0, switchedOff: 0, switchedOffNames: [] };
  const overview = () => render(<AnalyticsFiltersProvider><OverviewTab /></AnalyticsFiltersProvider>);

  it('renders nothing when the attention report does not mention it', () => {
    h.attention = { attention: counts };
    expect(overview()).not.toContain('/analytics/failures');
  });

  it('links to the report when the attention report says it is on', () => {
    h.attention = { attention: counts, failureReport: true };
    expect(overview()).toContain('href="/analytics/failures"');
  });

  it('links to the Calls page only when the attention report says calling is on (v2.0-f), beside the failure link', () => {
    h.attention = { attention: counts, failureReport: true };
    expect(overview()).not.toContain('/analytics/calls');
    h.attention = { attention: counts, callReport: true };
    expect(overview()).toContain('href="/analytics/calls"');
    expect(overview()).not.toContain('/analytics/failures');
    h.attention = { attention: counts, failureReport: true, callReport: true };
    const both = overview();
    expect(both).toMatch(/<div class="flex gap-3"><a [^>]*href="\/analytics\/failures"[\s\S]*href="\/analytics\/calls"/);
  });
});
