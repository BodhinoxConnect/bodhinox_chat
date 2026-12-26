// Analytics > Spend (backlog 321): Meta's amounts are called approximate, a missing one is never zero, currencies stay apart, days that
// are missing or cut off are named, and the estimate and AI credits stand beside the spend, not in it.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ report: {} as Record<string, unknown>, csv: [] as unknown[][], clicks: [] as (() => void)[], asked: [] as string[],
  answer: { ok: true, body: { rows: [] as unknown[] } as unknown }, errors: [] as string[] }));
vi.mock('@/components/analytics/shared', async (original) => ({
  ...(await original<typeof import('@/components/analytics/shared')>()),
  useReport: () => ({ data: null, error: false, status: null, loading: false, refreshing: false, retry: () => {}, ...h.report }),
}));
vi.mock('./csv', async (original) => ({ ...(await original<typeof import('./csv')>()), downloadCsv: (...args: unknown[]) => { h.csv.push(args); return ''; } }));
vi.mock('@/lib/auth/client', async (original) => ({ ...(await original<typeof import('@/lib/auth/client')>()),
  authFetch: async (url: string) => { h.asked.push(url); return { ok: h.answer.ok, json: async () => h.answer.body }; } }));
vi.mock('sonner', () => ({ toast: { error: (text: string) => h.errors.push(text) } }));
// There is no browser here: the two download buttons are kept, to be pressed after the render.
vi.mock('@/components/ui/button', async (original) => ({
  ...(await original<typeof import('@/components/ui/button')>()),
  Button: ({ children, onClick, disabled }: { children?: ReactNode; onClick?: () => void; disabled?: boolean }) => {
    if (onClick && !disabled) h.clicks.push(onClick);
    return <button type="button" disabled={disabled}>{children}</button>;
  },
}));

import type { SpendFigures, SpendReport } from '@/lib/analytics/whatsapp-spend';
import en from '../../../../messages/en.json';
import { AnalyticsFiltersProvider } from './context';
import { SpendTab } from './spend-tab';

const t = en.Analytics.spend;
const f = (currency: string | null, billable: number, cost: number | null, extra: Partial<SpendFigures> = {}): SpendFigures => ({ currency, billable, free: 0, cost, unpriced: 0, ...extra });
const spend: SpendReport = {
  totals: [f('INR', 14, 8.5, { free: 40, unpriced: 4 }), f('USD', 2, 0.05)],
  months: [{ ...f('INR', 14, 8.5, { free: 40, unpriced: 4 }), month: '2026-12', incomplete: true }, { ...f('USD', 2, 0.05), month: '2026-11', incomplete: false }],
  countries: [{ ...f('INR', 14, 8.5, { free: 40, unpriced: 4 }), country: 'IN' }, { ...f('USD', 2, 0.05), country: 'ZZ' }],
  categories: [{ ...f('INR', 10, 8.5), category: 'marketing' }, { ...f('INR', 4, null, { unpriced: 4 }), category: 'utility' }, { ...f('INR', 0, null, { free: 40 }), category: 'new_kind' }],
  numbers: [{ ...f('INR', 10, 6), id: 'a', label: 'Shop' }, { ...f('INR', 3, 2), id: 'b', label: null }, { ...f('INR', 1, 0.5), id: null, label: null }],
  incompleteDays: [], numbersIncompleteDays: [], numbersUnreadDays: 0, ownNumbersOnly: false, noAmounts: false,
  lastReadAt: '2026-12-26T06:00:00.000Z', estimate: [], aiCredits: null, billingUrl: 'https://business.facebook.com/latest/billing_hub/',
};
const range = { startDay: '2026-11-27', endDay: '2026-12-26', days: 30, timezone: 'UTC' };
const render = (over: Partial<SpendReport> | null = {}, extra: object = {}) => {
  h.report = { data: over && { range, spend: { ...spend, ...over } }, ...extra };
  h.clicks = [];
  return renderToStaticMarkup(<NextIntlClientProvider locale="en" timeZone="UTC" messages={en}><AnalyticsFiltersProvider><SpendTab /></AnalyticsFiltersProvider></NextIntlClientProvider>);
};
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
/** The text of each row of the table with this caption. */
const rows = (html: string, caption: string) => {
  const table = html.slice(html.indexOf(`<caption class="sr-only">${caption}`));
  return [...table.slice(0, table.indexOf('</table>')).matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].slice(1).map((m) => [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((c) => c[1].replace(/<[^>]+>/g, ' ').trim()));
};

beforeEach(() => Object.assign(h, { report: {}, csv: [], clicks: [], asked: [], answer: { ok: true, body: { rows: [] } }, errors: [] }));
afterEach(() => vi.restoreAllMocks());

describe('spend page', () => {
  it('names the amounts approximate, links to Meta, and keeps two currencies apart', () => {
    const html = render(), words = text(html);
    expect(html).toContain('data-support-area="analytics.spend"');
    expect(words).toContain('Reported by Meta, approximate. Your invoice can differ.');
    expect(html).toContain('href="https://business.facebook.com/latest/billing_hub/"');
    expect(words).toContain('₹8.50');
    expect(words).toContain('$0.05');
    expect(words).not.toContain('8.55');
    expect(words).toContain('4 messages without an amount');
    expect(words).toContain('Last read on Dec 26, 2026');
  });

  it('writes "Not known" for a missing amount, a dash where nothing was charged, and never zero', () => {
    const table = rows(render(), t.categoriesTitle);
    expect(table).toEqual(expect.arrayContaining([['Marketing', '10', '0', '₹8.50'], ['Utility', '4', '0', 'Not known'], ['new_kind', '0', '40', '–']]));
    expect(table.flat().join(' ')).not.toMatch(/₹0/);
  });

  it('marks an incomplete month in words and names each number, with a line for the rest', () => {
    const html = render();
    expect(rows(html, t.monthsTitle).map((r) => r[0].replace(/\s+/g, ' '))).toEqual(['December 2026 Incomplete', 'November 2026']);
    expect(rows(html, t.numbersTitle).map((r) => [r[0], r[3]])).toEqual([['Shop', '₹6.00'], ['Number 2', '₹2.00'], ['Without a number', '₹0.50']]);
  });

  it('says what is missing, and only then', () => {
    const quiet = text(render());
    for (const note of ['not complete', 'no figures', 'can still change', 'not split by number', 'whole WhatsApp account', 'through a partner']) expect(quiet).not.toContain(note);
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
    const words = text(render({ incompleteDays: days, numbersIncompleteDays: ['2026-12-01'], gaps: { waiting: 3, never: 1, open: true }, numbersUnreadDays: 1, ownNumbersOnly: true, noAmounts: true }));
    expect(words).toContain("Meta's figures for these days are not complete, so they may not be right: Dec 1, 2026, Dec 2, 2026, Dec 3, 2026, Dec 4, 2026, Dec 5, 2026 …");
    expect(words).toContain('3 days of this period have no figures here.');
    expect(words).toContain('1 day of this period has no figures and may never have any.');
    expect(words).toContain('The figures of the last days can still change.');
    expect(words).toContain('1 day is not split by number yet.');
    // A day is named once: its split is incomplete because the day is.
    expect(words).not.toContain('The split by number is incomplete');
    expect(text(render({ numbersIncompleteDays: ['2026-12-01'] }))).toContain('The split by number is incomplete for these days: Dec 1, 2026');
    expect(words).toContain('Only the numbers in this workspace are counted');
    expect(words).toContain('Meta gives no amounts for accounts billed through a partner.');
  });

  it('puts the estimate and AI credits in blocks of their own that say they are no part of the spend', () => {
    expect(text(render())).not.toMatch(/Estimate before sending|AI credits/);
    const words = text(render({ estimate: [{ month: '2026-12', amountMinor: 12550, currency: 'INR', messages: 100, unpriced: 2 }, { month: '2026-11', amountMinor: null, currency: 'INR', messages: 7, unpriced: 7 }],
      aiCredits: { months: [{ month: '2026-12', credits: 2.5 }], packs: [{ id: 'p', credits: 500, left: 120, boughtAt: '2026-12-02T10:00:00.000Z' }] } as SpendReport['aiCredits'] }));
    expect(words).toContain('Not part of the amounts above.');
    expect(words).toContain('₹125.50');
    expect(words).toMatch(/November 2026 7 Not known/);
    expect(words).toContain('2 messages had no list price');
    expect(words).toContain('Not part of WhatsApp spend.');
    expect(words).toContain('Used in December 2026 2.5');
    expect(words).toContain('120 of 500 left');
    // The total above is the same as without them.
    expect(words).toContain('₹8.50');
  });

  it('is empty without figures, says who may see it after a 403, and offers a retry after an error', () => {
    const none = { totals: [], months: [], countries: [], categories: [], numbers: [], lastReadAt: null };
    const html = render(none);
    expect(text(html)).toContain(t.empty);
    expect(text(html)).not.toMatch(/₹|\$/);
    expect(h.clicks).toEqual([]);
    expect(text(render(null, { status: 403, error: true }))).toContain(t.noAccess);
    expect(text(render(null, { error: true }))).toMatch(/try again|retry/i);
  });

  it('shows a remainder below zero as the file does', () => {
    const html = render({ numbers: [{ ...f('INR', 27, 20), id: 'a', label: 'Shop' }, { ...f('INR', -13, -11.5), id: null, label: null }] });
    expect(rows(html, t.numbersTitle)).toEqual([['Shop', '27', '0', '₹20.00'], ['Without a number', '-13', '0', '-₹11.50']]);
  });

  it('downloads numbers and countries as two files, a missing amount and an incomplete day in words', async () => {
    render();
    expect(h.clicks).toHaveLength(2);
    const line = { day: '2026-12-05', label: null, category: 'marketing', pricingType: 'regular', volume: 3, cost: 2, currency: 'INR', complete: true };
    h.answer.body = { rows: [{ ...line, key: 'b' }, { ...line, key: null, cost: null, complete: false }, { ...line, key: 'a', label: 'Shop', pricingType: 'free_customer_service', cost: null }] };
    h.clicks[0]();
    await vi.waitFor(() => expect(h.csv).toHaveLength(1));
    expect(h.asked[0]).toMatch(/^\/api\/analytics\/spend\?.*&detail=numbers$/);
    expect(h.csv[0][1]).toEqual(['Day', 'Number', 'Category', 'Charged or free', 'Messages', 'Amount at Meta', 'Currency', 'Incomplete']);
    expect(h.csv[0][2]).toEqual([['2026-12-05', 'Number 2', 'Marketing', 'Charged', 3, 2, 'INR', ''], ['2026-12-05', 'Without a number', 'Marketing', 'Charged', 3, 'Not known', 'INR', 'Incomplete'],
      ['2026-12-05', 'Shop', 'Marketing', 'Free', 3, '', 'INR', '']]);
    h.answer.body = { rows: [{ ...line, key: 'IN' }] };
    h.clicks[1]();
    await vi.waitFor(() => expect(h.csv).toHaveLength(2));
    expect(h.asked[1]).toContain('detail=countries');
    expect((h.csv[1][2] as unknown[][])[0][1]).toBe('India');
    h.answer = { ok: false, body: { code: 'range_too_long' } };
    h.clicks[1]();
    await vi.waitFor(() => expect(h.errors).toEqual([t.tooLong]));
  });
});
