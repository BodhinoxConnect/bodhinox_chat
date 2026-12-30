// Reading Meta in weeks (backlog 321), without a database: which days are asked for and kept, and whose number a figure belongs to.
// What is stored: src/lib/analytics/whatsapp-spend.integration.test.ts.
import { describe, expect, it } from 'vitest';
import { lastEndedDay, lastSettledDay } from '@/lib/analytics/spend-config';
import type { AnalyticsPage } from './message-cost-sync';
import { notSmaller, scopeOf, spendPoints, spendUrl, weeksOf, type HeldElsewhere, type OwnNumber } from './spend-sync';

const at = (iso: string) => Date.parse(iso) / 1000;
const point = (start: string, end: string, extra: Record<string, unknown> = {}) =>
  ({ start: at(start), end: at(end), country: 'IN', pricing_type: 'REGULAR', pricing_category: 'MARKETING', volume: 10, cost: 7.5, ...extra });
const pages = (...points: object[]) => [{ data: [{ data_points: points }] }] as unknown as AnalyticsPage[];

describe('weeks', () => {
  it('cover every day once, newest first', () => {
    expect(weeksOf('2026-12-01', '2026-12-16')).toEqual([
      { from: '2026-12-10', to: '2026-12-16' }, { from: '2026-12-03', to: '2026-12-09' }, { from: '2026-12-01', to: '2026-12-02' }]);
    expect(weeksOf('2026-12-02', '2026-12-01')).toEqual([]);
  });

  it('are asked for a day wider on both sides, never past now', () => {
    const base = 'https://graph.test/v27.0', now = Date.parse('2026-12-16T10:00:00Z');
    expect(spendUrl('111', { from: '2026-12-03', to: '2026-12-09' }, 'PHONE', now, base)).toBe(
      `${base}/111?fields=currency,pricing_analytics.start(${at('2026-12-02T00:00:00Z')}).end(${at('2026-12-11T00:00:00Z')}).granularity(DAILY).dimensions(PHONE)`);
    expect(spendUrl('111', { from: '2026-12-10', to: '2026-12-16' }, 'PHONE', now, base)).toContain(`.end(${now / 1000})`);
  });
});

describe('the days of an answer', () => {
  const week = { from: '2026-12-03', to: '2026-12-09' };
  const days = (...points: object[]) => spendPoints(pages(...points), week).points.map((p) => p.day);

  it('keeps only its own days, in zones on both sides of UTC and with a half hour', () => {
    // India: 3 December begins at 18:30 UTC the day before; the day before and the day after belong to other weeks.
    expect(days(point('2026-12-01T18:30:00Z', '2026-12-02T18:30:00Z'), point('2026-12-02T18:30:00Z', '2026-12-03T18:30:00Z'),
      point('2026-12-08T18:30:00Z', '2026-12-09T18:30:00Z'), point('2026-12-09T18:30:00Z', '2026-12-10T18:30:00Z'))).toEqual(['2026-12-03', '2026-12-09']);
    expect(days(point('2026-12-03T08:00:00Z', '2026-12-04T08:00:00Z'))).toEqual(['2026-12-03']);
    expect(days(point('2026-12-02T12:00:00Z', '2026-12-03T12:00:00Z'))).toEqual(['2026-12-03']);
  });

  it('keeps the date of the day the clock changes, 23 or 25 hours long', () => {
    const spring = { from: '2026-03-29', to: '2026-03-29' }, autumn = { from: '2026-10-25', to: '2026-10-25' };
    expect(spendPoints(pages(point('2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z')), spring).points).toHaveLength(1);
    expect(spendPoints(pages(point('2026-10-24T22:00:00Z', '2026-10-25T23:00:00Z')), autumn).points).toHaveLength(1);
  });

  it('keeps the date of a day that is not over yet', () => {
    expect(days(point('2026-12-08T18:30:00Z', '2026-12-08T19:00:00Z'))).toEqual(['2026-12-09']);
  });

  it('says when a point could not be read, and leaves a missing amount missing', () => {
    expect(spendPoints(pages(point('2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z', { volume: -1 })), week)).toEqual({ points: [], clean: false });
    expect(spendPoints(pages(point('2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z', { cost: undefined })), week)).toMatchObject({ points: [{ cost: null }], clean: true });
  });
});

describe('a day', () => {
  it('has ended when it is over in every zone from UTC-10 on', () => {
    expect(['2026-12-16T09:59:59Z', '2026-12-16T10:00:00Z'].map((now) => lastEndedDay(Date.parse(now)))).toEqual(['2026-12-14', '2026-12-15']);
  });

  it('is settled when a daily run after its end had the time to read it', () => {
    expect(['2026-12-17T09:59:59Z', '2026-12-17T10:00:00Z'].map((now) => lastSettledDay(Date.parse(now)))).toEqual(['2026-12-14', '2026-12-15']);
  });

  it('is replaced by an answer that was cut off only when it does not get smaller', () => {
    const row = (volume: number, cost: number | null) => ({ day: '2026-12-01', volume, cost });
    const may = (rows: ReturnType<typeof row>[], was: { volume: number; cost: number | null } | null, currency = 'INR') =>
      notSmaller(rows, currency, was ? [{ day: '2026-12-01', currency: 'INR', ...was }] : []).length === 1;
    expect(may([row(1, 1)], null)).toBe(true);
    expect(may([row(4, 4), row(6, 6)], { volume: 10, cost: 10 })).toBe(true);
    expect(may([row(4, 4), row(5, 6)], { volume: 10, cost: 10 })).toBe(false);
    expect(may([row(12, 9)], { volume: 10, cost: 10 })).toBe(false);
    // An amount that is missing now, or in another currency, is not as much.
    expect(may([row(12, null)], { volume: 10, cost: 10 })).toBe(false);
    expect(may([row(12, 12)], { volume: 10, cost: 10 }, 'USD')).toBe(false);
    expect(may([row(12, null)], { volume: 10, cost: null })).toBe(true);
  });
});

describe('whose number a figure belongs to', () => {
  const own = (extra: Partial<OwnNumber> = {}): OwnNumber =>
    ({ id: 'n1', phone_number_id: '500', digits: '911', connected: true, addedFrom: '2026-12-05', addedTo: '2026-12-05', since: '2026-12-05', ...extra });
  const who = (numbers: OwnNumber[], phone: string, day = '2026-12-06', held: HeldElsewhere = {}) => scopeOf(numbers, '2026-01-01', false, held).numberOf({ phone, day });

  it('is found by its digits or its id, and is nobody\'s otherwise', () => {
    expect([who([own()], '911'), who([own()], '500'), who([own()], '912'), who([own()], '')]).toEqual(['n1', 'n1', null, null]);
    // A number without digits must not take the figures without a number.
    expect(who([own({ digits: '' })], '')).toBeNull();
  });

  it('prefers the connected row of a number that was removed and added again', () => {
    expect(who([own({ id: 'old', connected: false, since: null }), own({ id: 'new', phone_number_id: '501' })], '911')).toBe('new');
  });

  it('counts for the workspace it came to from the day after it was connected; the day itself is not known', () => {
    const held = { 500: { first: '2026-11-01', since: null } };
    expect(['2026-12-04', '2026-12-05', '2026-12-06'].map((day) => who([own()], '911', day, held))).toEqual([null, undefined, 'n1']);
    // Without a day it was connected nothing after it was added is certain.
    expect(who([own({ since: null })], '911', '2026-12-06', held)).toBeUndefined();
  });

  it('keeps counting for the workspace it left, for the days it was its own', () => {
    const left = own({ connected: false, since: null, addedFrom: '2026-10-01', addedTo: '2026-10-02' });
    const held = { 500: { first: '2026-12-01', since: '2026-12-02' } };
    expect(['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'].map((day) => who([left], '911', day, held))).toEqual(['n1', undefined, undefined, null]);
    // Removed there too: who had it since then is not known.
    expect(who([left], '911', '2026-12-03', { 500: { first: '2026-12-01', since: null } })).toBeUndefined();
  });

  it('stops counting after it was removed here, also when the day it was connected there has moved', () => {
    const left = own({ connected: false, since: null, addedFrom: '2026-10-01', addedTo: '2026-10-02', gone: '2026-12-02' });
    const held = { 500: { first: '2026-12-01', since: '2026-12-20' } };
    expect(['2026-11-30', '2026-12-02', '2026-12-03', '2026-12-19'].map((day) => who([left], '911', day, held))).toEqual(['n1', undefined, null, null]);
  });

  it('does not know the days between when a number went and came back', () => {
    const back = own({ addedFrom: '2026-10-01', addedTo: '2026-10-02', since: '2026-12-20' });
    const held = { 500: { first: '2026-11-01', since: null } };
    expect(['2026-10-31', '2026-11-01', '2026-12-20', '2026-12-21'].map((day) => who([back], '911', day, held))).toEqual(['n1', undefined, undefined, 'n1']);
  });

  it('counts whole days before the account was shared only for the workspace that was there first', () => {
    const days = (first: boolean, from: string | null) => { const s = scopeOf([own()], from, first, {}); return [s.shared('2026-12-09'), s.shared('2026-12-10'), s.border]; };
    expect(days(true, '2026-12-10')).toEqual([false, true, '2026-12-10']);
    expect(days(false, '2026-12-10')).toEqual([true, true, null]);
    expect(days(false, null)).toEqual([false, false, null]);
  });

  it('knows when a connected number cannot be recognised', () => {
    expect(scopeOf([own()], null, false, {}).allKnown).toBe(true);
    expect(scopeOf([own({ digits: '' })], null, false, {}).allKnown).toBe(false);
    expect(scopeOf([own({ digits: '', connected: false })], null, false, {}).allKnown).toBe(true);
  });
});
