/**
 * Backlog 330 b: the visitor's own time zone on the booking pages (pure; tested in visitor-time.test.ts). Only what is shown
 * changes: the server still offers, gets and checks one exact moment. Every time is converted at its own date, so clock
 * changes on either side are right; no hours are added by hand.
 */
import { localMidnight } from '@/lib/analytics/range';
import { addDays, isValidTimeZone, localDay, localParts, zoneLabel } from '@/lib/appointments/time';
import { formatWhen, WINDOW_DAYS, type PublicSlot } from './api';

/** The browser's zone, or null when it names none this page can use (an offset is not a zone). */
export function browserTimeZone(zone: unknown = Intl.DateTimeFormat().resolvedOptions().timeZone): string | null {
  return isValidTimeZone(zone) && !/^[+-]/.test(zone) ? zone : null;
}

/** Whether two zones show the same date and time at every one of these moments. */
export function sameClock(a: string, b: string, instants: (string | Date)[]): boolean {
  return instants.every((at) => {
    const [x, y] = [localParts(new Date(at), a), localParts(new Date(at), b)];
    return x.date === y.date && x.hhmm === y.hhmm;
  });
}

/** The starts of the visitor's days in a window, and its end: enough to see a clock change on either side. */
export const windowInstants = (from: string, zone: string): Date[] =>
  Array.from({ length: WINDOW_DAYS + 1 }, (_, i) => localMidnight(addDays(from, i), zone));

/** The location's days that cover the visitor's days [from, from + 7) completely: 8, or 9 around a clock change. */
export function locationWindow(from: string, visitorZone: string, locationZone: string): { from: string; days: number } {
  const first = localDay(localMidnight(from, visitorZone), locationZone);
  const last = localDay(new Date(localMidnight(addDays(from, WINDOW_DAYS), visitorZone).getTime() - 1), locationZone);
  return { from: first, days: (Date.parse(last) - Date.parse(first)) / 86_400_000 + 1 };
}

/** The first day to list after the clock was switched: moved just enough for the chosen moment, which can be a day earlier or later there. */
export function windowWith(from: string, zone: string, chosen: string | undefined): string {
  if (!chosen) return from;
  const day = localDay(new Date(chosen), zone);
  if (day < from) return day;
  return day >= addDays(from, WINDOW_DAYS) ? addDays(day, 1 - WINDOW_DAYS) : from;
}

/** The same moments under the visitor's dates and times, only for their days [from, from + 7). */
export function slotsInZone(slots: PublicSlot[], zone: string, from: string): PublicSlot[] {
  const end = addDays(from, WINDOW_DAYS);
  return slots.map((slot) => {
    const { date, hhmm } = localParts(new Date(slot.startAt), zone);
    return { ...slot, localDate: date, hhmm };
  }).filter((slot) => slot.localDate >= from && slot.localDate < end);
}

/** A date and time with its zone written behind it. */
export const formatWhenZoned = (iso: string, zone: string, locale: string): string =>
  `${formatWhen(iso, zone, locale)} ${zoneLabel(new Date(iso), zone, locale)}`;
