// Reading Meta in weeks (backlog 321), without a database: which days are asked for and kept, and whose number a figure belongs to.
// What is stored: src/lib/analytics/whatsapp-spend.integration.test.ts.
import { describe, expect, it } from 'vitest';
import type { AnalyticsPage } from './message-cost-sync';
import { scopeOf, spendPoints, spendUrl, weeksOf, type OwnNumber } from './spend-sync';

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

describe('whose number a figure belongs to', () => {
  const own = (extra: Partial<OwnNumber> = {}): OwnNumber => ({ id: 'n1', phone_number_id: '500', digits: '911', connected: true, since: '2026-12-05', ...extra });
  const who = (numbers: OwnNumber[], phone: string, day = '2026-12-06', held: string[] = []) =>
    scopeOf(numbers, held.length > 0, held).numberOf({ phone, day, category: 'marketing', pricingType: 'regular', country: 'IN', volume: 1, cost: 1 });

  it('is found by its digits or its id, and is nobody\'s otherwise', () => {
    expect([who([own()], '911'), who([own()], '500'), who([own()], '912'), who([own()], '')]).toEqual(['n1', 'n1', null, null]);
    // A number without digits must not take the figures without a number.
    expect(who([own({ digits: '' })], '')).toBeNull();
  });

  it('prefers the connected row of a number that was removed and added again', () => {
    expect(who([own({ id: 'old', connected: false }), own({ id: 'new', phone_number_id: '501' })], '911')).toBe('new');
  });

  it('counts from the day after it came when another workspace had it, and not at all once it left', () => {
    expect([who([own()], '911', '2026-12-05', ['500']), who([own()], '911', '2026-12-06', ['500'])]).toEqual([null, 'n1']);
    expect(who([own({ since: null })], '911', '2026-12-06', ['500'])).toBeNull();
    expect(who([own({ connected: false })], '911', '2026-12-06', ['500'])).toBeNull();
  });

  it('knows when a connected number cannot be recognised', () => {
    expect(scopeOf([own()], true, []).allKnown).toBe(true);
    expect(scopeOf([own({ digits: '' })], true, []).allKnown).toBe(false);
    expect(scopeOf([own({ digits: '', connected: false })], true, []).allKnown).toBe(true);
  });
});
