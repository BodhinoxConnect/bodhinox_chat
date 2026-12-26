import { describe, expect, it } from 'vitest';

import { addDays } from '../range';
import { outlookOf } from './outlook';

const START = '2026-01-05'; // a Monday
const days = (n: number, value: (i: number) => number) => Array.from({ length: n }, (_, i) => ({ key: addDays(START, i), value: value(i) }));
const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => addDays(START, from + i));

describe('outlookOf', () => {
  it('gives a steady series a steady range, no odd days and a widening estimate', () => {
    const out = outlookOf(days(70, () => 100), keys(56, 14), 7);
    expect(out.band).toHaveLength(14);
    expect(out.band[0]).toEqual({ key: addDays(START, 56), low: 80, high: 120 });
    expect(out.odd).toEqual([]);
    expect(out.next.map((p) => p.key)).toEqual(keys(70, 7));
    expect(out.next[0]).toEqual({ key: addDays(START, 70), value: 100, low: 80, high: 120 });
    const widths = out.next.map((p) => p.high - p.low);
    expect(widths).toEqual([...widths].sort((a, b) => a - b));
    expect(widths[6]).toBeGreaterThan(widths[0]);
  });

  it('follows a weekly pattern, also more than a week ahead', () => {
    const weekly = (i: number) => (i % 7 >= 5 ? 16 : 100);
    const out = outlookOf(days(70, weekly), keys(56, 14), 14);
    expect(out.odd).toEqual([]);
    expect(out.band[5]).toMatchObject({ low: 8, high: 24 });
    expect(out.next.map((p) => p.value)).toEqual(Array.from({ length: 14 }, (_, i) => weekly(70 + i)));
  });

  it('flags a spike, but not a small step outside the range', () => {
    const spike = outlookOf(days(63, (i) => (i === 58 ? 200 : 100)), keys(56, 7), 0);
    expect(spike.odd).toEqual([{ key: addDays(START, 58), value: 200, low: 80, high: 120 }]);
    expect(outlookOf(days(63, (i) => (i === 58 ? 122 : 100)), keys(56, 7), 0).odd).toEqual([]);
  });

  it('never looks at the day itself or later', () => {
    const later = (i: number) => (i >= 56 ? 500 : 100);
    const out = outlookOf(days(70, later), [addDays(START, 56)], 0);
    expect(out.band[0]).toMatchObject({ low: 80, high: 120 });
  });

  it('gives a day after the history a range but never flags it', () => {
    const out = outlookOf(days(56, () => 100), [addDays(START, 56)], 0);
    expect(out.band).toHaveLength(1);
    expect(out.odd).toEqual([]);
  });

  it('does not estimate a sparse series', () => {
    const out = outlookOf(days(70, (i) => (i % 10 === 0 ? 1 : 0)), keys(56, 14), 7);
    expect(out.next).toEqual([]);
    expect(out.odd).toEqual([]);
  });

  it('has no usual range for a workspace that has only just started', () => {
    const out = outlookOf(days(63, (i) => (i < 58 ? 0 : 20)), keys(56, 7), 7);
    expect(out).toEqual({ band: [], odd: [], next: [] });
  });

  it('does not count the days before the very first figure', () => {
    const out = outlookOf(days(70, (i) => (i < 35 ? 0 : 100)), keys(56, 14), 7);
    // From here on four earlier weeks are known.
    expect(out.band.map((p) => p.key)).toEqual(keys(63, 7));
    expect(out.band[0]).toMatchObject({ low: 80, high: 120 });
    expect(out.odd).toEqual([]);
    expect(out.next[0]).toMatchObject({ value: 100, low: 80, high: 120 });
  });

  it('starts the estimate after today, which is shown but not complete', () => {
    const out = outlookOf(days(70, () => 100), keys(56, 15), 7);
    expect(out.next.map((p) => p.key)).toEqual(keys(71, 7));
  });

  it('needs four earlier same weekdays for a range and 28 days for an estimate', () => {
    const out = outlookOf(days(27, () => 100), [addDays(START, 20), addDays(START, 28)], 7);
    expect(out.band.map((p) => p.key)).toEqual([addDays(START, 28)]);
    expect(out.next).toEqual([]);
    expect(outlookOf([], [START], 7)).toEqual({ band: [], odd: [], next: [] });
  });
});
