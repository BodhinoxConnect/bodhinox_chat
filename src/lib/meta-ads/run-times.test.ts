// Counting the days and hours an ad runs in, per UTC offset, and the workspace cap over them.
import { describe, expect, it } from 'vitest';
import { exceedsCap, scheduledWindows, windowRange } from './run-times';

const at = (iso: string) => Date.parse(iso);
const DAY = 86_400_000;
const IST = 330;

describe('scheduledWindows', () => {
  it('counts the chosen days inside the run, also a partly covered one', () => {
    // 1 February 2027 is a Monday.
    const mondays = { days: [1], fromHour: 9, toHour: 18 };
    expect(scheduledWindows(mondays, at('2027-02-01T00:00:00Z'), at('2027-02-08T00:00:00Z'), 0)).toBe(1);
    expect(scheduledWindows(mondays, at('2027-02-01T12:00:00Z'), at('2027-02-08T12:00:00Z'), 0)).toBe(2);
    expect(scheduledWindows({ ...mondays, days: [0, 1, 2, 3, 4, 5, 6] }, at('2027-02-01T00:00:00Z'), at('2027-02-11T00:00:00Z'), 0)).toBe(10);
  });

  it('takes the start and the end as edges: touching a window is not in it', () => {
    const mondays = { days: [1], fromHour: 9, toHour: 18 };
    expect(scheduledWindows(mondays, at('2027-02-01T18:00:00Z'), at('2027-02-08T09:00:00Z'), 0)).toBe(0);
    expect(scheduledWindows(mondays, at('2027-02-01T17:59:00Z'), at('2027-02-08T09:01:00Z'), 0)).toBe(2);
  });

  it('counts in the given time zone', () => {
    // Monday 00:00-01:00 in India is Sunday 18:30-19:30 UTC.
    const night = { days: [1], fromHour: 0, toHour: 1 };
    const start = at('2027-01-31T18:00:00Z'), end = at('2027-01-31T20:00:00Z');
    expect(scheduledWindows(night, start, end, IST)).toBe(1);
    expect(scheduledWindows(night, start, end, 0)).toBe(0);
  });

  it('runs up to midnight and not into the next day', () => {
    const evening = { days: [1], fromHour: 22, toHour: 24 };
    expect(scheduledWindows(evening, at('2027-02-01T23:59:00Z'), at('2027-02-02T12:00:00Z'), 0)).toBe(1);
    expect(scheduledWindows(evening, at('2027-02-02T00:00:00Z'), at('2027-02-02T12:00:00Z'), 0)).toBe(0);
    expect(scheduledWindows({ days: [2], fromHour: 0, toHour: 2 }, at('2027-02-01T12:00:00Z'), at('2027-02-02T00:00:00Z'), 0)).toBe(0);
  });
});

describe('windowRange', () => {
  it('gives the lowest and the highest count over the time zones', () => {
    // Exactly a week: one Monday window, or parts of two where the week turns inside it.
    expect(windowRange({ days: [1], fromHour: 9, toHour: 18 }, at('2027-02-01T12:00:00Z'), at('2027-02-08T12:00:00Z'))).toEqual({ least: 1, most: 2 });
    // Monday to Wednesday, only Saturday: never. Only Thursday: in no zone. Only Sunday: where Monday 10:00 UTC is still Sunday.
    const start = at('2027-02-01T10:00:00Z'), end = at('2027-02-03T10:00:00Z');
    expect(windowRange({ days: [6], fromHour: 0, toHour: 24 }, start, end).most).toBe(0);
    expect(windowRange({ days: [4], fromHour: 9, toHour: 18 }, start, end).most).toBe(0);
    expect(windowRange({ days: [0], fromHour: 22, toHour: 24 }, start, end)).toEqual({ least: 0, most: 1 });
  });
});

describe('exceedsCap with chosen days', () => {
  const now = at('2027-02-01T12:00:00Z');
  const over = (lifetime: number, days: number[], runDays: number) =>
    exceedsCap(30000, { daily: null, lifetime }, { start_time: null, end_time: new Date(now + runDays * DAY), run_times: { days, fromHour: 9, toHour: 18 } }, now);
  it('allows the cap for each chosen day in the run, and at least one', () => {
    expect(over(30000, [1], 7)).toBe(false);
    expect(over(210000, [1], 7)).toBe(true);
    expect(over(300000, [0, 1, 2, 3, 4, 5, 6], 10)).toBe(false);
    expect(over(300001, [0, 1, 2, 3, 4, 5, 6], 10)).toBe(true);
    expect(over(30001, [6], 2)).toBe(true);
    expect(over(30000, [6], 2)).toBe(false);
  });
});
