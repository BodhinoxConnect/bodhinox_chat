import { describe, expect, it } from 'vitest';
import type { HoursSchedule } from '@/lib/inbox/working-hours';
import { openSecondsBetween } from './open-seconds';

const nine = [{ start: '09:00', end: '18:00' }];
const office = { mon: nine, tue: nine, wed: nine, thu: nine, fri: nine };
const schedule = (working_hours: unknown, timezone = 'Asia/Kolkata', holidays: { date: string; yearly: boolean }[] = []): HoursSchedule =>
  ({ timezone, working_hours, holidays }) as HoursSchedule;
const ist = (text: string) => new Date(`${text}+05:30`);
const clock = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 1000;

// 2026-12-04 is a Friday, 2026-12-07 a Monday.
describe('open seconds between two instants', () => {
  it('equals clock time inside one open stretch', () => {
    expect(openSecondsBetween(schedule(office), ist('2026-12-07T10:00:00'), ist('2026-12-07T11:30:15'))).toBe(5415);
  });

  it('counts Friday 17:50 to Monday 09:10 as 20 minutes', () => {
    expect(openSecondsBetween(schedule(office), ist('2026-12-04T17:50:00'), ist('2026-12-07T09:10:00'))).toBe(1200);
  });

  it('counts nothing on a holiday, for one date or every year', () => {
    const wait = [ist('2026-12-04T17:50:00'), ist('2026-12-07T09:10:00')] as const;
    expect(openSecondsBetween(schedule(office, 'Asia/Kolkata', [{ date: '2026-12-07', yearly: false }]), ...wait)).toBe(600);
    expect(openSecondsBetween(schedule(office, 'Asia/Kolkata', [{ date: '2020-12-07', yearly: true }]), ...wait)).toBe(600);
    expect(openSecondsBetween(schedule(office, 'Asia/Kolkata', [{ date: '2020-12-07', yearly: false }]), ...wait)).toBe(1200);
  });

  it('runs on across midnight for a night shift', () => {
    const night = { mon: [{ start: '22:00', end: '24:00' }], tue: [{ start: '00:00', end: '06:00' }] };
    expect(openSecondsBetween(schedule(night), ist('2026-12-07T23:00:00'), ist('2026-12-08T01:00:00'))).toBe(7200);
    expect(openSecondsBetween(schedule(night), ist('2026-12-07T21:00:00'), ist('2026-12-08T08:00:00'))).toBe(8 * 3600);
  });

  it('is always open without configured hours, except on holidays, by the local day', () => {
    const from = ist('2026-12-06T23:50:00'), to = ist('2026-12-08T00:10:00');
    expect(openSecondsBetween(schedule({}), from, to)).toBe(clock(from, to));
    // Ten minutes before local midnight and ten after; the holiday between them is closed.
    expect(openSecondsBetween(schedule({}, 'Asia/Kolkata', [{ date: '2026-12-07', yearly: false }]), from, to)).toBe(1200);
  });

  it('stays right over a clock change', () => {
    // New York skips 02:00-03:00 on 2026-03-08 and repeats 01:00-02:00 on 2026-11-01 (both Sundays).
    const early = { sun: [{ start: '01:30', end: '02:30' }, { start: '02:30', end: '04:00' }] };
    for (const [from, to] of [['2026-03-08T05:00:00Z', '2026-03-08T12:00:00Z'], ['2026-11-01T04:00:00Z', '2026-11-01T12:00:00Z']]) {
      const [a, b] = [new Date(from), new Date(to)];
      const open = openSecondsBetween(schedule(early, 'America/New_York'), a, b);
      expect(Number.isInteger(open)).toBe(true);
      expect(open).toBeGreaterThan(0);
      expect(open).toBeLessThanOrEqual(clock(a, b));
      expect(openSecondsBetween(schedule({}, 'America/New_York'), a, b)).toBe(clock(a, b));
    }
  });

  it('is 0 for an empty or backwards stretch', () => {
    const at = ist('2026-12-07T10:00:00');
    expect(openSecondsBetween(schedule(office), at, at)).toBe(0);
    expect(openSecondsBetween(schedule(office), at, new Date(at.getTime() - 1000))).toBe(0);
  });

  it('falls back to India time for an invalid zone', () => {
    expect(openSecondsBetween(schedule(office, 'Mars/Base'), ist('2026-12-04T17:50:00'), ist('2026-12-07T09:10:00'))).toBe(1200);
  });

  it('never exceeds the clock time', () => {
    for (let i = 0; i < 200; i++) {
      const from = new Date(Date.UTC(2026, 9, 25, 0, i * 97)), to = new Date(from.getTime() + i * 1_234_567);
      for (const zone of ['Asia/Kolkata', 'America/New_York', 'Europe/London']) {
        const open = openSecondsBetween(schedule(office, zone), from, to);
        expect(open).toBeGreaterThanOrEqual(0);
        expect(open).toBeLessThanOrEqual(clock(from, to));
      }
    }
  });
});
