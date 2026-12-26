// Two versions of a flow side by side (backlog 316): nothing while the switch is off, the marks of a step that one version lacks, the
// goal, and a file with the rows shown that a spreadsheet cannot read as a formula.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ on: true, report: null as unknown, extra: {} as Record<string, unknown>, asked: [] as [string, string, boolean][], csv: [] as [string, string[], unknown[][]][], click: null as null | (() => void) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string, enabled = true) => {
    if (path === 'flow-versions') h.asked.push([path, query, enabled]);
    const data = path === 'options' ? { xlsx: false, replyTime: null, ...(h.on && { flowReports: true }) } : h.report;
    return { data, error: false, status: null, loading: false, refreshing: false, retry: () => {}, ...(path === 'flow-versions' && h.extra) };
  },
}));
vi.mock('./insights/csv', async (original) => ({
  ...(await original<typeof import('./insights/csv')>()),
  downloadCsv: (...args: [string, string[], unknown[][]]) => { h.csv.push(args); return ''; },
}));
// There is no browser here: the download is kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => { h.click = onClick ?? null; return <button type="button">{children}</button>; },
}));

import type { FlowReport } from '@/lib/analytics/flow-report';
import en from '../../../messages/en.json';
import { FlowDropOff } from './flow-dropoff';
import { AnalyticsFiltersProvider } from './insights/context';
import { toCsvText } from './insights/csv';

const F1 = '0a0a0a0a-0000-4000-8000-000000000001';
const none = { started: 0, completed: 0, handedOff: 0, timedOut: 0, pausedByAgent: 0, failed: 0, cancelled: 0, active: 0 };
const report: FlowReport = {
  flowId: F1,
  versions: [
    { ...none, id: 'v3', version: 3, live: true, started: 4, completed: 3, active: 1 },
    { ...none, id: 'v2', version: 2, live: false, started: 10, completed: 5, pausedByAgent: 2, failed: 3 },
    { ...none, id: 'none', version: null, live: false, started: 1, cancelled: 1 },
  ],
  compared: ['v3', 'v2'],
  steps: [
    { nodeKey: 'start', nodeType: 'start', has: [true, true], runs: [4, 10] },
    { nodeKey: '=HYPERLINK("x")', nodeType: null, has: [true, false], runs: [2, 0] },
    { nodeKey: 'old', nodeType: 'send_message', has: [false, true], runs: [1, 6] },
    { nodeKey: 'gone', nodeType: null, has: [false, false], runs: [0, 2] },
  ],
  goal: null,
  events: [{ id: 'e1', name: '@Bought', archived: true }],
};
const render = (flowId = F1) => {
  h.report = { range: { startDay: '2026-12-01', endDay: '2026-12-26' }, report };
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>
      <AnalyticsFiltersProvider>
        <FlowDropOff loading={false} error={false} onRetry={() => {}} flowId={flowId} onFlowChange={() => {}} flows={[{ id: F1, name: 'Shop' }]} stats={{ ...none, started: 15, dropOff: [] }} />
      </AnalyticsFiltersProvider>
    </NextIntlClientProvider>,
  );
};
const plain = (html: string) => html.split('<').map((part) => part.slice(part.indexOf('>') + 1).trim()).filter(Boolean);
/** The cells of each row of the table with this caption. */
const rows = (html: string, caption: string) => {
  const table = html.slice(html.indexOf(`>${caption}</caption>`));
  return table.slice(0, table.indexOf('</table>')).split('<tr').slice(2).map((row) => plain(`<tr${row}`));
};

beforeEach(() => Object.assign(h, { on: true, report: null, extra: {}, asked: [], csv: [], click: null }));
afterEach(() => vi.unstubAllGlobals());

describe('flow versions', () => {
  it('shows and asks nothing while the switch is off or no flow is chosen', () => {
    h.on = false;
    const off = render();
    expect(off).not.toContain(en.Analytics.flowVersions.title);
    expect(h.asked.every(([, , enabled]) => !enabled)).toBe(true);
    Object.assign(h, { on: true, asked: [] });
    expect(render('')).not.toContain(en.Analytics.flowVersions.title);
    expect(h.asked.every(([, , enabled]) => !enabled)).toBe(true);
    expect(render()).toContain(en.Analytics.flowVersions.title);
  });

  it('puts the shares beside the counts and marks a step that one version does not have', () => {
    const html = render();
    expect(rows(html, 'Results, Version 3 · Live')[1]).toEqual(['Completed', '3', '75%']);
    expect(rows(html, 'Results, Version 2')[1]).toEqual(['Completed', '5', '50%']);
    expect(rows(html, 'Results, Version 2')[4]).toEqual(['Stopped: a person replied', '2', '20%']);
    expect(rows(html, 'Steps reached, Version 3 · Live')).toEqual([
      ['start', 'start', '4', '100%'], ['=HYPERLINK(&quot;x&quot;)', 'Only in: Version 3', '2', '50%'],
      // A moved run got there before it was moved.
      ['old', 'send_message', 'Only in: Version 2', '1', '25%'], ['gone', 'Not in the versions shown', '–', '–']]);
    expect(rows(html, 'Steps reached, Version 2')[1]).toEqual(['=HYPERLINK(&quot;x&quot;)', 'Only in: Version 3', '–', '–']);
    expect(rows(html, 'All versions').map((r) => r.slice(0, 3))).toEqual([
      ['All versions together', '15', '8'], ['Version 3 · Live', '4', '3'], ['Version 2', '10', '5'], ['Without a version', '1', '0']]);
  });

  it('reads the choice from the address, and shows and downloads the goal', () => {
    vi.stubGlobal('window', { location: { search: `?flow=${F1}&version=v3&with=v2&goal=event%3Ae1&other=1` } });
    report.goal = { key: 'event:e1', reached: [2, 0], medianSeconds: [3700, null] };
    const html = render();
    report.goal = null;
    expect(h.asked[0][1]).toBe(`preset=30d&flow=${F1}&version=v3&with=v2&goal=event%3Ae1`);
    expect(rows(html, 'Results, Version 3 · Live').slice(-2)).toEqual([['Reached the goal', '@Bought (archived)', '2', '50%'], ['Middle time to the goal', '1h 1m']]);
    h.click!();
    expect(h.csv[0][0]).toBe('Shop versions 2026-12-01 2026-12-26');
  });

  it('leaves the choice of another flow in the address alone', () => {
    vi.stubGlobal('window', { location: { search: '?flow=0a0a0a0a-0000-4000-8000-000000000002&version=v9&goal=step%3Ax' } });
    render();
    expect(h.asked[0][1]).toBe(`preset=30d&flow=${F1}`);
  });

  it('never draws the figures of another flow or goal under a new name while the new ones load', () => {
    h.extra = { refreshing: true };
    const other = render(F1.replace(/1$/, '2'));
    expect(other).toContain(en.Analytics.flowVersions.title);
    expect(other).not.toContain('Results, Version 3');
    expect(h.click).toBeNull();
    // The address already asks for the step `old`; the figures are still those of the event.
    vi.stubGlobal('window', { location: { search: `?flow=${F1}&goal=step%3Aold` } });
    report.goal = { key: 'event:e1', reached: [2, 0], medianSeconds: [60, null] };
    const html = render();
    expect(rows(html, 'Results, Version 3 · Live').at(-2)).toEqual(['Reached the goal', '@Bought (archived)', '2', '50%']);
    h.click!();
    expect(h.csv).toEqual([]);
    h.extra = {};
    render();
    h.click!();
    report.goal = null;
    expect(h.csv[0][2].filter((line) => line[1] === 'Goal').map((line) => line[2])).toEqual(['@Bought (archived)', '@Bought (archived)']);
  });

  it('says in words that the server is busy, with a way to try again', () => {
    h.extra = { data: null, error: true, status: 503, refusal: { code: 'busy' } };
    const html = render();
    expect(html).toContain(en.Analytics.inboxReports.busy);
    expect(html).toContain(en.Analytics.retry);
    expect(html).not.toContain(en.Analytics.loadFailed);
  });

  it('takes nothing from an address whose flow is no id', () => {
    vi.stubGlobal('window', { location: { search: '?flow=x&version=v3' } });
    render('x');
    expect(h.asked[0][1]).toBe('preset=30d&flow=x');
  });

  it('downloads the rows shown, and no cell is a formula', () => {
    render();
    h.click!();
    const [, columns, lines] = h.csv[0];
    expect(columns).toEqual(['Version', 'Part', 'Name', 'Runs', 'Share of started', 'Middle time (seconds)', 'Note']);
    expect(lines).toHaveLength(3 * 8 + 2 * 4);
    expect(lines).toContainEqual(['Version 3', 'Result', 'Completed', 3, '75.0%', null, 'Live']);
    expect(lines).toContainEqual(['Without a version', 'Result', 'Cancelled', 1, '100.0%', null, null]);
    expect(lines).toContainEqual(['Version 2', 'Step', '=HYPERLINK("x")', null, '', null, 'Only in: Version 3']);
    const text = toCsvText(columns, lines);
    expect(text).toContain(`Version 3,Step,"'=HYPERLINK(""x"")",2,50.0%,,Only in: Version 3`);
    expect(text).not.toMatch(/(^|,)"?[=@+]/m);
  });
});
