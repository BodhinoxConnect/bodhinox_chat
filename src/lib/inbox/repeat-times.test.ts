import { describe, expect, it } from 'vitest';
import { nextRepeat, wallInstant, wallTimeOf } from './repeat-times';
import type { RepeatRule } from './schedule-tools-contract';

const NY = 'America/New_York', IN = 'Asia/Kolkata';
const next = (rule: RepeatRule, last: string, now: string, timeZone = IN, until = '2027-06-30') => {
  const [date, time] = last.split(' ');
  const found = nextRepeat({ rule, until, last: { date, time } }, timeZone, new Date(now));
  return found && [found.sendAt.toISOString(), `${found.wall.date} ${found.wall.time}`];
};

describe('the next message of a repeat (A04 218)', () => {
  it('daily, Monday to Friday and weekly keep the time of day', () => {
    // 2027-01-01 is a Friday; 09:00 in India is 03:30 UTC.
    expect(next('daily', '2027-01-01 09:00', '2027-01-01T03:30:05Z')).toEqual(['2027-01-02T03:30:00.000Z', '2027-01-02 09:00']);
    expect(next('weekdays', '2027-01-01 09:00', '2027-01-01T03:30:05Z')).toEqual(['2027-01-04T03:30:00.000Z', '2027-01-04 09:00']);
    expect(next('weekly', '2027-01-01 09:00', '2027-01-01T03:30:05Z')).toEqual(['2027-01-08T03:30:00.000Z', '2027-01-08 09:00']);
  });
  it('is always ahead of now: what was missed is left out', () => {
    expect(next('daily', '2027-01-01 09:00', '2027-01-04T03:30:00Z')?.[1]).toBe('2027-01-05 09:00');
    expect(next('daily', '2027-01-01 09:00', '2027-01-04T03:29:00Z')?.[1]).toBe('2027-01-04 09:00');
    expect(next('weekly', '2027-01-01 09:00', '2027-01-20T00:00:00Z')?.[1]).toBe('2027-01-22 09:00');
  });
  it('the last day counts, the one after it does not', () => {
    expect(next('daily', '2027-01-01 09:00', '2027-01-01T04:00:00Z', IN, '2027-01-02')?.[1]).toBe('2027-01-02 09:00');
    expect(next('daily', '2027-01-02 09:00', '2027-01-02T04:00:00Z', IN, '2027-01-02')).toBeNull();
    // Friday was the last working day before the end.
    expect(next('weekdays', '2027-01-01 09:00', '2027-01-01T04:00:00Z', IN, '2027-01-03')).toBeNull();
  });
  it('keeps the local time when the clocks change', () => {
    // New York goes forward on 2027-03-14 and back on 2027-11-07.
    expect(next('daily', '2027-03-13 09:00', '2027-03-13T14:00:05Z', NY)).toEqual(['2027-03-14T13:00:00.000Z', '2027-03-14 09:00']);
    expect(next('weekly', '2027-11-01 09:00', '2027-11-01T13:00:05Z', NY, '2027-12-31')).toEqual(['2027-11-08T14:00:00.000Z', '2027-11-08 09:00']);
  });
  it('a time the clocks jump over goes out just after it, and the ones after that are at their own time again', () => {
    expect(next('daily', '2027-03-13 02:30', '2027-03-13T07:30:05Z', NY)).toEqual(['2027-03-14T07:00:00.000Z', '2027-03-14 02:30']);
    expect(next('daily', '2027-03-14 02:30', '2027-03-14T07:00:05Z', NY)).toEqual(['2027-03-15T06:30:00.000Z', '2027-03-15 02:30']);
  });
  it('a time that comes twice goes out once, the first time', () => {
    expect(next('daily', '2027-11-06 01:30', '2027-11-06T05:30:05Z', NY, '2027-12-31')).toEqual(['2027-11-07T05:30:00.000Z', '2027-11-07 01:30']);
    expect(next('daily', '2027-11-07 01:30', '2027-11-07T05:30:05Z', NY, '2027-12-31')?.[1]).toBe('2027-11-08 01:30');
  });
  it('reads and writes wall times', () => {
    expect(wallTimeOf(new Date('2027-01-01T20:00:00Z'), IN)).toEqual({ date: '2027-01-02', time: '01:30' });
    expect(wallInstant({ date: '2027-01-02', time: '01:30' }, IN).toISOString()).toBe('2027-01-01T20:00:00.000Z');
  });
});
