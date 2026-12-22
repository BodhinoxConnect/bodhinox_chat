// v3.0-e: the seconds between two instants that a schedule was open. Pure.

import { zonedWallToUtc } from '@/lib/appointments/time';
import { isHoliday, isValidTimeZone, parseWorkingHours, WEEKDAYS, type HoursSchedule, type TimeRange } from '@/lib/inbox/working-hours';
import { DEFAULT_TIME_ZONE } from '@/lib/time/default-zone';
import { addDays, localDay, localMidnight } from './range';

/** Longer waits count only their first days (waits older than 400 days are not measured, so this only bounds the loop). */
const MAX_DAYS = 400;
const WHOLE_DAY: TimeRange[] = [{ start: '00:00', end: '24:00' }];

/** A local wall time as an instant; one a clock change skips falls back to midnight plus its minutes. */
function instantOf(day: string, time: string, zone: string): number {
  const at = zonedWallToUtc(day, time, zone);
  if (at) return at.getTime();
  if (time === '24:00') return localMidnight(addDays(day, 1), zone).getTime();
  const [h, m] = time.split(':').map(Number);
  return localMidnight(day, zone).getTime() + (h * 60 + m) * 60_000;
}

/**
 * Whole open seconds in [from, to), by the rules of isWithinWorkingHours: a holiday is closed all day, a week without
 * any range is always open, an invalid zone falls back to India time. Never negative or more than the clock time.
 */
export function openSecondsBetween(schedule: HoursSchedule, from: Date, to: Date): number {
  const start = from.getTime(), end = to.getTime();
  if (!(end > start)) return 0;
  const zone = isValidTimeZone(schedule.timezone) ? schedule.timezone : DEFAULT_TIME_ZONE;
  const week = parseWorkingHours(schedule.working_hours) ?? {};
  const configured = WEEKDAYS.some((day) => week[day]?.length);
  const lastDay = localDay(to, zone);
  let open = 0;
  let counted = start; // Everything before it is already counted: ranges never overlap, even around a clock change.
  for (let day = localDay(from, zone), i = 0; day <= lastDay && i < MAX_DAYS; day = addDays(day, 1), i++) {
    if (isHoliday(schedule.holidays, day)) continue;
    const weekday = WEEKDAYS[(new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7];
    for (const range of configured ? week[weekday] ?? [] : WHOLE_DAY) {
      const opens = Math.max(instantOf(day, range.start, zone), counted);
      const closes = Math.min(instantOf(day, range.end, zone), end);
      if (closes <= opens) continue;
      open += closes - opens;
      counted = closes;
    }
  }
  return Math.floor(open / 1000);
}
