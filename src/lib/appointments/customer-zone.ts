/**
 * Backlog 330 b: the customer's own time zone on online bookings. Only while BOOKING_VISITOR_TIMEZONE_ENABLED is exactly
 * "true" (web and worker); off, the page, the stored booking and every message are as before. A visit to a place always
 * stays in that place's time, and so do the team's alerts and the values for flows.
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { isValidTimeZone } from './time';

export function visitorTimezoneEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.BOOKING_VISITOR_TIMEZONE_ENABLED === 'true';
}

/** The zone a message to the customer writes a booking's time in: the one they booked in, else the location's. */
export async function customerZone(tx: TenantTransaction, accountId: string, row: { id: string; timezone: string }): Promise<string> {
  if (!visitorTimezoneEnabled()) return row.timezone;
  const [hit] = await tx.$queryRaw<{ zone: string | null }[]>`SELECT a.customer_timezone AS zone FROM appointments a
    JOIN appointment_services s ON s.account_id=a.account_id AND s.id=a.service_id AND s.mode='online'
    WHERE a.account_id=${accountId}::uuid AND a.id=${row.id}::uuid`;
  return isValidTimeZone(hit?.zone) ? hit.zone : row.timezone;
}
