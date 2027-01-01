// How often an ad with chosen days and hours really runs between its start and end. The hours are in the ad account's time
// zone, which is not stored, so callers get the lowest and highest count over every UTC offset in use. Pure: the server
// (cap, refusals) and the Create ad form share it. The workspace's budget cap, which counts these days, is here too.
import type { RunTimes } from './graph';

const MINUTE = 60_000, HOUR = 3_600_000, DAY_MS = 86_400_000;
/** Every UTC offset in use, standard or summer time, in minutes: the whole hours, and the ones between them. */
const UTC_OFFSETS = [...Array.from({ length: 27 }, (_, i) => (i - 12) * 60), -570, -210, -150, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825];

/** The run's windows (one per chosen day) that fall, also partly, inside start..end at one UTC offset. */
export function scheduledWindows({ days, fromHour, toHour }: RunTimes, start: number, end: number, offsetMinutes: number): number {
  const from = start + offsetMinutes * MINUTE, to = end + offsetMinutes * MINUTE;
  let count = 0;
  for (let day = Math.floor(from / DAY_MS); day * DAY_MS < to; day++) {
    // 1 January 1970 was a Thursday (4).
    if (days.includes((((day + 4) % 7) + 7) % 7) && day * DAY_MS + fromHour * HOUR < to && day * DAY_MS + toHour * HOUR > from) count++;
  }
  return count;
}

export function windowRange(runTimes: RunTimes, start: number, end: number): { least: number; most: number } {
  const counts = UTC_OFFSETS.map((offset) => scheduledWindows(runTimes, start, end, offset));
  return { least: Math.min(...counts), most: Math.max(...counts) };
}

interface RunDates { start_time: Date | null; end_time: Date | null; run_times?: RunTimes | null }

/** Days a lifetime budget is spread over (at least one): the chosen ones, when it only runs on some. Null when the object has no end. */
function budgetDays(object: RunDates, now: number): number | null {
  if (!object.end_time) return null;
  const from = Math.max(now, object.start_time?.getTime() ?? now);
  if (object.run_times) return Math.max(1, windowRange(object.run_times, from, object.end_time.getTime()).least);
  return Math.max(1, Math.ceil((object.end_time.getTime() - from) / DAY_MS));
}

/**
 * Whether a budget breaks the workspace cap: a daily budget above it, or a
 * lifetime budget above cap x the days it runs (a lifetime budget with no end
 * date cannot be checked, so it is refused while a cap is set).
 */
export function exceedsCap(cap: number | null, budget: { daily: number | null; lifetime: number | null },
  object: RunDates, now: number = Date.now()): boolean {
  if (cap === null) return false;
  if (budget.daily !== null && budget.daily > cap) return true;
  if (budget.lifetime !== null) {
    const days = budgetDays(object, now);
    if (days === null || budget.lifetime > cap * days) return true;
  }
  return false;
}
