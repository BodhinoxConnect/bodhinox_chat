// v2.2-g: Google Calendar for Bookings, configuration gate.
//
// Nothing reads or calls Google, and no booking query runs, until GOOGLE_CALENDAR_ENABLED is exactly `true` AND the OAuth
// client id and secret are set (web and worker; the worker first). Each member then connects their own calendar.

type Env = Record<string, string | undefined>;

export interface GoogleCalendarConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export type GoogleCalendarDisabledReason = 'flag_off' | 'not_configured';
export type GoogleCalendarStatus = { enabled: true } | { enabled: false; reason: GoogleCalendarDisabledReason };

/** The only Google addresses the integration may call. */
export const GOOGLE_CALENDAR_HOSTS = {
  authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
  oauth: 'https://oauth2.googleapis.com',
  calendar: 'https://www.googleapis.com/calendar/v3',
} as const;

/** Events on the person's own calendars, free/busy times (never titles), and the account's email for the card. */
export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'openid',
  'email',
] as const;
/** Both are needed: one writes our appointments, the other reads busy times. */
export const REQUIRED_CALENDAR_SCOPES = GOOGLE_CALENDAR_SCOPES.slice(0, 2);

/** A slot list re-reads Google when the saved busy times are older than this. */
export const BUSY_FRESH_MS = 300_000;
/** A booking or a reschedule re-reads Google unless it was read this recently. */
export const BUSY_BOOKING_FRESH_MS = 20_000;
/** Saved busy times older than this are ignored: slots then come from our own data. */
export const BUSY_MAX_AGE_MS = 1_800_000;
/** After a failed read a slot list does not try (and wait for) Google again for this long. A booking with one calendar always tries. */
export const BUSY_ERROR_PAUSE_MS = 60_000;
/** The longest range asked for in one free/busy call (Google does not document its limit). */
export const BUSY_WINDOW_MAX_DAYS = 60;
export const BUSY_MAX_BLOCKS = 2000;
export const READ_TIMEOUT_MS = 4_000;
export const WRITE_TIMEOUT_MS = 10_000;
/** Calendars one slot list or booking re-reads at most; the rest use what is saved. */
export const MAX_REFRESH_PER_CALL = 10;

const trimmed = (value: string | undefined): string | null => {
  const v = value?.trim();
  return v ? v : null;
};

export function googleCalendarEnabled(env: Env = process.env): boolean {
  return env.GOOGLE_CALENDAR_ENABLED === 'true';
}

/** The full config, or null unless the switch is on and every value is set. */
export function googleCalendarConfig(env: Env = process.env): GoogleCalendarConfig | null {
  if (!googleCalendarEnabled(env)) return null;
  const clientId = trimmed(env.GOOGLE_CALENDAR_CLIENT_ID);
  const clientSecret = trimmed(env.GOOGLE_CALENDAR_CLIENT_SECRET);
  const appUrl = trimmed(env.APP_URL);
  const redirectUri = trimmed(env.GOOGLE_CALENDAR_REDIRECT_URI)
    ?? (appUrl ? `${appUrl.replace(/\/+$/, '')}/api/integrations/google-calendar/callback` : null);
  if (!clientId || !clientSecret || !redirectUri || !/^https?:\/\//.test(redirectUri)) return null;
  return { clientId, clientSecret, redirectUri };
}

/**
 * Backlog 330 c: Google Meet links for bookings. GOOGLE_MEET_LINKS_ENABLED exactly `true` (web and worker; the worker first), and
 * only with the calendar itself on: the link belongs to the calendar event.
 */
export function meetLinksEnabled(env: Env = process.env): boolean {
  return env.GOOGLE_MEET_LINKS_ENABLED === 'true' && googleCalendarConfig(env) !== null;
}

/** Whether this service's bookings get a Google Meet link now. Off, every service is as before, whatever was saved. */
export const usesMeet = (service: { mode: string; meeting_link_kind: string }): boolean =>
  service.mode === 'online' && service.meeting_link_kind === 'google_meet' && meetLinksEnabled();

/**
 * Whether the member's card can have anything to show, without a query: 'remove_only' when the switch is off but the OAuth
 * client is still set, so a connection made earlier can be removed; 'off' (nothing is even asked) when it was never set up.
 */
export type GoogleCalendarCardMode = 'on' | 'remove_only' | 'off';
export function googleCalendarCardMode(env: Env = process.env): GoogleCalendarCardMode {
  if (googleCalendarConfig(env)) return 'on';
  return trimmed(env.GOOGLE_CALENDAR_CLIENT_ID) ? 'remove_only' : 'off';
}

/** What the browser may know: never the client secret. */
export function googleCalendarStatus(env: Env = process.env): GoogleCalendarStatus {
  if (!googleCalendarEnabled(env)) return { enabled: false, reason: 'flag_off' };
  return googleCalendarConfig(env) ? { enabled: true } : { enabled: false, reason: 'not_configured' };
}
