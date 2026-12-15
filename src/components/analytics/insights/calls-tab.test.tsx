// Analytics > Calls (v2.0-f): the page body renders from a report, with empty, loading and error states.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import type { CallReport, CallTotals } from '@/lib/analytics/calls';
import { CallsView } from './calls-tab';

const U = '22222222-2222-4222-8222-222222222222';
const N = '44444444-4444-4444-8444-444444444444';
const zero: CallTotals = { incoming: 0, answered: 0, missed: 0, rejected: 0, outgoing: 0, outgoingAnswered: 0, answerRate: null, talkSeconds: 0,
  avgTalkSeconds: null, ringAvgSeconds: null, ringMedianSeconds: null, missedReturned: 0 };
const hours = (at: number, v: number) => Array.from({ length: 24 }, (_, i) => (i === at ? v : 0));
const report: CallReport = {
  totals: { incoming: 12, answered: 9, missed: 2, rejected: 1, outgoing: 4, outgoingAnswered: 3, answerRate: 0.75, talkSeconds: 1250,
    avgTalkSeconds: 104, ringAvgSeconds: 9, ringMedianSeconds: 7, missedReturned: 1 },
  previous: { ...zero, incoming: 6, answered: 6, missed: 4, outgoing: 4 },
  series: [{ key: '2026-10-01', incoming: 12, answered: 9, missed: 2, outgoing: 4 }],
  byHour: { incoming: hours(9, 11), missed: hours(14, 2) },
  byWeekday: { incoming: [7, 5, 0, 0, 0, 0, 0], missed: [0, 0, 0, 0, 0, 0, 3] },
  agents: [{ userId: U, name: 'Olu', answered: 8, talkSeconds: 1200, avgTalkSeconds: 150 }, { userId: null, name: null, answered: 1, talkSeconds: 50, avgTalkSeconds: 50 }],
  numbers: [{ id: N, label: null, incoming: 12, answered: 9, missed: 2, rejected: 1, outgoing: 4, talkSeconds: 1250, answerRate: 0.75 }],
};

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={en} timeZone="UTC">{node}</NextIntlClientProvider>);
const view = (props: Partial<React.ComponentProps<typeof CallsView>> = {}) =>
  render(<CallsView report={report} bucket="day" loading={false} error={false} onRetry={() => {}} {...props} />);
const section = (html: string, label: string) => {
  const start = html.indexOf(`<section aria-label="${label}"`);
  return start < 0 ? '' : html.slice(start, html.indexOf('</section>', start));
};
const c = en.Analytics.calls;

describe('calls page body', () => {
  it('shows the eight figures with changes against the previous period', () => {
    const html = view();
    expect(html).toContain('data-support-area="analytics.calls"');
    for (const label of [c.stats.incoming, c.stats.answered, c.stats.missed, c.stats.answerRate, c.stats.outgoing, c.stats.talkTime,
      c.stats.ringTime, c.stats.returned]) expect(html).toContain(`>${label}<`);
    expect(html).toContain('>75%<');
    expect(html).toContain('>20m 50s<');
    expect(html).toContain('Median 7s');
    expect(html).toContain('of 2 missed calls');
    // Incoming 12 against 6 (+100%), missed 2 against 4 (−50%, good), answered 9 against 6 (+50%).
    expect(html).toContain('>+100%<');
    expect(html).toContain('>−50%<');
    expect(html).toContain('>+50%<');
    expect(html).not.toMatch(/\+?91\d{10}/);
  });

  it('lists teammates with Not recorded for calls without one, and numbers with the shared fallback name', () => {
    const html = view();
    const agents = section(html, c.agentsTitle);
    expect(agents).toContain('>Olu<');
    expect(agents).toContain(`>${c.unattributed}<`);
    const numbers = section(html, c.numbersTitle);
    expect(numbers).toContain('>Number 1<');
    expect(numbers).toContain('>75%<');
  });

  it('switches the hour and weekday cards between incoming and missed calls', () => {
    const incoming = view();
    expect(section(incoming, c.hourTitle)).toContain('aria-label="9 AM: 11 calls"');
    expect(section(incoming, c.weekdayTitle)).toContain('>Monday<');
    expect(section(incoming, c.weekdayTitle)).toContain('>7<');
    const missed = view({ initialShow: 'missed' });
    expect(section(missed, c.hourTitle)).toContain('aria-label="2 PM: 2 calls"');
    expect(section(missed, c.hourTitle)).toContain('aria-label="9 AM: 0 calls"');
    expect(section(missed, c.weekdayTitle)).toContain('>3<');
    expect(section(missed, c.weekdayTitle)).not.toContain('>7<');
  });

  it('shows empty states for a period without calls', () => {
    const html = view({ report: { ...report, totals: zero, previous: zero, series: [{ key: '2026-10-01', incoming: 0, answered: 0, missed: 0, outgoing: 0 }],
      byHour: { incoming: hours(0, 0), missed: hours(0, 0) }, byWeekday: { incoming: [0, 0, 0, 0, 0, 0, 0], missed: [0, 0, 0, 0, 0, 0, 0] }, agents: [], numbers: [] } });
    expect(section(html, c.trendTitle)).toContain(c.empty);
    expect(section(html, c.hourTitle)).toContain(c.empty);
    expect(section(html, c.agentsTitle)).toContain(c.agentsEmpty);
    expect(section(html, c.numbersTitle)).toContain(c.numbersEmpty);
    expect(html).toContain(c.footnote);
  });

  it('shows loading placeholders, and an error with Retry', () => {
    const loading = view({ report: null, loading: true });
    expect(loading).not.toContain(c.agentsEmpty);
    expect(loading).not.toContain(en.Analytics.loadFailed);
    expect(loading).toContain('animate-pulse');
    const failed = view({ report: null, error: true });
    expect(failed).toContain(en.Analytics.loadFailed);
    expect(failed).toContain(`>${en.UiPrimitives.retry}<`);
  });
});
