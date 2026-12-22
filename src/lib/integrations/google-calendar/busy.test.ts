import { describe, expect, it } from 'vitest';
import { computeSlots, type BusyRow, type SlotInputs } from '@/lib/appointments/availability';
import { busyWindows, joinBusy, subtractIntervals } from './busy';
import { BUSY_MAX_BLOCKS } from './config';

describe('the range that is read', () => {
  const DAY = 86_400_000;
  it('covers every bookable day in calls of at most 60 days', () => {
    for (const [horizon, calls] of [[1, 1], [50, 1], [60, 2], [365, 7]]) {
      const windows = busyWindows(10 * DAY, horizon);
      expect(windows).toHaveLength(calls);
      expect(windows[0][0].getTime()).toBe(9 * DAY);
      expect(windows.at(-1)![1].getTime()).toBe((12 + horizon) * DAY);
      windows.forEach(([from, to], i) => {
        expect(to.getTime() - from.getTime()).toBeLessThanOrEqual(60 * DAY);
        if (i) expect(from).toEqual(windows[i - 1][1]);
      });
    }
  });

  it('joins the answers, and says how far they can be relied on', () => {
    const a = { blocks: [[0, 10], [90, 100]] as [number, number][], coveredTo: null }, b = { blocks: [[100, 120]] as [number, number][], coveredTo: null };
    expect(joinBusy([a, b], 200)).toEqual({ blocks: [[0, 10], [90, 120]], until: 200 });
    expect(joinBusy([{ ...a, coveredTo: 100 }, b], 200)).toEqual({ blocks: [[0, 10], [90, 100]], until: 100 });
    const many = { blocks: Array.from({ length: BUSY_MAX_BLOCKS + 1 }, (_, i): [number, number] => [i * 10, i * 10 + 5]), coveredTo: null };
    expect(joinBusy([many], 1e9)).toMatchObject({ until: BUSY_MAX_BLOCKS * 10, blocks: { length: BUSY_MAX_BLOCKS } });
  });
});

describe('subtractIntervals', () => {
  it('takes our own events out of Google\'s merged blocks', () => {
    expect(subtractIntervals([[0, 100]], [])).toEqual([[0, 100]]);
    expect(subtractIntervals([[0, 100]], [[0, 100]])).toEqual([]);
    expect(subtractIntervals([[0, 100]], [[20, 40], [60, 80]])).toEqual([[0, 20], [40, 60], [80, 100]]);
    expect(subtractIntervals([[0, 100]], [[60, 80], [10, 70], [15, 20]])).toEqual([[0, 10], [80, 100]]);
    expect(subtractIntervals([[50, 60], [0, 10]], [[10, 50], [100, 200]])).toEqual([[0, 10], [50, 60]]);
    expect(subtractIntervals([[0, 10]], [[-5, 5], [5, 5]])).toEqual([[5, 10]]);
  });
});

describe('Google busy times against slots in the location\'s time zone', () => {
  const starts = (timezone: string, day: string, busy: [string, string][], hours = [{ start: '00:00', end: '06:00' }]) => {
    const input: SlotInputs = {
      service: { id: 'svc', duration_minutes: 60, buffer_minutes: 0, slot_step_minutes: null, capacity: 1, allowed_weekdays: null },
      timezone, locationId: 'loc', offerings: [{ staff_id: 'p1' }],
      hoursByKey: new Map([['p1', Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, hours]))]]),
      exceptions: [], settings: { min_notice_minutes: 0, horizon_days: 365 }, fromDay: day, days: 1, now: new Date('2027-01-01T00:00:00Z'),
      busy: subtractIntervals(busy.map(([s, e]) => [Date.parse(s), Date.parse(e)]), []).map(([s, e]): BusyRow => ({ id: `gcal:p1:${s}`, staff_id: 'p1',
        service_id: '', location_id: '', start_at: new Date(s), end_at: new Date(e), buffer_minutes: 0 })),
    };
    return computeSlots(input).map((s) => s.startAt);
  };

  it.each([
    // The clock jumps from 2:00 to 3:00 on 14 March 2027, and runs 1:00 to 2:00 twice on 7 November 2027.
    ['America/New_York', '2027-03-14', '2027-03-14T03:00:00-04:00', '2027-03-14T04:00:00-04:00'],
    ['America/New_York', '2027-11-07', '2027-11-07T01:00:00-04:00', '2027-11-07T01:00:00-05:00'],
    ['Asia/Kolkata', '2027-03-14', '2027-03-14T02:00:00+05:30', '2027-03-14T03:00:00+05:30'],
  ])('%s on %s: only the slots of that very hour go', (zone, day, from, to) => {
    const free = starts(zone, day, []), left = starts(zone, day, [[from, to]]);
    const gone = free.filter((s) => !left.includes(s));
    expect(gone).toEqual([new Date(from).toISOString()]);
  });

  it('an all-day entry from midnight to midnight closes that local day', () => {
    expect(starts('Asia/Kolkata', '2027-03-14', [['2027-03-14T00:00:00+05:30', '2027-03-15T00:00:00+05:30']])).toEqual([]);
    expect(starts('Asia/Kolkata', '2027-03-15', [['2027-03-14T00:00:00+05:30', '2027-03-15T00:00:00+05:30']])).toHaveLength(6);
  });
});
