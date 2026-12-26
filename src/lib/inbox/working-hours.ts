/**
 * Workspace working hours (workspace_inbox_settings.working_hours) evaluated in
 * the workspace's IANA time zone. Pure: no I/O, so the worker, routes and UI
 * share one interpretation.
 *
 * Shape: {"mon":[{"start":"09:00","end":"18:00"}], ...}. Times are local wall
 * clock "HH:MM"; end is exclusive and may be "24:00". A day that is missing or
 * has no ranges is closed. A schedule with no ranges at all means working hours
 * are not configured, which counts as always open (no away message is sent).
 *
 * v3.0-c: a schedule may carry holidays (whole local days, single or yearly), which
 * close the day even when no week is configured; without holidays every answer is
 * as before. Shifts (a member's week, whose ranges may end the next day) are read
 * here too. Which week and holidays apply to a chat is decided in ./hours.ts.
 */
import { DEFAULT_TIME_ZONE } from '@/lib/time/default-zone';

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export interface TimeRange { start: string; end: string }
export type WorkingHours = Partial<Record<Weekday, TimeRange[]>>;

/** Columns of workspace_inbox_settings, as read by the app and worker. */
export interface InboxSettings {
  timezone: string;
  working_hours: WorkingHours;
  away_message_enabled: boolean;
  away_message: string | null;
  auto_resolve_after_hours: number | null;
  sla_first_response_minutes: number | null;
}

/** Values used when a workspace has no settings row yet. */
export const DEFAULT_INBOX_SETTINGS: InboxSettings = {
  timezone: DEFAULT_TIME_ZONE,
  working_hours: {},
  away_message_enabled: false,
  away_message: null,
  auto_resolve_after_hours: null,
  sla_first_response_minutes: null,
};

export const MAX_RANGES_PER_DAY = 4;

/** v3.0-c: a whole local day off; yearly = the same month and day every year. */
export interface Holiday { date: string /* YYYY-MM-DD */; yearly: boolean }
/** v3.0-c: who gets the away reply: the customer, or the team as a private note. */
export const AWAY_REPLY_MODES = ['customer', 'note'] as const;
export type AwayReplyMode = (typeof AWAY_REPLY_MODES)[number];
export type HoursSchedule = Pick<InboxSettings, 'timezone' | 'working_hours'> & { holidays?: readonly Holiday[] };

/** How far the holiday-aware walks look: over a year, so a yearly holiday is always passed. */
const HOLIDAY_WALK_DAYS = 400;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const SUNDAY_FIRST: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function minutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and normalise a working-hours value from a request or the database.
 * Returns null when the shape is invalid (unknown day, bad time, start >= end,
 * overlapping ranges or more than MAX_RANGES_PER_DAY). Ranges come back sorted.
 */
export function parseWorkingHours(value: unknown): WorkingHours | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: WorkingHours = {};
  for (const [day, ranges] of Object.entries(value as Record<string, unknown>)) {
    if (!(WEEKDAYS as readonly string[]).includes(day) || !Array.isArray(ranges)) return null;
    if (ranges.length > MAX_RANGES_PER_DAY) return null;
    const parsed: TimeRange[] = [];
    for (const range of ranges) {
      if (!range || typeof range !== 'object') return null;
      const { start, end } = range as Record<string, unknown>;
      if (typeof start !== 'string' || typeof end !== 'string' || !TIME.test(start) || !TIME.test(end)) return null;
      if (start === '24:00' || minutes(start) >= minutes(end)) return null;
      parsed.push({ start, end });
    }
    parsed.sort((a, b) => minutes(a.start) - minutes(b.start));
    for (let i = 1; i < parsed.length; i++) if (minutes(parsed[i].start) < minutes(parsed[i - 1].end)) return null;
    if (parsed.length) out[day as Weekday] = parsed;
  }
  return out;
}

interface LocalTime { date: string; weekdayIndex: number; minute: number }

const localFormat = (timeZone: string) => new Intl.DateTimeFormat('en-US', {
  timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

/** Wall-clock date (YYYY-MM-DD), weekday (0 = Sunday) and minute of day in a zone. */
function localTime(date: Date, timeZone: string, format = localFormat(timeZone)): LocalTime {
  const parts = Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
  const y = Number(parts.year), m = Number(parts.month), d = Number(parts.day);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekdayIndex: new Date(Date.UTC(y, m - 1, d)).getUTCDay(),
    minute: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/**
 * localTime for many instants: the wall clock is worked out once per quarter of an hour and the minutes are added, because
 * formatting a date is slow and every zone's offset and clock change falls on a quarter hour. Share one between schedules.
 */
export function localClock(): (date: Date, timeZone: string) => LocalTime {
  const zones = new Map<string, { format: Intl.DateTimeFormat; quarters: Map<number, LocalTime> }>();
  return (date, timeZone) => {
    let zone = zones.get(timeZone);
    if (!zone) zones.set(timeZone, zone = { format: localFormat(timeZone), quarters: new Map() });
    const minute = Math.floor(date.getTime() / 60_000), quarter = Math.floor(minute / 15);
    let start = zone.quarters.get(quarter);
    if (!start) zone.quarters.set(quarter, start = localTime(new Date(quarter * 900_000), timeZone, zone.format));
    return { ...start, minute: start.minute + minute - quarter * 15 };
  };
}

function addDays(date: string, days: number): { date: string; weekdayIndex: number } {
  const [y, m, d] = date.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return { date: next.toISOString().slice(0, 10), weekdayIndex: next.getUTCDay() };
}

function hasSchedule(hours: WorkingHours): boolean {
  return WEEKDAYS.some((day) => (hours[day]?.length ?? 0) > 0);
}

function zoneOf(settings: Pick<InboxSettings, 'timezone'>): string {
  return isValidTimeZone(settings.timezone) ? settings.timezone : DEFAULT_TIME_ZONE;
}

/** Whether a local date is a holiday. A yearly 29 February only exists in leap years. */
export function isHoliday(holidays: readonly Holiday[] | undefined, localDate: string): boolean {
  return (holidays ?? []).some((h) => (h.yearly ? h.date.slice(5) === localDate.slice(5) : h.date === localDate));
}

/**
 * Whether `date` falls inside the workspace's working hours. A holiday is
 * closed all day; otherwise an unconfigured schedule is always open. An invalid
 * time zone falls back to India time.
 */
export function isWithinWorkingHours(settings: HoursSchedule, date: Date = new Date()): boolean {
  return workingHoursTest(settings, localTime)(date);
}

/** isWithinWorkingHours for many instants of one schedule (reports): the week is read once, and the wall clock through `clock`. */
export function workingHoursTest(settings: HoursSchedule, clock: (date: Date, timeZone: string) => LocalTime = localClock()): (date: Date) => boolean {
  const hours = parseWorkingHours(settings.working_hours) ?? {};
  const configured = hasSchedule(hours);
  if (!configured && !settings.holidays?.length) return () => true;
  const zone = zoneOf(settings);
  return (date) => {
    const now = clock(date, zone);
    if (isHoliday(settings.holidays, now.date)) return false;
    if (!configured) return true;
    return (hours[SUNDAY_FIRST[now.weekdayIndex]] ?? [])
      .some((r) => minutes(r.start) <= now.minute && now.minute < minutes(r.end));
  };
}

/** Whether a week has any opening time; without one a chat counts as always open. */
export const hasOpeningTimes = (week: unknown): boolean => hasSchedule(parseWorkingHours(week) ?? {});

/** The longest slot, in minutes, in which none of these weeks opens or closes: 15, or 5, 3 or 1 with odd times. */
export function hoursSlotMinutes(weeks: readonly unknown[]): number {
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  return weeks.flatMap((week) => Object.values(parseWorkingHours(week) ?? {}).flat())
    .reduce((slot, r) => gcd(gcd(slot, minutes(r.start)), minutes(r.end)), 15);
}

/**
 * Identifies the off-hours window that `date` is in, for away_message_sends
 * (one away message per conversation per window). Every moment of one closed
 * stretch maps to the same key: the local wall time at which the workspace
 * next opens, e.g. "open:2026-11-03T09:00". Returns null when `date` is inside
 * working hours (or none are configured). Holidays are skipped; with no week
 * configured the next opening is the start of the next day that is not one.
 * Keys are at most 22 chars; the "closed:<local date>" fallback is defensive (a
 * schedule always reopens).
 */
export function nextWindowKey(settings: HoursSchedule, date: Date = new Date()): string | null {
  if (isWithinWorkingHours(settings, date)) return null;
  const hours = parseWorkingHours(settings.working_hours) ?? {};
  const configured = hasSchedule(hours);
  const now = localTime(date, zoneOf(settings));
  const lookAhead = settings.holidays?.length ? HOLIDAY_WALK_DAYS : 7;
  for (let offset = 0; offset <= lookAhead; offset++) {
    const day = offset === 0 ? { date: now.date, weekdayIndex: now.weekdayIndex } : addDays(now.date, offset);
    if (isHoliday(settings.holidays, day.date)) continue;
    if (!configured) return `open:${day.date}T00:00`;
    const opening = (hours[SUNDAY_FIRST[day.weekdayIndex]] ?? [])
      .find((r) => offset > 0 || minutes(r.start) > now.minute);
    if (opening) return `open:${day.date}T${opening.start}`;
  }
  return `closed:${now.date}`;
}

/**
 * The local wall time ("YYYY-MM-DDTHH:MM") at which the closed stretch that
 * `date` is in began: the last closing time before it, with holidays passed
 * over. Null when open. Unlike the window key it does not move when a holiday is
 * added ahead, so it tells whether an away reply already went out in this stretch.
 */
export function closedSince(settings: HoursSchedule, date: Date): string | null {
  if (isWithinWorkingHours(settings, date)) return null;
  const hours = parseWorkingHours(settings.working_hours) ?? {};
  const configured = hasSchedule(hours);
  const now = localTime(date, zoneOf(settings));
  for (let back = 0; back <= HOLIDAY_WALK_DAYS; back++) {
    const day = back === 0 ? { date: now.date, weekdayIndex: now.weekdayIndex } : addDays(now.date, -back);
    if (isHoliday(settings.holidays, day.date)) continue;
    if (!configured) return `${addDays(day.date, 1).date}T00:00`;
    const closing = (hours[SUNDAY_FIRST[day.weekdayIndex]] ?? []).findLast((r) => back > 0 || minutes(r.end) <= now.minute);
    if (closing) return closing.end === '24:00' ? `${addDays(day.date, 1).date}T00:00` : `${day.date}T${closing.end}`;
  }
  return `${addDays(now.date, -HOLIDAY_WALK_DAYS).date}T00:00`;
}

/** v3.0-c: a member's shifts by the day they start on; an end at or before the start is on the next day. */
export type ShiftWeek = Partial<Record<Weekday, TimeRange[]>>;

/**
 * Validate and normalise a shift week. Like parseWorkingHours, except that a
 * range may end the next day ("22:00" to "06:00"; an end of "00:00" becomes
 * "24:00") and ranges may overlap. Two shifts of a day cannot start together.
 */
export function parseShiftWeek(value: unknown): ShiftWeek | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: ShiftWeek = {};
  for (const [day, ranges] of Object.entries(value as Record<string, unknown>)) {
    if (!(WEEKDAYS as readonly string[]).includes(day) || !Array.isArray(ranges) || ranges.length > MAX_RANGES_PER_DAY) return null;
    const parsed: TimeRange[] = [];
    for (const range of ranges) {
      if (!range || typeof range !== 'object') return null;
      const { start, end } = range as Record<string, unknown>;
      if (typeof start !== 'string' || typeof end !== 'string' || !TIME.test(start) || !TIME.test(end)) return null;
      if (start === '24:00' || start === end || parsed.some((r) => r.start === start)) return null;
      parsed.push({ start, end: end === '00:00' ? '24:00' : end });
    }
    parsed.sort((a, b) => minutes(a.start) - minutes(b.start));
    if (parsed.length) out[day as Weekday] = parsed;
  }
  return out;
}

/** Whether a member with these shifts is on shift at `date`. No shifts at all means always on shift. */
export function isOnShift(week: ShiftWeek, timeZone: string, date: Date): boolean {
  if (!hasSchedule(week)) return true;
  const { weekdayIndex, minute } = localTime(date, zoneOf({ timezone: timeZone }));
  const today = week[SUNDAY_FIRST[weekdayIndex]] ?? [];
  const yesterday = week[SUNDAY_FIRST[(weekdayIndex + 6) % 7]] ?? [];
  return today.some((r) => minutes(r.start) <= minute && (minutes(r.end) < minutes(r.start) || minute < minutes(r.end)))
    || yesterday.some((r) => minutes(r.end) < minutes(r.start) && minute < minutes(r.end));
}
