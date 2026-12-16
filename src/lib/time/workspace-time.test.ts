import { describe, expect, it } from 'vitest';

import { formatDate } from '@/lib/format/date';
import { DEFAULT_INBOX_SETTINGS } from '@/lib/inbox/working-hours';
import { workspaceZoneOf } from '@/lib/analytics/range';
import {
  DEFAULT_TIME_ZONE, dayInZone, isValidTimeZone, minutesOfDayInZone, resolveTimeZone, startOfDayInZone,
  isoToZonedInput, timeZoneLabel, timeZoneOptions, timeZoneShortLabel, toZonedIso, wallTimeToUtc, zonedInputToIso,
} from './workspace-time';

describe('date-time fields in the workspace zone (commerce inputs)', () => {
  it('shows a stored instant on the workspace day, not the UTC one', () => {
    // 20:00 UTC on 30 November is 01:30 on 1 December in India.
    expect(isoToZonedInput('2026-11-30T20:00:00.000Z', 'Asia/Kolkata')).toBe('2026-12-01T01:30');
    expect(isoToZonedInput('2026-11-30T20:00:00.000Z', 'UTC')).toBe('2026-11-30T20:00');
    expect(zonedInputToIso('2026-12-01T01:30', 'Asia/Kolkata')).toBe('2026-11-30T20:00:00.000Z');
  });

  it('reads a typed time across a daylight saving change in New York', () => {
    // EST (-5) before 8 March 2026, EDT (-4) after; EDT until 1 November, then EST.
    expect(zonedInputToIso('2026-03-07T10:00', 'America/New_York')).toBe('2026-03-07T15:00:00.000Z');
    expect(zonedInputToIso('2026-03-09T10:00', 'America/New_York')).toBe('2026-03-09T14:00:00.000Z');
    expect(zonedInputToIso('2026-11-02T10:00', 'America/New_York')).toBe('2026-11-02T15:00:00.000Z');
    expect(isoToZonedInput('2026-03-09T14:00:00.000Z', 'America/New_York')).toBe('2026-03-09T10:00');
    // 02:30 on 8 March does not exist there: unreadable, never a silent shift.
    expect(zonedInputToIso('2026-03-08T02:30', 'America/New_York')).toBeUndefined();
  });

  it('keeps an end-of-day end time at the end of the workspace day', () => {
    // "Valid until 23:59 on 31 Dec" in India is 18:29 UTC; in New York (EST) it is 04:59 UTC the next day.
    expect(zonedInputToIso('2026-12-31T23:59', 'Asia/Kolkata')).toBe('2026-12-31T18:29:00.000Z');
    expect(zonedInputToIso('2026-12-31T23:59', 'America/New_York')).toBe('2027-01-01T04:59:00.000Z');
    expect(isoToZonedInput('2027-01-01T04:59:00.000Z', 'America/New_York')).toBe('2026-12-31T23:59');
  });

  it('round-trips, and empty or bad values stay distinct', () => {
    for (const zone of ['Asia/Kolkata', 'America/New_York', 'UTC']) {
      const iso = zonedInputToIso('2026-07-04T08:15', zone)!;
      expect(isoToZonedInput(iso, zone)).toBe('2026-07-04T08:15');
    }
    expect(zonedInputToIso('', 'Asia/Kolkata')).toBeNull();
    expect(zonedInputToIso('tomorrow', 'Asia/Kolkata')).toBeUndefined();
    expect(isoToZonedInput(null, 'Asia/Kolkata')).toBe('');
    expect(isoToZonedInput('not a date', 'Asia/Kolkata')).toBe('');
  });
});

describe('workspace time zone', () => {
  it('defaults to India time everywhere a workspace has not chosen one', () => {
    expect(DEFAULT_TIME_ZONE).toBe('Asia/Kolkata');
    expect(DEFAULT_INBOX_SETTINGS.timezone).toBe('Asia/Kolkata');
    expect(resolveTimeZone(undefined)).toBe('Asia/Kolkata');
    expect(workspaceZoneOf(null)).toBe('Asia/Kolkata');
  });

  it('rejects an invalid zone and falls back to India time', () => {
    for (const bad of ['', 'Mars/Olympus', 'Asia/Kolkata; DROP TABLE x', 42, null, 'x'.repeat(65)]) {
      expect(isValidTimeZone(bad)).toBe(false);
      expect(resolveTimeZone(bad)).toBe('Asia/Kolkata');
    }
    expect(resolveTimeZone('America/New_York')).toBe('America/New_York');
    expect(resolveTimeZone('UTC')).toBe('UTC');
  });

  it('renames old aliases browsers still report', () => {
    expect(resolveTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata');
    expect(timeZoneOptions()).toContain('Asia/Kolkata');
    expect(timeZoneOptions()).not.toContain('Asia/Calcutta');
    expect(timeZoneOptions()).toContain('UTC');
  });

  it('buckets days and reads wall-clock times in IST (+05:30, no DST)', () => {
    // 2026-03-10 19:00 UTC is 00:30 on the 11th in India.
    expect(dayInZone(new Date('2026-03-10T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-03-11');
    expect(dayInZone(new Date('2026-03-10T18:00:00Z'), 'Asia/Kolkata')).toBe('2026-03-10');
    expect(startOfDayInZone('2026-03-11', 'Asia/Kolkata').toISOString()).toBe('2026-03-10T18:30:00.000Z');
    expect(wallTimeToUtc('2026-03-11', '09:00', 'Asia/Kolkata')?.toISOString()).toBe('2026-03-11T03:30:00.000Z');
    expect(minutesOfDayInZone(new Date('2026-03-11T03:30:00Z'), 'Asia/Kolkata')).toBe(9 * 60);
    expect(formatDate('2026-03-11T03:30:00Z', { style: 'time', locale: 'en-IN', timeZone: 'Asia/Kolkata' })).toMatch(/^9:00\s?am$/i);
    expect(timeZoneShortLabel('Asia/Kolkata', 'en-IN')).toBe('IST');
    expect(timeZoneLabel('Asia/Kolkata', 'en-US')).toBe('India Standard Time (GMT+5:30)');
  });

  it('follows America/New_York across the March 2026 DST change without a fixed offset', () => {
    // Clocks went forward at 02:00 on 8 March 2026: 9:00 is 14:00 UTC before and 13:00 UTC after.
    expect(wallTimeToUtc('2026-03-07', '09:00', 'America/New_York')?.toISOString()).toBe('2026-03-07T14:00:00.000Z');
    expect(wallTimeToUtc('2026-03-09', '09:00', 'America/New_York')?.toISOString()).toBe('2026-03-09T13:00:00.000Z');
    // 02:30 does not exist that night.
    expect(wallTimeToUtc('2026-03-08', '02:30', 'America/New_York')).toBeNull();
    // The day itself is 23 hours long.
    const start = startOfDayInZone('2026-03-08', 'America/New_York').getTime();
    const end = startOfDayInZone('2026-03-09', 'America/New_York').getTime();
    expect((end - start) / 3_600_000).toBe(23);
    expect(dayInZone(new Date('2026-03-09T03:59:00Z'), 'America/New_York')).toBe('2026-03-08');
    expect(dayInZone(new Date('2026-03-09T04:00:00Z'), 'America/New_York')).toBe('2026-03-09');
    expect(minutesOfDayInZone(new Date('2026-03-09T13:00:00Z'), 'America/New_York')).toBe(9 * 60);
    expect(timeZoneShortLabel('America/New_York', 'en-US', new Date('2026-03-07T12:00:00Z'))).toBe('EST');
    expect(timeZoneShortLabel('America/New_York', 'en-US', new Date('2026-03-09T12:00:00Z'))).toBe('EDT');
  });

  it('returns null for unreadable wall-clock input instead of throwing', () => {
    expect(wallTimeToUtc('2026-13-01', '09:00', 'Asia/Kolkata')).toBeNull();
    expect(wallTimeToUtc('2026-03-11', '9am', 'Asia/Kolkata')).toBeNull();
    expect(wallTimeToUtc('2026-03-11', '09:00', 'Mars/Olympus')).toBeNull();
  });

  it('writes export timestamps as ISO with the zone offset, DST included', () => {
    expect(toZonedIso('2026-11-13T09:15:30.900Z', 'Asia/Kolkata')).toBe('2026-11-13T14:45:30+05:30');
    expect(toZonedIso(new Date('2026-03-08T06:59:00Z'), 'America/New_York')).toBe('2026-03-08T01:59:00-05:00');
    expect(toZonedIso(new Date('2026-03-09T13:00:00Z'), 'America/New_York')).toBe('2026-03-09T09:00:00-04:00');
    expect(toZonedIso('2026-11-13T09:15:00Z', 'UTC')).toBe('2026-11-13T09:15:00+00:00');
    expect(toZonedIso(null, 'UTC')).toBe('');
    expect(toZonedIso('not a date', 'UTC')).toBe('');
  });
});
