// v3.3-e: the days of the post calendar, in zones with and without daylight saving.
import { describe, expect, it } from 'vitest';

import type { PostView } from './post-api';
import { daysRange, monthDays, postsByDay, sameTimeOn, shiftMonth } from './post-days';

const post = (id: string, scheduledAt: string | null, publishedAt: string | null = null) => ({ id, scheduledAt, publishedAt }) as PostView;

describe('the months', () => {
  it('shows whole weeks from the first day of the week on', () => {
    const sunday = monthDays('2027-01', 0), monday = monthDays('2027-01', 1);
    expect([sunday[0], sunday.at(-1), sunday.length]).toEqual(['2026-12-27', '2027-02-06', 42]);
    expect([monday[0], monday.at(-1), monday.length]).toEqual(['2026-12-28', '2027-01-31', 35]);
    expect(monthDays('2027-02', 1)).toHaveLength(28); // starts on a Monday
    expect(monthDays('2028-02', 6).filter((day) => day.startsWith('2028-02'))).toHaveLength(29);
    for (let month = '2026-01'; month < '2030-01'; month = shiftMonth(month, 1)) for (const start of [0, 1, 6]) {
      const days = monthDays(month, start);
      expect(days.length % 7).toBe(0);
      expect(new Set(days).size).toBe(days.length);
      expect(days.length).toBeLessThanOrEqual(42); // the route takes 62 days
    }
  });
  it('goes over the end of a year', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftMonth('2027-01', -1)).toBe('2026-12');
  });
});

describe('the range', () => {
  it('runs from midnight to midnight of the workspace zone', () => {
    expect(daysRange(['2027-01-01', '2027-01-02'], 'Asia/Kolkata')).toEqual({ from: '2026-12-31T18:30:00.000Z', to: '2027-01-02T18:30:00.000Z' });
  });
  it('follows the clocks: a short day, a long day, and a day that starts at 1:00', () => {
    const hours = (day: string, zone: string) => { const { from, to } = daysRange([day], zone); return (Date.parse(to) - Date.parse(from)) / 3_600_000; };
    expect(hours('2027-03-14', 'America/New_York')).toBe(23);
    expect(hours('2027-11-07', 'America/New_York')).toBe(25);
    expect(hours('2027-04-30', 'Africa/Cairo')).toBe(23);
    expect(daysRange(['2027-04-30'], 'Africa/Cairo').from).toBe('2027-04-29T22:00:00.000Z');
  });
});

describe('the posts of a day', () => {
  it('puts a post on its day in the zone, around midnight too, in the order of time', () => {
    const posts = [post('late', '2027-01-05T18:29:00Z'), post('next', '2027-01-05T18:30:00Z'), post('early', '2027-01-04T18:30:00Z'), post('none', null)];
    const days = postsByDay(posts, 'Asia/Kolkata');
    expect([...days].map(([day, list]) => [day, list.map((p) => p.id)])).toEqual([['2027-01-05', ['early', 'late']], ['2027-01-06', ['next']]]);
    expect(postsByDay(posts, 'UTC').get('2027-01-05')!.map((p) => p.id)).toEqual(['late', 'next']);
  });
  it('goes by the time it was published, once it is', () => {
    expect([...postsByDay([post('p', '2027-01-05T10:00:00Z', '2027-01-07T10:00:00Z')], 'UTC').keys()]).toEqual(['2027-01-07']);
  });
  it('keeps the clock time on another day, also over a change of the clocks', () => {
    expect(sameTimeOn('2027-01-09', '2027-01-05T04:30:00Z', 'Asia/Kolkata')).toBe('2027-01-09T10:00');
    expect(sameTimeOn('2027-03-15', '2027-03-12T14:00:00Z', 'America/New_York')).toBe('2027-03-15T09:00');
  });
});
