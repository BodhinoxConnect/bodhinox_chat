/**
 * Backlog 330 a: "Bookings per day at most" on a service, per location and day of that location. Only while
 * BOOKING_DAILY_LIMIT_ENABLED is exactly "true" (web and worker); off, no limit is read or applied.
 *
 * It binds customers (booking page, flows, late codes), not the team, and never someone who has paid. Booking calls it after
 * lockWithConfig: that lock is per service and location, whichever practitioner is booked, so the count sees every booking
 * the previous holder committed and two people never both get the last place.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { AppointmentError, EXTERNAL_BOOKING_SOURCES, type LocationRow, type ServiceRow } from './types';

export function dailyLimitEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BOOKING_DAILY_LIMIT_ENABLED === 'true';
}

/** The service's limit, or null when it has none or the switch is off. */
export const dailyLimitOf = (service: Pick<ServiceRow, 'daily_limit'>): number | null =>
  (dailyLimitEnabled() ? service.daily_limit : null);

/** A day customers can no longer book. */
export interface FullDay { date: string; booked: number; limit: number }

interface Scope { service: Pick<ServiceRow, 'id' | 'daily_limit'>; location: Pick<LocationRow, 'id' | 'timezone'> }

const DAY = 86_400_000;
const NO_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Bookings per local day: everything that took a place that day (confirmed, done or missed, and holds still running).
 * Copies from other booking apps do not take our places. Days come from the location's zone, so one of 23 or 25 hours is one day.
 */
async function bookedPerDay(
  tx: TenantTransaction, accountId: string, { service, location }: Scope, window: { fromDay: string; days: number }, now: Date, excludeId?: string,
): Promise<Map<string, number>> {
  // Two days either side cover every zone offset; the day itself is compared in the location's zone.
  const start = Date.parse(`${window.fromDay}T00:00:00Z`);
  const rows = await tx.$queryRaw<{ day: string; n: number }[]>`
    SELECT (start_at AT TIME ZONE ${location.timezone})::date::text AS day, count(*)::int AS n FROM appointments
    WHERE account_id=${accountId}::uuid AND service_id=${service.id}::uuid AND location_id=${location.id}::uuid
      AND id <> ${excludeId ?? NO_ID}::uuid AND NOT (source = ANY(${[...EXTERNAL_BOOKING_SOURCES]}::text[]))
      AND (status IN ('confirmed','completed','no_show') OR (status='held' AND hold_expires_at > ${now}))
      AND start_at >= ${new Date(start - 2 * DAY)} AND start_at < ${new Date(start + (window.days + 2) * DAY)}
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.day, r.n]));
}

/** The full days in a window. When a booking is being moved it is not counted, and its own day always stays open. */
export async function fullDays(
  tx: TenantTransaction, accountId: string, scope: Scope, window: { fromDay: string; days: number }, now: Date, excludeId?: string,
): Promise<FullDay[]> {
  const limit = dailyLimitOf(scope.service);
  if (limit === null) return [];
  const booked = await bookedPerDay(tx, accountId, scope, window, now, excludeId);
  const [own] = excludeId ? await tx.$queryRaw<{ day: string }[]>`
    SELECT (start_at AT TIME ZONE ${scope.location.timezone})::date::text AS day FROM appointments
    WHERE account_id=${accountId}::uuid AND id=${excludeId}::uuid` : [];
  return [...booked].filter(([date, n]) => n >= limit && date !== own?.day).map(([date, n]) => ({ date, booked: n, limit }));
}

/** Refuse a customer's booking on a full day (slot_unavailable: they get a fresh list). Call it after the locks. */
export async function assertDayHasRoom(
  tx: TenantTransaction, accountId: string, scope: Scope, localDate: string, now: Date, excludeId?: string,
): Promise<void> {
  const limit = dailyLimitOf(scope.service);
  if (limit === null) return;
  const booked = await bookedPerDay(tx, accountId, scope, { fromDay: localDate, days: 1 }, now, excludeId);
  if ((booked.get(localDate) ?? 0) >= limit) throw new AppointmentError('slot_unavailable');
}
