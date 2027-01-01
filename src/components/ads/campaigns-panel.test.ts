// The Campaigns tab's own rules: what a search leaves of the tree, which result a line shows, and what Refresh says.
// A budget or cap opened for editing and saved untouched keeps its amount, whatever number format the region uses.
import { createElement, type ComponentProps, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { afterEach, expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';
import { formatMoney } from '@/lib/format/money';
import { parseMoneyInput } from '@/lib/format/money-input';
import { enableRegionFormats, REGION_COOKIE } from '@/lib/format/region';
import type { AdObjectDto } from '@/lib/meta-ads/manage';
import { amountDraft, budgetShown, currencyRefused, editCurrency, editedAmount, limitFor, LimitsNeeded, narrowTree, refreshState, resultShown, StoppedNote, stoppedWhy } from './campaigns-panel';

let off = () => {};
afterEach(() => { off(); vi.unstubAllGlobals(); });

it.each([['de-DE', /1\.234,50/], ['fr-FR', /1\s234,50/], ['pt-BR', /1\.234,50/]])('round-trips amounts with %s active', (region, shown) => {
  vi.stubGlobal('document', { cookie: `${REGION_COOKIE}=${region}` });
  off = enableRegionFormats();
  expect(formatMoney(123450, 'EUR')).toMatch(shown); // the region really is on
  expect(amountDraft(50000, 'EUR')).toBe('500,00');
  expect(amountDraft(123450, 'EUR')).toBe('1234,50');
  for (const minor of [50000, 123450]) expect(parseMoneyInput(amountDraft(minor, 'EUR'), 'EUR')).toBe(minor);
  expect(parseMoneyInput(amountDraft(1500, 'JPY'), 'JPY')).toBe(1500);
});

it('uses dot decimals with no region, and refuses a comma one', () => {
  expect(amountDraft(123450, 'EUR')).toBe('1234.50');
  expect(parseMoneyInput('1234.50', 'EUR')).toBe(123450);
  expect(() => parseMoneyInput('500,00', 'EUR')).toThrow();
});

it('each currency has its own daily limit, and a change stopped for it says so', () => {
  const view = { maxDailyBudget: 500000, primaryCurrency: 'INR' };
  expect(limitFor(view, 'USD')).toMatchObject({ currency: 'INR', maxDailyBudget: 500000 }); // one limit: as before
  const limits = [{ currency: 'INR', maxDailyBudget: 500000, needed: false }, { currency: 'USD', maxDailyBudget: null, needed: true }];
  expect(limitFor({ ...view, limits }, 'USD')).toBe(limits[1]);
  const usd = { kind: 'cap', limit: limits[1] } as const;
  expect([editCurrency(usd, 'INR'), editedAmount(usd, '12.50', 'INR'), editCurrency({ kind: 'cap' }, 'INR')]).toEqual(['USD', 1250, 'INR']);
  const change = { status: 'failed', field: 'status', fromValue: 'PAUSED', toValue: 'ACTIVE', lastErrorCode: null } as const;
  expect(stoppedWhy(change, limits[1])).toBe('limit');
  expect(stoppedWhy(change, limits[0])).toBe('other');
  expect(stoppedWhy({ ...change, field: 'daily_budget', fromValue: '1000', toValue: '900' }, limits[1])).toBe('other');
  expect([stoppedWhy({ ...change, lastErrorCode: '100' }, limits[1]), stoppedWhy({ ...change, status: 'applied' }, limits[1])]).toEqual([null, null]);
});

it('shows and reads each budget in its own ad account currency, and the cap in the primary one', () => {
  const budget = (currency: string | null, dailyBudget: number) => ({ id: 'c1', name: 'c', currency, dailyBudget, lifetimeBudget: null }) as AdObjectDto;
  const inr = { kind: 'daily_budget', object: budget('INR', 500000) } as const;
  const jpy = { kind: 'daily_budget', object: budget('JPY', 5000) } as const;
  const unknown = { kind: 'daily_budget', object: budget(null, 5000) } as const;
  expect(budgetShown(jpy.object)).toEqual({ label: 'perDay', amount: formatMoney(5000, 'JPY', { locale: 'en' }) });
  expect(budgetShown(jpy.object)?.amount).toMatch(/¥\s?5,000$/);
  expect(budgetShown(inr.object)?.amount).toMatch(/₹\s?5,000\.00$/);
  expect(amountDraft(jpy.object.dailyBudget, editCurrency(jpy, 'INR'))).toBe('5000');
  expect(editedAmount(jpy, '6000', 'INR')).toBe(6000);
  expect(editedAmount(inr, '6000', 'INR')).toBe(600000);
  expect(editedAmount({ kind: 'cap' }, '6000', 'INR')).toBe(600000);
  // Unknown: a plain number, never in the primary currency, and no amount can be sent.
  expect(budgetShown(unknown.object)?.amount).toBe((5000).toLocaleString());
  expect(editedAmount(unknown, '6000', 'INR')).toBeNull();
  // The same for a server that does not send the currencies yet.
  const old = { kind: 'daily_budget', object: { ...budget(null, 5000), currency: undefined } as unknown as AdObjectDto } as const;
  expect(budgetShown(old.object)?.amount).toBe((5000).toLocaleString());
  expect([amountDraft(5000, editCurrency(old, 'INR')), editedAmount(old, '6000', 'INR'), editedAmount({ kind: 'cap' }, '6000', null)]).toEqual(['', null, null]);
});

it('starts empty without an amount or a currency', () => {
  expect([amountDraft(null, 'INR'), amountDraft(undefined, 'INR'), amountDraft(100, null)]).toEqual(['', '', '']);
});

const line = (id: string, name: string, status = 'ACTIVE') => ({ id, name, status, effectiveStatus: status }) as AdObjectDto;
const tree = [
  { campaign: line('c1', 'Festive sale'), adsets: [
    { adset: line('s1', 'Metros'), ads: [line('a1', 'Kurta carousel'), line('a2', 'Story', 'DISAPPROVED')] },
    { adset: line('s2', 'Towns'), ads: [line('a3', 'Reel')] }] },
  { campaign: line('c2', 'Bulk orders', 'PAUSED'), adsets: [] },
];

it('keeps everything under a match, and only the way to a match below', () => {
  expect(narrowTree(tree, '', 'all')).toEqual({ tree, leading: new Set() });
  expect(narrowTree(tree, 'festive', 'all')).toEqual({ tree: [tree[0]], leading: new Set() });
  expect(narrowTree(tree, 'KURTA', 'all')).toEqual({
    tree: [{ campaign: tree[0].campaign, adsets: [{ adset: tree[0].adsets[0].adset, ads: [tree[0].adsets[0].ads[0]] }] }], leading: new Set(['s1', 'c1']),
  });
  const rejected = narrowTree(tree, '', 'rejected');
  expect(rejected.tree[0].adsets[0].ads.map((a) => a.id)).toEqual(['a2']);
  expect(narrowTree(tree, 'festive', 'paused').tree).toEqual([]);
});

it('shows the result a campaign is for, and never a 0 for one that is not in the data', () => {
  expect(resultShown({ conversationsStarted: 0, leads: 7 }, 'leads')).toEqual({ label: 'leads30', value: 7 });
  expect(resultShown({ conversationsStarted: 0, leads: 0 }, 'conversations')).toEqual({ label: 'chats30', value: 0 });
  expect(resultShown({ conversationsStarted: 0, leads: 0 }, 'purchases')).toEqual({ label: 'purchases30', value: null });
  expect(resultShown({ conversationsStarted: 4, leads: 0 }, 'link_clicks')).toEqual({ label: 'chats30', value: 4 });
});

it('says when it waits for newer data, and when none came', () => {
  expect(refreshState(null, 't1')).toBeNull();
  expect(refreshState({ from: 't1', tries: 0 }, 't1')).toBe('refreshing');
  expect(refreshState({ from: 't1', tries: 30 }, 't1')).toBe('refreshNothing');
  expect(refreshState({ from: 't1', tries: 30 }, 't2')).toBeNull();
});

it('says why the worker stopped a budget change, only where it did', () => {
  const failed = { status: 'failed', field: 'daily_budget', lastErrorCode: null } as const;
  expect(currencyRefused(failed, 'HUF')).toBe(true);
  expect(currencyRefused(failed, 'INR')).toBe(false);
  expect(currencyRefused(failed, null)).toBe(false);
  expect(currencyRefused({ ...failed, lastErrorCode: '100' }, 'HUF')).toBe(false);
  expect(currencyRefused({ ...failed, field: 'status' }, 'HUF')).toBe(false);
});

it('names each currency that waits for its limit, with the way to set it for admins only, and why a change was stopped', () => {
  const html = (node: ReactNode) => renderToStaticMarkup(createElement(NextIntlClientProvider, { locale: 'en', messages: { Ads: { manage: en.Ads.manage } } } as unknown as ComponentProps<typeof NextIntlClientProvider>, node));
  const limits = [{ currency: 'INR', maxDailyBudget: 500000, needed: false }, { currency: 'USD', maxDailyBudget: null, needed: true }];
  const needed = (canManage: boolean, list: typeof limits | undefined) => html(createElement(LimitsNeeded, { limits: list, canManage, busy: false, onSet: () => {} }));
  expect(needed(true, limits).match(/data-testid="ad-limit-needed"/g)).toHaveLength(1);
  expect(needed(true, limits)).toContain('Budget cap in USD</button>');
  expect(needed(false, limits)).toContain('USD');
  expect(needed(false, limits)).not.toContain('<button');
  // One login: nothing of it.
  expect(needed(true, undefined)).toBe('');
  const change = { status: 'failed', field: 'status', fromValue: 'PAUSED', toValue: 'ACTIVE', lastErrorCode: null } as const;
  const note = (limit: { needed: boolean }, over = {}) => html(createElement(StoppedNote, { change: { ...change, ...over }, limit }));
  expect(note(limits[1])).toContain(en.Ads.manage.stopped.limit);
  expect(note(limits[0])).toContain(en.Ads.manage.stopped.other);
  expect(note(limits[0], { overLimit: true })).toContain(en.Ads.manage.stopped.over);
  expect(note(limits[1], { status: 'applied' })).toBe('');
});
