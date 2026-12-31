// Messages outside campaigns by tag (backlog 312): the total apart from the lines, the download, and what the block says when it cannot answer.
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, asked: 0, csv: [] as unknown[][], clicks: [] as (() => void)[] }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: () => { h.asked += 1; return { data: null, error: false, status: null, refusal: null, loading: false, refreshing: false, retry: () => {}, ...h.report }; },
}));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (onClick && !disabled) h.clicks.push(onClick);
    return <button type="button" disabled={disabled}>{children}</button>;
  },
}));

import type { MessagesByTag as Report } from '@/lib/analytics/campaign-reports';
import en from '../../../../messages/en.json';
import { MessagesByTag, MessagesByTagBody } from './messages-by-tag';

const report = (over: Partial<Report> = {}): Report => ({
  limited: false, messages: 15, customers: 5, untagged: { messages: 4, customers: 1 }, more: 0,
  tags: [{ id: 'a', name: '=VIP', messages: 8, customers: 2 }, { id: 'b', name: 'New', messages: 6, customers: 3 }], ...over,
});
const wrap = (node: ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}>{node}</NextIntlClientProvider>).split(/<[^>]+>/).filter(Boolean).join(' ');
const render = (over?: Partial<Report>) => {
  if (over) h.report = { data: { range: { startDay: '2026-10-01', endDay: '2026-10-07' }, report: report(over) } };
  return wrap(<MessagesByTagBody query="preset=7d" />);
};
beforeEach(() => Object.assign(h, { report: {}, asked: 0, csv: [], clicks: [] }));

describe('messages by tag', () => {
  it('keeps the total apart from the lines, with a line for no tag, and downloads the same', () => {
    const html = render({});
    for (const part of ['15 messages to 5 customers', '=VIP', 'No tag', 'do not add up to the total']) expect(html).toContain(part);
    expect(html).not.toContain(en.Analytics.campaignReports.limited);
    h.clicks[0]();
    expect(h.csv).toEqual([['messages by tag 2026-10-01 2026-10-07', ['Tag', 'Messages sent', 'Customers'], [['=VIP', 8, 2], ['New', 6, 3], ['No tag', 4, 1]]]]);
  });

  it('shows ten lines and offers the rest, and says how many tags are left out', () => {
    const tags = Array.from({ length: 12 }, (_, i) => ({ id: `${i}`, name: `tag-${i}.`, messages: 20 - i, customers: 1 }));
    const html = render({ tags, more: 3, limited: true });
    expect(html).toContain('tag-9.');
    expect(html).not.toContain('tag-10.');
    expect(html).toContain('Show all');
    expect(html).toContain('3 more tags are not listed.');
    expect(html).toContain(en.Analytics.campaignReports.limited);
  });

  it('says why there is nothing', () => {
    expect(render({ messages: 0, customers: 0, tags: [], untagged: { messages: 0, customers: 0 } })).toContain(en.Analytics.campaignReports.tagEmpty);
    h.report = { error: true, status: 400, refusal: { code: 'range_too_long', days: 90 } };
    expect(render()).toContain('up to 90 days');
    h.report = { error: true, status: 503, refusal: { code: 'busy' } };
    expect(render()).toContain(en.Analytics.inboxReports.busy);
  });

  it('asks for nothing until it comes near the window', () => {
    wrap(<MessagesByTag query="" />);
    expect(h.asked).toBe(0);
  });
});
