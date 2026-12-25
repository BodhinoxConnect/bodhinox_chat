import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, asked: [] as string[] }));

vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: (path: string, query: string) => {
    h.asked.push(`${path}?${query}`);
    return { data: null, error: false, loading: false, retry: () => {}, ...h.report };
  },
}));

import { AnalyticsFiltersProvider } from './context';
import { PointChats, type ChartPoint } from './point-sheet';

const point: ChartPoint = { metric: 'new', group: 'day', key: '2026-10-02', title: '2 Oct' };
const row = { id: 'a b', channel: 'whatsapp', status: 'closed', name: null, phone: '+91 98•••••210', at: '2026-10-02T09:00:00Z' };
const render = (expected?: number, at: ChartPoint = point) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{}} onError={() => {}} getMessageFallback={({ namespace, key }) => `${namespace}.${key}`}>
      <AnalyticsFiltersProvider><PointChats point={at} expected={expected} /></AnalyticsFiltersProvider>
    </NextIntlClientProvider>,
  );

describe('chats behind a chart point', () => {
  beforeEach(() => { h.report = {}; h.asked = []; });

  it('asks for the point with the page range, and the point channel when it has one', () => {
    h.report = { loading: true };
    render(undefined, { ...point, channel: 'instagram' });
    const [path, query] = h.asked.find((a) => a.startsWith('point?'))!.split('?');
    expect(path).toBe('point');
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual({ preset: '30d', metric: 'new', group: 'day', key: '2026-10-02', channel: 'instagram' });
  });

  it('links each row to its chat and falls back to the phone', () => {
    h.report = { data: { rows: [row], more: false } };
    const html = render(1);
    expect(html).toContain('href="/inbox?c=a%20b"');
    expect(html).toContain('+91 98•••••210');
    expect(html).toContain('Analytics.point.status.closed');
    expect(html).not.toContain('Analytics.point.hidden');
    expect(html).not.toContain('Analytics.point.newest');
  });

  it('says when chats are hidden, or when only the newest are shown', () => {
    h.report = { data: { rows: [row], more: false } };
    expect(render(3)).toContain('Analytics.point.hidden');
    h.report = { data: { rows: [row], more: true } };
    const html = render(80);
    expect(html).toContain('Analytics.point.newest');
    expect(html).not.toContain('Analytics.point.hidden');
  });

  it('has an empty state and an error state', () => {
    h.report = { data: { rows: [], more: false } };
    expect(render(2)).toContain('Analytics.point.empty');
    h.report = { error: true };
    expect(render()).toContain('role="alert"');
  });
});
