import { describe, expect, it } from 'vitest';
import { closedSince, isHoliday, isOnShift, isValidTimeZone, isWithinWorkingHours, nextWindowKey, parseShiftWeek, parseWorkingHours, workingHoursTest } from './working-hours';

// 2026-11-02 is a Monday.
const weekdays = { mon: [{ start: '09:00', end: '18:00' }], tue: [{ start: '09:00', end: '18:00' }] };
const kolkata = { timezone: 'Asia/Kolkata', working_hours: weekdays };

describe('parseWorkingHours', () => {
  it('accepts and sorts valid ranges, dropping empty days', () => {
    expect(parseWorkingHours({ mon: [{ start: '14:00', end: '24:00' }, { start: '09:00', end: '12:00' }], sun: [] }))
      .toEqual({ mon: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '24:00' }] });
  });
  it.each([
    [null], [[]], [{ funday: [] }], [{ mon: [{ start: '9:00', end: '18:00' }] }],
    [{ mon: [{ start: '18:00', end: '09:00' }] }], [{ mon: [{ start: '09:00', end: '12:00' }, { start: '11:00', end: '13:00' }] }],
    [{ mon: [{ start: '24:00', end: '24:00' }] }], [{ mon: Array(5).fill({ start: '01:00', end: '02:00' }) }],
  ])('rejects %j', (value) => expect(parseWorkingHours(value)).toBeNull());
});

describe('isWithinWorkingHours', () => {
  it('evaluates the local wall clock of the workspace zone', () => {
    // 03:00 UTC = 08:30 IST (closed); 04:00 UTC = 09:30 IST (open).
    expect(isWithinWorkingHours(kolkata, new Date('2026-11-02T03:00:00Z'))).toBe(false);
    expect(isWithinWorkingHours(kolkata, new Date('2026-11-02T04:00:00Z'))).toBe(true);
    // 12:30 UTC = 18:00 IST: end is exclusive.
    expect(isWithinWorkingHours(kolkata, new Date('2026-11-02T12:30:00Z'))).toBe(false);
  });
  it('treats an unconfigured schedule as always open', () => {
    expect(isWithinWorkingHours({ timezone: 'UTC', working_hours: {} }, new Date('2026-11-01T03:00:00Z'))).toBe(true);
  });
  it('treats a missing day as closed and falls back to UTC for a bad zone', () => {
    expect(isWithinWorkingHours({ timezone: 'Not/AZone', working_hours: weekdays }, new Date('2026-11-04T10:00:00Z'))).toBe(false);
    expect(isWithinWorkingHours({ timezone: 'Not/AZone', working_hours: weekdays }, new Date('2026-11-02T10:00:00Z'))).toBe(true);
  });
  it('handles a range ending at midnight', () => {
    const late = { timezone: 'UTC', working_hours: { mon: [{ start: '22:00', end: '24:00' }] } };
    expect(isWithinWorkingHours(late, new Date('2026-11-02T23:59:00Z'))).toBe(true);
    expect(isWithinWorkingHours(late, new Date('2026-11-03T00:00:00Z'))).toBe(false);
  });
});

describe('nextWindowKey', () => {
  it('is null inside working hours', () => {
    expect(nextWindowKey(kolkata, new Date('2026-11-02T05:00:00Z'))).toBeNull();
  });
  it('gives every moment of one closed stretch the same key', () => {
    const evening = nextWindowKey(kolkata, new Date('2026-11-02T13:00:00Z'));
    const night = nextWindowKey(kolkata, new Date('2026-11-02T22:00:00Z'));
    expect(evening).toBe('open:2026-11-03T09:00');
    expect(night).toBe(evening);
    expect(nextWindowKey(kolkata, new Date('2026-11-02T03:00:00Z'))).toBe('open:2026-11-02T09:00');
  });
  it('skips closed days, across the week', () => {
    expect(nextWindowKey(kolkata, new Date('2026-11-03T13:00:00Z'))).toBe('open:2026-11-09T09:00');
  });
  it('wraps to the same weekday next week', () => {
    const odd = { timezone: 'UTC', working_hours: { mon: [{ start: '00:00', end: '01:00' }] } };
    expect(nextWindowKey(odd, new Date('2026-11-02T12:00:00Z'))).toBe('open:2026-11-09T00:00');
  });
});

describe('isValidTimeZone', () => {
  it('accepts IANA zones and rejects junk', () => {
    expect(isValidTimeZone('Asia/Kolkata')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(isValidTimeZone(42)).toBe(false);
  });
});

describe('holidays (v3.0-c)', () => {
  const on = (date: string, yearly = false) => ({ date, yearly });
  const always = (timezone: string, ...holidays: ReturnType<typeof on>[]) => ({ timezone, working_hours: {}, holidays });

  it('matches a single date once and a yearly one every year; 29 February only in leap years', () => {
    expect(isHoliday([on('2027-01-26')], '2027-01-26')).toBe(true);
    expect(isHoliday([on('2027-01-26')], '2028-01-26')).toBe(false);
    expect(isHoliday([on('2027-01-26', true)], '2028-01-26')).toBe(true);
    expect(isHoliday([on('2028-02-29', true)], '2032-02-29')).toBe(true);
    expect(['2029-02-28', '2029-03-01'].some((d) => isHoliday([on('2028-02-29', true)], d))).toBe(false);
    expect(isHoliday(undefined, '2027-01-26')).toBe(false);
  });
  it('closes the whole local day, to the minute, also with no week configured', () => {
    const india = always('Asia/Kolkata', on('2027-01-26'));
    expect(['2027-01-25T18:29:00Z', '2027-01-25T18:30:00Z', '2027-01-26T18:29:00Z', '2027-01-26T18:30:00Z']
      .map((at) => isWithinWorkingHours(india, new Date(at)))).toEqual([true, false, false, true]);
    const newYork = always('America/New_York', on('2027-01-26'));
    expect(['2027-01-26T04:59:00Z', '2027-01-26T05:00:00Z', '2027-01-27T04:59:00Z', '2027-01-27T05:00:00Z']
      .map((at) => isWithinWorkingHours(newYork, new Date(at)))).toEqual([true, false, false, true]);
    // Monday 10:00 IST is inside the week, but a holiday.
    expect(isWithinWorkingHours({ ...kolkata, holidays: [on('2026-11-02')] }, new Date('2026-11-02T04:30:00Z'))).toBe(false);
  });
  it('keys a holiday by the next opening after it', () => {
    expect(nextWindowKey(always('UTC', on('2027-01-26'), on('2027-01-27')), new Date('2027-01-26T10:00:00Z'))).toBe('open:2027-01-28T00:00');
    expect(nextWindowKey(always('UTC', on('2027-01-26')), new Date('2027-01-25T10:00:00Z'))).toBeNull();
    // Monday evening; Tuesday is a holiday, so the next opening is Monday week.
    expect(nextWindowKey({ ...kolkata, holidays: [on('2026-11-03')] }, new Date('2026-11-02T13:00:00Z'))).toBe('open:2026-11-09T09:00');
    // Holidays on every opening for two weeks: past the plain 7-day look-ahead.
    const holidays = ['2026-11-03', '2026-11-09', '2026-11-10'].map((d) => on(d));
    expect(nextWindowKey({ ...kolkata, holidays }, new Date('2026-11-02T13:00:00Z'))).toBe('open:2026-11-16T09:00');
  });
});

describe('closedSince (v3.0-c)', () => {
  const at = (iso: string) => new Date(iso);
  const utc = { timezone: 'UTC', working_hours: weekdays };
  it('is null while open', () => {
    expect(closedSince(utc, at('2026-11-02T10:00:00Z'))).toBeNull();
    expect(closedSince({ timezone: 'UTC', working_hours: {} }, at('2026-11-02T10:00:00Z'))).toBeNull();
  });
  it('finds the last closing: tonight, over the closed days, over a break', () => {
    expect(closedSince(utc, at('2026-11-02T20:00:00Z'))).toBe('2026-11-02T18:00');
    expect(closedSince(utc, at('2026-11-02T18:00:00Z'))).toBe('2026-11-02T18:00');
    expect(closedSince(utc, at('2026-11-03T08:00:00Z'))).toBe('2026-11-02T18:00');
    expect(closedSince(utc, at('2026-11-08T12:00:00Z'))).toBe('2026-11-03T18:00');
    const split = { timezone: 'UTC', working_hours: { mon: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] } };
    expect(closedSince(split, at('2026-11-02T13:00:00Z'))).toBe('2026-11-02T12:00');
  });
  it('rolls an end of 24:00 to the next day', () => {
    expect(closedSince({ timezone: 'UTC', working_hours: { mon: [{ start: '09:00', end: '24:00' }] } }, at('2026-11-03T02:00:00Z'))).toBe('2026-11-03T00:00');
  });
  it('passes over holidays, and does not move when one is added ahead', () => {
    const tuesdayOff = { ...utc, holidays: [{ date: '2026-11-03', yearly: false }] };
    expect(closedSince(tuesdayOff, at('2026-11-03T12:00:00Z'))).toBe('2026-11-02T18:00');
    const tonight = at('2026-11-02T20:00:00Z');
    expect(nextWindowKey(tuesdayOff, tonight)).not.toBe(nextWindowKey(utc, tonight));
    expect(closedSince(tuesdayOff, tonight)).toBe(closedSince(utc, tonight));
    expect(closedSince({ timezone: 'UTC', working_hours: {}, holidays: tuesdayOff.holidays }, at('2026-11-03T12:00:00Z'))).toBe('2026-11-03T00:00');
  });
});

describe('shifts (v3.0-c)', () => {
  const night = { mon: [{ start: '22:00', end: '06:00' }] };
  it('accepts a shift that ends the next day and turns an end of 00:00 into 24:00', () => {
    expect(parseShiftWeek({ ...night, tue: [] })).toEqual(night);
    expect(parseShiftWeek({ mon: [{ start: '18:00', end: '00:00' }, { start: '09:00', end: '12:00' }] }))
      .toEqual({ mon: [{ start: '09:00', end: '12:00' }, { start: '18:00', end: '24:00' }] });
  });
  it.each([
    [null], [[]], [{ funday: [] }], [{ mon: [{ start: '09:00', end: '09:00' }] }], [{ mon: [{ start: '9:00', end: '18:00' }] }],
    [{ mon: [{ start: '24:00', end: '06:00' }] }], [{ mon: [{ start: '09:00', end: '10:00' }, { start: '09:00', end: '12:00' }] }],
    [{ mon: ['01', '02', '03', '04', '05'].map((h) => ({ start: `${h}:00`, end: `${h}:30` })) }],
  ])('rejects %j', (value) => expect(parseShiftWeek(value)).toBeNull());
  it('carries a night shift into the next morning', () => {
    const on = (iso: string) => isOnShift(night, 'UTC', new Date(iso));
    expect(['2026-11-02T21:59:00Z', '2026-11-02T23:00:00Z', '2026-11-03T05:59:00Z', '2026-11-03T06:00:00Z', '2026-11-03T23:00:00Z', '2026-11-02T05:00:00Z'].map(on))
      .toEqual([false, true, true, false, false, false]);
    expect(isOnShift({ sun: [{ start: '22:00', end: '06:00' }] }, 'UTC', new Date('2026-11-02T03:00:00Z'))).toBe(true);
  });
  it('ends at midnight for 24:00, uses the workspace zone, and is always on without shifts', () => {
    const late = { mon: [{ start: '18:00', end: '24:00' }] };
    expect(isOnShift(late, 'UTC', new Date('2026-11-02T23:59:00Z'))).toBe(true);
    expect(isOnShift(late, 'UTC', new Date('2026-11-03T00:00:00Z'))).toBe(false);
    // 13:00 UTC is 18:30 in India.
    expect(isOnShift(late, 'Asia/Kolkata', new Date('2026-11-02T13:00:00Z'))).toBe(true);
    expect(isOnShift({}, 'UTC', new Date('2026-11-02T13:00:00Z'))).toBe(true);
  });
});

it('works out the wall clock per quarter of an hour, and says the same as minute by minute', () => {
  const days = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => [day, [{ start: '02:07', end: '23:41' }]]));
  // Clock changes: Berlin (both), New York, Lord Howe (half an hour), Chatham (12:45); Kathmandu is 5:45 ahead.
  for (const [timezone, from] of [['Europe/Berlin', '2026-03-28T20:00Z'], ['Europe/Berlin', '2026-10-24T20:00Z'], ['America/New_York', '2026-11-01T00:00Z'],
    ['Australia/Lord_Howe', '2026-04-04T10:00Z'], ['Pacific/Chatham', '2026-04-04T10:00Z'], ['Asia/Kathmandu', '2026-11-01T00:00Z']]) {
    const settings = { timezone, working_hours: days }, test = workingHoursTest(settings);
    const wrong = Array.from({ length: 1440 }, (_, i) => new Date(Date.parse(from) + i * 60_000)).filter((at) => test(at) !== isWithinWorkingHours(settings, at));
    expect(wrong).toEqual([]);
  }
});
