/** What is usual for a daily count, and an estimate of the days ahead. Pure. */

import { addDays } from '../range';
import type { Outlook } from './types';

/** Weeks of the same weekday that set what is usual. */
const WEEKS = 8;
/** Days with figures a workspace needs before anything counts as usual. */
const MIN_ACTIVE_DAYS = 10;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/** The known values of one weekday, `from` to `from + 7` weeks before `day`. */
function sameWeekday(byDay: Map<string, number>, day: string, from: number): number[] {
  return Array.from({ length: WEEKS }, (_, k) => byDay.get(addDays(day, -7 * (from + k)))).filter((v) => v !== undefined);
}

/** The middle of some counts and how far they usually stray: never under the noise of a count (one, when next to nothing is usual), nor a tenth of the middle. */
function usual(values: number[], scale = 1) {
  const middle = median(values);
  const centre = middle * scale;
  const mad = median(values.map((v) => Math.abs(v - middle))) * scale;
  return { centre, spread: Math.max(1.4826 * mad, Math.sqrt(Math.max(1, centre)), 0.1 * centre) };
}

const range = (centre: number, spread: number) => ({ low: Math.round(Math.max(0, centre - 2 * spread)), high: Math.round(centre + 2 * spread) });

/**
 * `all` is zero-filled daily counts, oldest first, up to the last complete day of the period. Each shown day is
 * judged only by earlier days; `ahead` days after the last shown day are estimated.
 */
export function outlookOf(all: { key: string; value: number }[], shown: string[], ahead: number): Outlook {
  // The zeros before the very first figure are days without the feature, not quiet days.
  const first = all.findIndex((p) => p.value > 0);
  const history = first < 0 ? [] : all.slice(first);
  const byDay = new Map(history.map((p) => [p.key, p.value]));
  const out: Outlook = { band: [], odd: [], next: [] };

  for (const key of shown) {
    const earlier = sameWeekday(byDay, key, 1);
    const active = history.filter((p) => p.key < key && p.key >= addDays(key, -7 * WEEKS) && p.value > 0).length;
    if (earlier.length < 4 || active < MIN_ACTIVE_DAYS) continue;
    const { centre, spread } = usual(earlier);
    const { low, high } = range(centre, spread);
    out.band.push({ key, low, high });
    const value = byDay.get(key);
    // At least 3 beyond the range, so tiny numbers do not flag. A day not in the history is not complete.
    if (value !== undefined && (value - high >= 3 || low - value >= 3)) out.odd.push({ key, value, low, high });
  }

  if (history.length < 28 || history.filter((p) => p.value > 0).length < MIN_ACTIVE_DAYS) return out;
  const values = history.map((p) => p.value);
  const long = mean(values.slice(-56));
  const level = long ? Math.min(2, Math.max(0.5, mean(values.slice(-14)) / long)) : 1;
  const last = history[history.length - 1].key;
  // Today is on the chart already but is not complete: the estimate starts the day after the last day shown.
  const skip = shown.filter((key) => key > last).length;
  for (let i = skip + 1; i <= skip + ahead; i++) {
    const key = addDays(last, i);
    // The latest weeks of this weekday that the history holds.
    const { centre, spread } = usual(sameWeekday(byDay, key, Math.ceil(i / 7)), level);
    out.next.push({ key, value: Math.round(centre), ...range(centre, spread * (1 + 0.05 * (i - 1))) });
  }
  return out;
}
