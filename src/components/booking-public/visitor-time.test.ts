import { describe, expect, it } from 'vitest';
import { localMidnight } from '@/lib/analytics/range';
import { addDays, localParts, zonedWallToUtc } from '@/lib/appointments/time';
import type { PublicSlot } from './api';
import { browserTimeZone, formatWhenZoned, locationWindow, sameClock, slotsInZone, windowInstants, windowWith } from './visitor-time';

const at = (day: string, hhmm: string, zone: string) => (zonedWallToUtc(day, hhmm, zone) as Date).toISOString();
const slot = (startAt: string): PublicSlot => ({ startAt, endAt: startAt, localDate: 'x', hhmm: 'x', remaining: 1 });
const clock = (startAt: string, zone: string) => {
  const { date, hhmm } = localParts(new Date(startAt), zone);
  return `${date} ${hhmm}`;
};

describe('the visitor sees the right hour, also where only one side changes its clocks', () => {
  // America changes on 14 March and 7 November 2027, Europe on 28 March and 31 October, India never.
  it.each([
    ['2027-03-12', '2027-03-12 10:00', '2027-03-12 05:00', '2027-03-12 15:30'],
    ['2027-03-15', '2027-03-15 10:00', '2027-03-15 06:00', '2027-03-15 15:30'],
    ['2027-03-29', '2027-03-29 10:00', '2027-03-29 05:00', '2027-03-29 14:30'],
    ['2027-11-01', '2027-11-01 10:00', '2027-11-01 06:00', '2027-11-01 15:30'],
    ['2027-11-08', '2027-11-08 10:00', '2027-11-08 05:00', '2027-11-08 15:30'],
  ])('10:00 in London on %s', (day, london, newYork, kolkata) => {
    const start = at(day, '10:00', 'Europe/London');
    expect([clock(start, 'Europe/London'), clock(start, 'America/New_York'), clock(start, 'Asia/Kolkata')]).toEqual([london, newYork, kolkata]);
    expect(slotsInZone([slot(start)], 'America/New_York', day)[0]).toMatchObject({ startAt: start, localDate: day, hhmm: newYork.slice(11) });
  });

  it('zones with 30 and 45 minutes, and the day before and after', () => {
    const start = at('2027-06-01', '09:00', 'Asia/Kolkata');
    expect(slotsInZone([slot(start)], 'Asia/Kathmandu', '2027-06-01')[0]).toMatchObject({ localDate: '2027-06-01', hhmm: '09:15' });
    expect(slotsInZone([slot(start)], 'Australia/Adelaide', '2027-06-01')[0]).toMatchObject({ localDate: '2027-06-01', hhmm: '13:00' });
    expect(slotsInZone([slot(start)], 'America/Los_Angeles', '2027-05-31')[0]).toMatchObject({ localDate: '2027-05-31', hhmm: '20:30' });
    const evening = at('2027-06-01', '20:00', 'Asia/Kolkata');
    expect(slotsInZone([slot(evening)], 'Pacific/Chatham', '2027-06-01')[0]).toMatchObject({ localDate: '2027-06-02', hhmm: '03:15' });
  });

  it('a time that comes twice stays two moments, each with its own zone name', () => {
    const [first, second] = ['2027-11-07T05:30:00.000Z', '2027-11-07T06:30:00.000Z'];
    const rows = slotsInZone([slot(first), slot(second)], 'America/New_York', '2027-11-07');
    expect(rows.map((r) => [r.startAt, r.hhmm])).toEqual([[first, '01:30'], [second, '01:30']]);
    expect(formatWhenZoned(first, 'America/New_York', 'en-US')).toMatch(/1:30.AM EDT$/);
    expect(formatWhenZoned(second, 'America/New_York', 'en-US')).toMatch(/1:30.AM EST$/);
  });
});

describe('the location days asked for cover the visitor days completely', () => {
  const zones = ['Europe/London', 'America/New_York', 'Asia/Kolkata', 'Asia/Kathmandu', 'Pacific/Chatham', 'Pacific/Kiritimati', 'Pacific/Pago_Pago',
    'Australia/Lord_Howe', 'America/Santiago', 'Africa/Cairo', 'UTC'];
  it('for every pair of zones, around each clock change, in at most 9 days', { timeout: 30_000 }, () => {
    const starts = ['2027-01-04', '2027-03-08', '2027-03-14', '2027-03-22', '2027-03-28', '2027-04-02', '2027-04-24', '2027-09-04', '2027-09-26',
      '2027-10-02', '2027-10-25', '2027-10-31', '2027-11-01', '2027-11-07', '2027-12-29'];
    for (const visitor of zones) for (const location of zones) for (const from of starts) {
      const span = locationWindow(from, visitor, location);
      const label = `${visitor} ${location} ${from}`;
      expect(span.days, label).toBeGreaterThanOrEqual(7);
      expect(span.days, label).toBeLessThanOrEqual(9);
      const [askedFrom, askedTo] = [localMidnight(span.from, location), localMidnight(addDays(span.from, span.days), location)].map(Number);
      const [seenFrom, seenTo] = [localMidnight(from, visitor), localMidnight(addDays(from, 7), visitor)].map(Number);
      expect(askedFrom <= seenFrom && seenTo <= askedTo, label).toBe(true);
    }
  });

  it('switching the clock moves the days only when the chosen moment is on a day outside them', () => {
    // 00:00 on 8 June in New York is 18:00 on 7 June in Honolulu; 20:00 on 14 June there is 05:30 on 15 June in Kolkata.
    expect(windowWith('2027-06-08', 'Pacific/Honolulu', '2027-06-08T04:00:00Z')).toBe('2027-06-07');
    expect(windowWith('2027-06-08', 'Asia/Kolkata', '2027-06-15T00:00:00Z')).toBe('2027-06-09');
    expect(windowWith('2027-06-08', 'Asia/Kolkata', '2027-06-14T18:00:00Z')).toBe('2027-06-08');
    expect(windowWith('2027-06-08', 'Asia/Kolkata', undefined)).toBe('2027-06-08');
  });

  it('drops what lies outside those days, so a half day is never shown as a whole one', () => {
    const slots = ['2027-05-31T18:00:00Z', '2027-06-01T18:00:00Z', '2027-06-08T18:00:00Z', '2027-06-08T19:00:00Z'].map(slot);
    // Kolkata: 23:30 on 31 May, 23:30 on 1 June, 23:30 on 8 June, 00:30 on 9 June.
    expect(slotsInZone(slots, 'Asia/Kolkata', '2027-06-01').map((s) => s.localDate)).toEqual(['2027-06-01']);
  });
});

describe('when the switch between the two clocks is shown', () => {
  it('not when both show the same time in this window, also under two names', () => {
    expect(sameClock('Asia/Kolkata', 'Asia/Colombo', windowInstants('2027-06-01', 'Asia/Kolkata'))).toBe(true);
    // Lagos and London agree in summer only.
    expect(sameClock('Africa/Lagos', 'Europe/London', windowInstants('2027-07-01', 'Africa/Lagos'))).toBe(true);
    expect(sameClock('Africa/Lagos', 'Europe/London', windowInstants('2027-10-28', 'Africa/Lagos'))).toBe(false);
    expect(sameClock('Asia/Kathmandu', 'Asia/Kolkata', windowInstants('2027-06-01', 'Asia/Kolkata'))).toBe(false);
  });

  it('a browser that names no usable zone keeps the time of the business', () => {
    for (const bad of [null, '', 'Etc/Unknown', 'Mars/Base', '+05:30', '-0300']) expect(browserTimeZone(bad)).toBeNull();
    expect(browserTimeZone('Asia/Calcutta')).toBe('Asia/Calcutta');
  });
});
