/**
 * The workspace time zone: one IANA name per workspace (workspace_inbox_settings.timezone,
 * edited in Settings > Workspace), used wherever a time is shown to staff or a wall-clock
 * time ("9:00", "today") is interpreted. Pure and client-safe; the database read is
 * workspaceTimezone in @/lib/analytics/range.
 *
 * Conversions are DST-safe (they reuse the zone-offset helpers analytics and booking
 * already share); nothing here adds a fixed offset. Billing months are deliberately India
 * time platform-wide and do not use this.
 */
import { localDay, localMidnight, workspaceZoneOf } from '@/lib/analytics/range';
import { zonedWallToUtc } from '@/lib/appointments/time';
import { CURRENT_ZONE_NAMES } from '@/lib/appointments/time-zone-names';
import { isValidTimeZone } from '@/lib/inbox/working-hours';
import { DEFAULT_TIME_ZONE } from './default-zone';

export { DEFAULT_TIME_ZONE, isValidTimeZone };

/** A usable zone: the value when it is a valid IANA name (old aliases renamed), else the default. */
export function resolveTimeZone(value: unknown): string {
  return workspaceZoneOf(typeof value === 'string' ? value : null);
}

/** The local calendar day (YYYY-MM-DD) of an instant in the zone: the day bucket. */
export function dayInZone(instant: Date, timeZone: string): string {
  return localDay(instant, timeZone);
}

/** The instant local midnight starts a YYYY-MM-DD day in the zone. Throws on a malformed day. */
export function startOfDayInZone(day: string, timeZone: string): Date {
  return localMidnight(day, timeZone);
}

/** The instant of a wall-clock "HH:MM" on a YYYY-MM-DD day in the zone; null inside a DST gap or for bad input. */
export function wallTimeToUtc(day: string, hhmm: string, timeZone: string): Date | null {
  try {
    return zonedWallToUtc(day, hhmm, timeZone);
  } catch {
    return null;
  }
}

/** A `datetime-local` value ("YYYY-MM-DDTHH:MM") showing an instant's wall-clock time in the zone. */
export function toZonedInput(instant: Date, timeZone: string): string {
  const minutes = minutesOfDayInZone(instant, timeZone);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${dayInZone(instant, timeZone)}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

const LOCAL_INPUT = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/;

/** The instant a `datetime-local` value means when read in the zone; null when unreadable or in a DST gap. */
export function fromZonedInput(local: string, timeZone: string): Date | null {
  const m = LOCAL_INPUT.exec(local);
  return m ? wallTimeToUtc(m[1], m[2], timeZone) : null;
}

/** A stored ISO instant (or null) as a `datetime-local` value in the zone; '' when empty or unreadable. */
export function isoToZonedInput(iso: string | null | undefined, timeZone: string): string {
  if (!iso) return '';
  const instant = new Date(iso);
  return Number.isNaN(instant.getTime()) ? '' : toZonedInput(instant, timeZone);
}

/**
 * A `datetime-local` value read in the zone as the ISO instant to store: null for an empty field,
 * undefined when it is unreadable or falls in a DST gap (the caller shows the field as invalid).
 */
export function zonedInputToIso(local: string, timeZone: string): string | null | undefined {
  if (!local) return null;
  return fromZonedInput(local, timeZone)?.toISOString() ?? undefined;
}

/**
 * An instant as ISO 8601 with the zone's offset, e.g. "2026-11-13T14:45:00+05:30": the workspace's
 * wall-clock time for exports, still unambiguous for spreadsheets and scripts. '' for empty or bad input.
 */
export function toZonedIso(value: Date | string | null | undefined, timeZone: string): string {
  if (value === null || value === undefined || value === '') return '';
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  const offset = Math.round((wall - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
  const pad = (n: number, width = 2) => String(n).padStart(width, '0');
  const abs = Math.abs(offset);
  return `${pad(get('year'), 4)}-${pad(get('month'))}-${pad(get('day'))}T${pad(get('hour') % 24)}:${pad(get('minute'))}:${pad(get('second'))}`
    + `${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Minutes since local midnight (0-1439) of an instant in the zone. */
export function minutesOfDayInZone(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return (get('hour') % 24) * 60 + get('minute');
}

/**
 * Every zone a picker offers: the runtime's IANA list with old aliases renamed (browsers still
 * list Asia/Calcutta), plus UTC and `current`, sorted.
 */
export function timeZoneOptions(current?: string): string[] {
  let supported: string[] = [];
  try {
    supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
  } catch {
    supported = [];
  }
  const zones = new Set<string>(['UTC', DEFAULT_TIME_ZONE]);
  for (const zone of supported) zones.add(CURRENT_ZONE_NAMES[zone] ?? zone);
  if (current && isValidTimeZone(current)) zones.add(current);
  return [...zones].sort((a, b) => a.localeCompare(b));
}

function zoneName(timeZone: string, locale: string, style: 'long' | 'short' | 'shortOffset', at: Date): string {
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: style }).formatToParts(at)
      .find((p) => p.type === 'timeZoneName')?.value ?? '';
  } catch {
    return '';
  }
}

/**
 * A readable name for the zone at `at`, e.g. "India Standard Time (GMT+5:30)" or
 * "Eastern Daylight Time (GMT-4)". Falls back to the IANA name.
 */
export function timeZoneLabel(timeZone: string, locale = 'en-IN', at: Date = new Date()): string {
  const long = zoneName(timeZone, locale, 'long', at);
  const offset = zoneName(timeZone, locale, 'shortOffset', at);
  if (!long) return timeZone;
  return offset && offset !== long ? `${long} (${offset})` : long;
}

/** A short abbreviation for beside a field, e.g. "IST" or "EDT"; the GMT offset when the locale has none. */
export function timeZoneShortLabel(timeZone: string, locale = 'en-IN', at: Date = new Date()): string {
  return zoneName(timeZone, locale, 'short', at) || timeZone;
}
