// Analytics > Sales (backlog 319): each person's line, currencies apart, own figures only for a member, and what the page
// says when something is missing.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, queries: [] as string[], csv: [] as unknown[][], clicks: [] as (() => void)[] }));
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => ({ defaultCurrency: 'INR' }) }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string) => {
    if (path !== 'sales') return { data: null, error: false, status: null, loading: false, refreshing: false, retry: () => {} };
    h.queries.push(query);
    return { data: null, error: false, status: null, loading: false, refreshing: false, retry: () => {}, ...h.report };
  },
}));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));

// There is no browser here: the page's own buttons (the two downloads) are kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (onClick && !disabled) h.clicks.push(onClick);
    return <button type="button" disabled={disabled}>{children}</button>;
  },
}));

vi.mock('@/components/billing/feature-locked', () => ({ FeatureLocked: ({ feature }: { feature: string }) => <p>locked: {feature}</p> }));

import type { SalesReport } from '@/lib/analytics/sales';
import en from '../../../../messages/en.json';
import { AnalyticsFiltersProvider } from './context';
import { SalesTab } from './sales-tab';

const t = en.Analytics.sales;
const inr = (total: number, count = 1) => ({ currency: 'INR', count, total });
const usd = (total: number, count = 1) => ({ currency: 'USD', count, total });
const sales: SalesReport = {
  pipelines: [{ id: 'p1', name: 'Retail' }, { id: 'p2', name: 'Wholesale' }], pipelineId: 'p1', scope: 'all',
  closed: { won: 4, lost: 2, value: [inr(1500, 3), usd(70)], winRate: 67 },
  people: [
    { key: 'a', name: 'Asha', won: 2, lost: 1, value: [inr(1200), usd(70)], winRate: 67 },
    { key: 'unassigned', name: null, won: 1, lost: 0, value: [inr(200)], winRate: 100 },
    { key: 'former', name: null, won: 1, lost: 1, value: [inr(100)], winRate: 50 },
  ],
  created: 10, unknown: 2,
  stages: [
    { key: 's1', name: 'New', reached: 8, moved: 5, medianSeconds: 7200, open: 2, closed: 1 },
    { key: 's2', name: 'Offer', reached: 3, moved: 0, medianSeconds: null, open: 3, closed: 0 },
    { key: 'deleted', name: null, reached: 1, moved: 1, medianSeconds: 60, open: 0, closed: 0 },
  ],
};
const range = { startDay: '2026-12-01', endDay: '2026-12-26', days: 26, timezone: 'UTC' };
const tree = () => (
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><AnalyticsFiltersProvider><SalesTab /></AnalyticsFiltersProvider></NextIntlClientProvider>
);
const render = (report: Partial<SalesReport> | null = {}, extra: object = {}) => {
  h.report = { data: report && { range, sales: { ...sales, ...report } }, ...extra };
  return renderToStaticMarkup(tree());
};
/** The text of each row of the table with this caption. */
const rows = (html: string, caption: string) => {
  const table = html.slice(html.indexOf(`<caption class="sr-only">${caption}`));
  return [...table.slice(0, table.indexOf('</table>')).matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].slice(1)
    .map((m) => [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => c[1].split(/<[^>]+>/).join('')));
};

beforeEach(() => Object.assign(h, { report: {}, queries: [], csv: [], clicks: [] }));

describe('sales page', () => {
  it('shows each person with one column per currency, and unassigned and former people by name', () => {
    const html = render();
    expect(rows(html, t.peopleTitle)).toEqual([
      ['Asha', '2', '₹1,200', '$70', '1', '67%'], ['Unassigned', '1', '₹200', '$0', '0', '100%'], [t.former, '1', '₹100', '$0', '1', '50%']]);
    expect(html).toContain('₹1,500 · $70');
    expect(html).toContain(t.valueNote);
    expect(html).not.toContain(t.own);
    expect(render({ scope: 'own' })).toContain(t.own);
  });

  it('shows how far leads got, the deleted stage, and what is not known', () => {
    const html = render();
    const funnel = html.slice(html.indexOf('<ol'), html.indexOf('</ol>')).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
    expect(funnel).toBe('|Leads created|10|New|8|80% of leads created|Offer|3|30% of leads created|Deleted stage|1|10% of leads created|Not known|2|20% of leads created|');
    expect(rows(html, t.timeTitle)).toEqual([['New', '8', '5', '2h 0m', '2', '1'], ['Offer', '3', '0', '–', '3', '0'], ['Deleted stage', '1', '1', '1m 0s', '0', '0']]);
    expect(html).toContain('2 leads are not known');
    expect(render({ unknown: 0 })).not.toContain('not known');
  });

  it('says what to do without a pipeline, without leads and with too many', () => {
    expect(render({ pipelines: [], pipelineId: null })).toContain(t.noPipelineHint);
    const empty = render({ closed: { won: 0, lost: 0, value: [], winRate: null }, people: [], created: 0, unknown: 0 });
    expect(empty).toContain(t.peopleEmpty);
    expect(empty).toContain(t.funnelEmpty);
    expect(render(null, { error: true, status: 402 })).toBe('<p>locked: advanced_reports</p>');
    expect(render(null, { error: true, status: 500 })).toContain(en.Analytics.loadFailed);
  });

  it('keeps the pipelines beside "too many leads", also when that is the first answer', () => {
    const html = render(null, { error: true, status: 400, refusal: { code: 'range_too_long', pipelines: sales.pipelines, pipelineId: 'p1' } });
    expect(html).toContain(t.tooMany);
    expect(html).toContain(`aria-label="${t.pipeline}"`);
    expect(html).not.toContain(t.peopleTitle);
  });

  it('shows the general error for any other refused request', () => {
    for (const refusal of [{ error: 'Range is in the future' }, null]) {
      const html = render(null, { error: true, status: 400, refusal });
      expect(html).not.toContain(t.tooMany);
      expect(html).toContain(en.Analytics.loadFailed);
    }
  });

  it('offers the pipeline only when there is a choice', () => {
    expect(render()).toContain(`aria-label="${t.pipeline}"`);
    expect(render({ pipelines: [sales.pipelines[0]] })).not.toContain(`aria-label="${t.pipeline}"`);
    expect(h.queries[0]).toBe('preset=30d');
  });

  it('downloads the rows of both tables as shown', () => {
    render();
    expect(h.clicks).toHaveLength(2);
    for (const click of h.clicks) click();
    expect(h.csv).toEqual([
      ['sales people Retail p1 2026-12-01 2026-12-26', [en.Analytics.insights.team.cols.member, t.won, 'Value (INR)', 'Value (USD)', t.lost, t.winRate],
        [['Asha', 2, 1200, 70, 1, '67%'], ['Unassigned', 1, 200, 0, 0, '100%'], [t.former, 1, 100, 0, 1, '50%']]],
      ['sales stages Retail p1 2026-12-01 2026-12-26', [t.stage, t.reached, t.moved, t.timeSeconds, t.openHere, t.closedHere],
        [['New', 8, 5, 7200, 2, 1], ['Offer', 3, 0, '', 3, 0], ['Deleted stage', 1, 1, 60, 0, 0], ['Not known', 2, '', '', '', '']]],
    ]);
    h.clicks = [];
    render({ people: [], created: 0 });
    expect(h.clicks).toEqual([]);
  });
});
