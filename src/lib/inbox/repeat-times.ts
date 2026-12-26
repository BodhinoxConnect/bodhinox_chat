/**
 * When the next message of a repeat goes out (A04 218). Pure. It is counted from the wall clock of the last one, so it keeps its local
 * time when the clocks change.
 */
import { isoWeekday, localParts, zonedWallToUtc } from '@/lib/appointments/time';
import { addDays } from '@/lib/analytics/range';
import type { RepeatRule } from './schedule-tools-contract';

/** A day and a time as the clock on the wall shows them. */
export interface WallTime { date: string; time: string }

export const isWeekend = (date: string): boolean => isoWeekday(date) > 5;

/** The instant of a wall time; one that the clocks jump over is moved to the first quarter of an hour that exists. */
export function wallInstant({ date, time }: WallTime, timeZone: string): Date {
  const [h, m] = time.split(':').map(Number);
  for (let minutes = h * 60 + m; ; minutes += 15) {
    const day = addDays(date, Math.floor(minutes / 1440));
    const at = zonedWallToUtc(day, `${String(Math.floor(minutes / 60) % 24).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`, timeZone);
    if (at) return at;
  }
}

export function wallTimeOf(at: Date, timeZone: string): WallTime {
  const { date, hhmm } = localParts(at, timeZone);
  return { date, time: hhmm };
}

/** The first time of the repeat after `last` that lies after `now`; null when its last day is over. What was missed is left out. */
export function nextRepeat(repeat: { rule: RepeatRule; until: string; last: WallTime }, timeZone: string, now: Date): { sendAt: Date; wall: WallTime } | null {
  const { rule, until, last } = repeat;
  for (let date = addDays(last.date, rule === 'weekly' ? 7 : 1); date <= until; date = addDays(date, rule === 'weekly' ? 7 : 1)) {
    if (rule === 'weekdays' && isWeekend(date)) continue;
    const wall = { date, time: last.time };
    const sendAt = wallInstant(wall, timeZone);
    if (sendAt > now) return { sendAt, wall };
  }
  return null;
}
