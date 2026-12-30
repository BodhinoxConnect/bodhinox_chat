import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ path: '/analytics' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()), usePathname: () => nav.path,
}));
vi.mock('@/components/analytics/range-picker', async (original) => ({
  ...(await original<typeof import('@/components/analytics/range-picker')>()),
  NumberFilter: () => <span data-number-filter="" />,
}));

import { AuthContext } from '@/hooks/use-auth';
import { automationHref } from './campaigns-tab';
import { BarList, durationAxisMax, Legend, niceMax, smoothPath } from './charts';
import { AnalyticsHeader, tabOf } from './analytics-header';
import { AnalyticsFiltersProvider } from './context';
import { csvCell, slug, toCsvText } from './csv';
import { deltaOf } from './format';
import { SortableTable } from './parts';
import { TodayTiles, widgetDays } from './workspace-widgets';

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      {node}
    </NextIntlClientProvider>,
  );

describe('analytics redesign helpers', () => {
  it('reports change against the previous period, with lower-is-better durations', () => {
    expect(deltaOf(null, 3)).toEqual({ kind: 'none' });
    expect(deltaOf(5, 0)).toEqual({ kind: 'new' });
    expect(deltaOf(0, 0)).toEqual({ kind: 'same' });
    expect(deltaOf(100, 100.2)).toEqual({ kind: 'same' });
    expect(deltaOf(150, 100)).toEqual({ kind: 'change', percent: 50, good: true });
    expect(deltaOf(150, 100, true)).toEqual({ kind: 'change', percent: 50, good: false });
    expect(deltaOf(50, 100, true)).toMatchObject({ good: true });
  });

  it('today has a place per tile it will show, and no empty cell without the area Deals', () => {
    const tiles = (deals: 'viewer' | null) => {
      const html = render(<AuthContext.Provider value={{ accountRole: 'agent', access: { name: 'Sales', role: 'agent', levels: { deals } } } as never}><TodayTiles /></AuthContext.Provider>);
      return [html.match(/^<div class="([^"]*)"/)![1], html.split('rounded-xl border border-border bg-card').length - 1];
    };
    expect(tiles('viewer')).toEqual(['grid grid-cols-2 gap-3 lg:grid-cols-4', 4]);
    const [grid, places] = tiles(null);
    expect(places).toBe(3);
    expect(grid).toContain('lg:grid-cols-3');
    expect(grid).toContain(':last-child]:col-span-2');
  });

  it('writes formula-safe CSV with a BOM', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('@cmd')).toBe("'@cmd");
    // A computed number stays a number, also below zero; the same characters as text do not.
    expect([csvCell(-13), csvCell(-0.5), csvCell('-13'), csvCell('+1'), csvCell(-Infinity), csvCell(new Date(NaN))]).toEqual(['-13', '-0.5', "'-13", "'+1", "'-Infinity", 'Invalid Date']);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(null)).toBe('');
    expect(toCsvText(['A', 'B'], [[1, '-2']])).toBe("﻿A,B\r\n1,'-2\r\n");
    expect(slug('Team · 2026-11-01')).toBe('team-2026-11-01');
  });

  it('rounds chart axes up to 1, 2 or 5 steps', () => {
    expect(niceMax(0)).toBe(4);
    expect(niceMax(37)).toBe(40);
    expect(niceMax(41)).toBe(80);
    expect(niceMax(0.3, false)).toBeCloseTo(0.4);
  });

  it('uses time steps on a duration axis, and does not let one extreme wait flatten the rest', () => {
    expect(durationAxisMax([])).toBe(20);
    expect(durationAxisMax([700, null, 300])).toBe(1_200);
    expect(durationAxisMax([...Array(19).fill(240), 1_500_000])).toBe(480);
  });

  it('draws a smooth line that never leaves the range of its points', () => {
    expect(smoothPath([[0, 0], [10, 5]])).toBe('M0.0 0.0L10.0 5.0');
    const path = smoothPath([[0, 10], [10, 10], [20, 0], [30, 10]]);
    const ys = [...path.matchAll(/[\d.]+ ([\d.]+)/g)].map((m) => Number(m[1]));
    expect(Math.min(...ys)).toBe(0);
    expect(Math.max(...ys)).toBe(10);
  });

  it('links each automation to where it is edited, and maps paths to tabs', () => {
    expect(automationHref({ id: 'f', kind: 'flow', channel: 'any' })).toBe('/flows/f');
    expect(automationHref({ id: 'r', kind: 'rule', channel: 'instagram' })).toBe('/instagram/automations/r/edit');
    expect(automationHref({ id: 'r', kind: 'rule', channel: 'whatsapp' })).toBe('/whatsapp/automations/r/edit');
    expect(automationHref({ id: 's', kind: 'sequence', channel: 'instagram' })).toBe('/instagram/sequences/s');
    expect(automationHref({ id: 's', kind: 'sequence', channel: 'whatsapp' })).toBe('/automation/sequences');
    expect(tabOf('/analytics')).toBe('overview');
    expect(tabOf('/analytics/custom')).toBe('custom');
    expect(tabOf('/analytics/team')).toBe('team');
    expect(tabOf('/analytics/unknown')).toBe('overview');
    expect(tabOf('/analytics/calls')).toBe('calls');
    expect(tabOf('/analytics/webchat')).toBe('webchat');
    expect(tabOf('/analytics/sales')).toBe('sales');
    expect(tabOf('/analytics/spend')).toBe('spend');
  });

  it('hides the channel menu and the number filter on the Website chat tab (v1.2-w8)', () => {
    nav.path = '/analytics/webchat';
    const html = render(<AnalyticsFiltersProvider><AnalyticsHeader /></AnalyticsFiltersProvider>);
    expect(html).toContain('Analytics.insights.tabs.webchat.title');
    expect(html).not.toContain('aria-label="Analytics.channel.label"');
    expect(html).not.toContain('data-number-filter');
  });

  it.each(['sales', 'spend'])('leaves only the period on the %s tab (backlog 319, 321)', (tab) => {
    nav.path = `/analytics/${tab}`;
    const html = render(<AnalyticsFiltersProvider><AnalyticsHeader /></AnalyticsFiltersProvider>);
    expect(html).toContain(`Analytics.insights.tabs.${tab}.title`);
    expect(html).toContain('aria-label="Analytics.range.label"');
    for (const gone of ['aria-label="Analytics.channel.label"', 'data-number-filter', 'Analytics.kit.compare']) expect(html).not.toContain(gone);
  });

  it('hides the channel menu and always shows the number filter on the Calls tab (v2.0-f)', () => {
    const header = (path: string) => {
      nav.path = path;
      return render(<AnalyticsFiltersProvider><AnalyticsHeader /></AnalyticsFiltersProvider>);
    };
    const calls = header('/analytics/calls');
    expect(calls).toContain('Analytics.insights.tabs.calls.title');
    expect(calls).not.toContain('aria-label="Analytics.channel.label"');
    expect(calls).toContain('data-number-filter');
    const overview = header('/analytics');
    expect(overview).toContain('aria-label="Analytics.channel.label"');
    expect(overview).toContain('data-number-filter');
  });

  it('offers the comparison, on by default, except where no earlier period is loaded', () => {
    const header = (path: string) => {
      nav.path = path;
      return render(<AnalyticsFiltersProvider><AnalyticsHeader /></AnalyticsFiltersProvider>);
    };
    for (const path of ['/analytics', '/analytics/calls', '/analytics/webchat']) {
      expect(header(path)).toMatch(/aria-pressed="true"[^>]*>(?:(?!<\/button>).)*Analytics\.kit\.compare/);
    }
    expect(header('/analytics/failures')).not.toContain('Analytics.kit.compare');
    expect(header('/analytics/message-log')).not.toContain('Analytics.kit.compare');
  });
});

describe('workspace widgets', () => {
  it('load the 7, 30 or 90 days closest to the picked range', () => {
    expect(widgetDays({ preset: 'today' })).toBe(7);
    expect(widgetDays({ preset: 'last_week' })).toBe(7);
    expect(widgetDays({ preset: '30d' })).toBe(30);
    expect(widgetDays({ preset: 'last_month' })).toBe(30);
    expect(widgetDays({ preset: '90d' })).toBe(90);
    expect(widgetDays({ preset: 'custom', from: '2026-11-01', to: '2026-11-05' })).toBe(7);
    expect(widgetDays({ preset: 'custom', from: '2026-11-01', to: '2026-11-25' })).toBe(30);
    expect(widgetDays({ preset: 'custom', from: '2026-08-01', to: '2026-11-25' })).toBe(90);
    expect(widgetDays({ preset: 'custom' })).toBe(30);
  });
});

describe('analytics redesign parts', () => {
  it('sorts a table by its initial column with aria-sort, and limits rows', () => {
    const rows = [{ id: 'a', n: 1 }, { id: 'b', n: 3 }, { id: 'c', n: 2 }];
    const html = render(
      <SortableTable caption="T" rows={rows} rowKey={(r) => r.id} initial={{ key: 'n', dir: -1 }} limit={2}
        columns={[{ key: 'id', label: 'Id', sort: (r) => r.id, cell: (r) => r.id }, { key: 'n', label: 'N', numeric: true, sort: (r) => r.n, cell: (r) => `n${r.n}` }]} />,
    );
    expect(html).toContain('aria-sort="descending"');
    expect(html.indexOf('n3')).toBeLessThan(html.indexOf('n2'));
    expect(html).not.toContain('n1');
    // Phones get stacked rows and a sort menu instead of a wide table to drag sideways.
    expect(html).not.toContain('min-w-[560px]');
    expect(html).toContain('data-label="N"');
    expect(html).toContain('role="columnheader"');
    expect(html).toContain('Analytics.kit.table.sortBy');
  });

  it('keeps the last visible series on and renders bar list links', () => {
    const legend = render(<Legend series={[{ key: 'a', name: 'A', color: 'red' }, { key: 'b', name: 'B', color: 'blue' }]} hidden={new Set(['b'])} onToggle={() => {}} />);
    expect(legend).toContain('aria-pressed="true" aria-disabled="true"');
    expect(legend).toContain('aria-pressed="false"');
    const bars = render(<BarList label="L" rows={[{ key: 'x', name: 'Welcome', value: 5, text: '5', href: '/flows/x', action: 'Open Welcome' }]} />);
    expect(bars).toContain('href="/flows/x"');
    expect(bars).toContain('aria-label="Open Welcome"');
    const many = render(<BarList label="L" limit={2} rows={['a', 'b', 'c'].map((key) => ({ key, name: key, value: 1, text: `t${key}`, share: '33%' }))} />);
    expect(many.match(/>33%</g)).toHaveLength(2);
    expect(many).toContain('Analytics.kit.bars.showAll');
  });
});
