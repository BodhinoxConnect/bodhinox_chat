// Analytics > Calls (v2.0-f): the page body renders from a report, with empty, loading and error states.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import en from '../../../../messages/en.json';
import type { CallReport, CallTotals } from '@/lib/analytics/calls';
import { CallsView, publishCallsResponse } from './calls-tab';

const U = '22222222-2222-4222-8222-222222222222';
const N = '44444444-4444-4444-8444-444444444444';
const N2 = '66666666-6666-4666-8666-666666666666';
const zero: CallTotals = { incoming: 0, answered: 0, missed: 0, rejected: 0, outgoing: 0, outgoingAnswered: 0, answerRate: null, talkSeconds: 0,
  avgTalkSeconds: null, ringAvgSeconds: null, ringMedianSeconds: null, missedReturned: 0 };
const hours = (at: number, v: number) => Array.from({ length: 24 }, (_, i) => (i === at ? v : 0));
const weekHours = (day: number, at: number, v: number) => Array.from({ length: 7 }, (_, d) => hours(at, d === day ? v : 0));
const report: CallReport = {
  totals: { incoming: 12, answered: 9, missed: 2, rejected: 1, outgoing: 4, outgoingAnswered: 3, answerRate: 0.75, talkSeconds: 1250,
    avgTalkSeconds: 104, ringAvgSeconds: 9, ringMedianSeconds: 7, missedReturned: 1 },
  previous: { ...zero, incoming: 6, answered: 6, missed: 4, outgoing: 4 },
  series: [{ key: '2026-10-01', incoming: 12, answered: 9, missed: 2, outgoing: 4 }],
  byHour: { incoming: hours(9, 11), missed: hours(14, 2) },
  byWeekday: { incoming: [7, 5, 0, 0, 0, 0, 0], missed: [0, 0, 0, 0, 0, 0, 3] },
  byWeekHour: { incoming: weekHours(0, 9, 11), missed: weekHours(6, 14, 2) },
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

  it('names unnamed numbers by their place in the filter list, not by call volume', () => {
    const second = { ...report.numbers[0], id: N2, incoming: 1, answered: 1, missed: 0, rejected: 0, outgoing: 0, talkSeconds: 10, answerRate: 1 };
    // The calls list puts N first (more calls); the filter lists N2 first.
    const html = view({ report: { ...report, numbers: [report.numbers[0], second] },
      numberList: [{ id: N2, label: null, isDefault: true }, { id: N, label: null, isDefault: false }] });
    const numbers = section(html, c.numbersTitle);
    const rows = numbers.split('<tr').slice(2);
    expect(rows).toHaveLength(2);
    // Sorted by incoming: N (12 calls) first, then N2.
    expect(rows[0]).toContain('>12<');
    expect(rows[0]).toContain('>Number 2<');
    expect(rows[1]).toContain('>Number 1<');
  });

  it('hides the teammate card on a plan without advanced_reports', () => {
    const html = view({ agentsLocked: true });
    expect(section(html, c.agentsTitle)).toBe('');
    expect(html).not.toContain('>Olu<');
    expect(section(html, c.numbersTitle)).toContain('>Number 1<');
  });

  it('publishes the ranges and the number list to the shared filters', () => {
    const setShown = vi.fn();
    const setNumbers = vi.fn();
    const range = { startDay: '2026-10-01', endDay: '2026-10-07', days: 7, timezone: 'UTC' };
    const list = [{ id: N, label: null, isDefault: true }, { id: N2, label: 'Sales', isDefault: false }];
    publishCallsResponse({ range, previousRange: range, calls: report, agentsLocked: false, numbers: list }, setShown, setNumbers);
    expect(setShown).toHaveBeenCalledWith({ range, previousRange: range });
    expect(setNumbers).toHaveBeenCalledWith(list);
    setNumbers.mockClear();
    publishCallsResponse({ range, previousRange: range, calls: report, agentsLocked: false, numbers: [] }, setShown, setNumbers);
    publishCallsResponse(undefined, setShown, setNumbers);
    expect(setNumbers).not.toHaveBeenCalled();
  });

  it('switches the hour and weekday cards between incoming and missed calls', () => {
    const incoming = view();
    expect(section(incoming, c.hourTitle)).toContain('aria-label="9 AM: 11 calls"');
    expect(section(incoming, c.weekdayTitle)).toContain('>Monday<');
    expect(section(incoming, c.weekdayTitle)).toContain('>7<');
    const missed = view({ initialShow: 'missed' });
    expect(section(missed, c.hourTitle)).toContain('aria-label="2 PM: 2 calls"');
    expect(section(missed, c.hourTitle)).toContain(c.hourSubMissed);
    expect(section(incoming, c.hourTitle)).toContain(c.hourSub);
    expect(section(missed, c.hourTitle)).toContain('aria-label="9 AM: 0 calls"');
    expect(section(missed, c.weekdayTitle)).toContain('>3<');
    expect(section(missed, c.weekdayTitle)).not.toContain('>7<');
  });

  it('shows one day-by-hour grid from two weeks up, in place of the hour and weekday cards', () => {
    const html = view({ days: 30 });
    expect(section(html, c.gridTitle)).toContain('aria-label="Monday, 9 AM: 11 calls"');
    expect(section(html, c.gridTitle)).toContain(c.gridSub);
    expect(section(html, c.hourTitle)).toBe('');
    expect(section(html, c.weekdayTitle)).toBe('');
    const missed = view({ days: 30, initialShow: 'missed' });
    expect(section(missed, c.gridTitle)).toContain('aria-label="Sunday, 2 PM: 2 calls"');
    expect(section(missed, c.gridTitle)).toContain(c.gridSubMissed);
    expect(section(view({ days: 13 }), c.gridTitle)).toBe('');
  });

  it('leaves the changes out when the comparison is off, and keeps the plain notes', () => {
    const html = view({ compare: false });
    expect(html).not.toContain('>+100%<');
    expect(html).toContain('Median 7s');
    expect(html).toContain('of 2 missed calls');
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
