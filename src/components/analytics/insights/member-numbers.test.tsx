// A person's figures per number (backlog 315): the names of the special lines, no total for the medians, and a formula-safe
// download without phone numbers.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ csv: [] as unknown[][], clicks: [] as (() => void)[] }));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));
// There is no browser here: the download is kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (onClick && !disabled) h.clicks.push(onClick);
    return <button type="button" disabled={disabled}>{children}</button>;
  },
}));

import type { MemberNumberRow } from '@/lib/analytics/insights';
import en from '../../../../messages/en.json';
import { toCsvText } from './csv';
import { MemberNumbers } from './member-numbers';

const line = (key: string, label: string | null, over: Partial<MemberNumberRow> = {}): MemberNumberRow => ({ key, label, handled: 1, msgs: 2, resolved: 0, frtMedian: null, ...over });
const render = (rows: MemberNumberRow[]) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><MemberNumbers rows={rows} member="=Asha" range={{ startDay: '2026-12-01', endDay: '2026-12-26' }} /></NextIntlClientProvider>);
beforeEach(() => Object.assign(h, { csv: [], clicks: [] }));

it('names every line and says that the medians do not add up', () => {
  const html = render([line('n1', 'Shop', { handled: 9, frtMedian: 60 }), line('n2', null), line('hidden', null), line('none', null), line('other', null)]);
  for (const text of ['By number', 'Shop', 'Unnamed number', 'Other numbers', 'Without a number', 'Other channels', en.Analytics.insights.team.numbersNote]) expect(html).toContain(text);
  expect(html.match(/<tr/g)).toHaveLength(6); // the header and five lines: no total
});

it('downloads the lines with safe cells and no phone numbers', () => {
  render([line('n1', '+91 98765 43210', { frtMedian: 60 }), line('n2', '=1+1')]);
  h.clicks[0]();
  const [name, columns, rows] = h.csv[0] as [string, string[], unknown[][]];
  expect(name).toContain('2026-12-01 2026-12-26');
  const text = toCsvText(columns, rows);
  expect(text).toContain('Member,Number,Handled,Messages sent,Resolved,Median first reply (seconds)');
  expect(text).not.toContain('98765');
  expect(text).toContain("'=Asha,'=1+1,1,2,0,");
});

it('says so when there is nothing in the period', () => {
  expect(render([])).toContain('No messages or closed chats in this period');
  expect(h.clicks).toHaveLength(0);
});
