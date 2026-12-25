/**
 * Bookings made in Calendly and Zoho Bookings (v2.2-h): the switch and the fixed limits. Default off: the public
 * address and every /api/appointments/external-connections route answer 404, and the settings card shows nothing.
 * No server-only imports here: the browser reads this file.
 */

/** Server switch (web only): EXTERNAL_BOOKINGS_ENABLED is exactly 'true'. */
export function externalBookingsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.EXTERNAL_BOOKINGS_ENABLED === 'true';
}

export const EXTERNAL_BOOKING_PROVIDERS = ['calendly', 'zoho_bookings'] as const;
export type ExternalBookingProvider = (typeof EXTERNAL_BOOKING_PROVIDERS)[number];

/** The app's name in the public address -> the stored provider. */
export const URL_PROVIDER: ReadonlyMap<string, ExternalBookingProvider> = new Map([['calendly', 'calendly'], ['zoho', 'zoho_bookings']]);

export const MAX_BODY_BYTES = 262_144;
export const MAX_CONNECTIONS = 10;
export const LIMIT_PER_MINUTE = { limit: 300, windowMs: 60_000 } as const;
/** Per IP and web process, for addresses that are not known yet (guesses). */
export const LIMIT_PER_IP = { limit: 600, windowMs: 60_000 } as const;
/** The same for known addresses. High, because a booking app sends every workspace's bookings from a few addresses. */
export const LIMIT_PER_IP_KNOWN = { limit: 3000, windowMs: 60_000 } as const;
export const HOUR_MS = 3_600_000;
export const SIGNATURE_TOLERANCE_S = 300;

/** Why a booking was not saved, or was saved without its customer (translated under Appointments.externalBookings.problems). */
export const PROBLEMS = [
  'no_phone', 'invalid_phone', 'no_time', 'bad_time', 'no_id', 'unknown_event', 'contact_limit', 'plan_locked', 'target_missing',
] as const;
export type ExternalBookingProblem = (typeof PROBLEMS)[number];

/** Refusals of the settings routes (translated under Appointments.externalBookings.errors). */
export const CONNECTION_ERRORS = [
  'invalid_name', 'invalid_provider', 'service_not_found', 'location_not_found', 'invalid_country_code', 'invalid_phone_field',
  'connection_limit', 'calendly_token_invalid', 'calendly_not_allowed', 'calendly_exists', 'calendly_connected', 'calendly_url_refused', 'calendly_unavailable',
] as const;
export type ConnectionErrorCode = (typeof CONNECTION_ERRORS)[number];
