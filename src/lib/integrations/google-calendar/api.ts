// v2.2-g: Google Calendar HTTP calls. Every request goes to the fixed address in config.ts (never a URL from input), with a
// timeout. The builders are pure. Nothing here logs a token, an email, an event id or a time. The token and revoke calls are
// the ones Google Sheets uses (../google-sheets/api).

import { BUSY_MAX_BLOCKS, GOOGLE_CALENDAR_HOSTS } from './config';

/** Google answered with an HTTP error; `reason` is Google's short code, never its message. */
export class CalendarHttpError extends Error {
  constructor(readonly status: number, readonly reason: string | null = null) {
    super(`Google Calendar request failed (${status})`);
    this.name = 'CalendarHttpError';
  }
}

export interface CalendarRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Starts with '/', under GOOGLE_CALENDAR_HOSTS.calendar. */
  path: string;
  body?: unknown;
}

/** [start, end) in milliseconds. */
export type Block = [number, number];

/** Sends one request. Throws CalendarHttpError on an HTTP error, a TypeError or TimeoutError on a network fault. */
export async function calendarCall<T = Record<string, unknown>>(accessToken: string, request: CalendarRequest, timeoutMs: number,
  fetcher: typeof fetch = fetch): Promise<T> {
  const url = `${GOOGLE_CALENDAR_HOSTS.calendar}${request.path}`;
  // The parsed address is checked, so a path with '..' or '//' cannot leave the calendar API.
  if (!request.path.startsWith('/') || !new URL(url).href.startsWith(`${GOOGLE_CALENDAR_HOSTS.calendar}/`)) throw new Error('Google Calendar address refused');
  const response = await fetcher(url, {
    method: request.method,
    headers: { Authorization: `Bearer ${accessToken}`, ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  if (!response.ok) {
    const json = await response.json().catch(() => null) as { error?: { status?: unknown; errors?: { reason?: unknown }[] } } | null;
    const reason = json?.error?.errors?.[0]?.reason ?? json?.error?.status;
    throw new CalendarHttpError(response.status, typeof reason === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(reason) ? reason : null);
  }
  return (await response.json().catch(() => ({}))) as T;
}

/** The event's id, fixed by the appointment: Google allows a-v and 0-9, so a UUID without dashes fits. */
export function eventId(appointmentId: string, generation: number): string {
  return `${appointmentId.replace(/-/g, '').toLowerCase()}g${generation}`;
}

export const eventsPath = (id?: string) => `/calendars/primary/events${id ? `/${encodeURIComponent(id)}` : ''}`;

export interface EventAppointment { id: string; service_name: string; start_at: Date; end_at: Date; timezone: string }

/** The event: the service, the time and a link back. Never the customer's name, phone or email, and no guests. */
export function buildEventBody(appt: EventAppointment, appUrl: string, label: string) {
  return {
    summary: appt.service_name,
    description: `${label}\n${appUrl.replace(/\/+$/, '')}/appointments?id=${appt.id}`,
    start: { dateTime: appt.start_at.toISOString(), timeZone: appt.timezone },
    end: { dateTime: appt.end_at.toISOString(), timeZone: appt.timezone },
    extendedProperties: { private: { bodhinox_appointment_id: appt.id } },
  };
}

export function buildFreeBusyBody(from: Date, to: Date) {
  return { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] };
}

/**
 * The busy blocks of a free/busy answer, sorted. `failed` when Google could not read the calendar. `coveredTo` is set when
 * there were more blocks than are kept: from that instant on the answer says nothing.
 */
export function parseBusy(json: unknown): { blocks: Block[]; failed: boolean; coveredTo: number | null } {
  const primary = (json as { calendars?: Record<string, { busy?: unknown; errors?: unknown }> } | null)?.calendars?.primary;
  if (!primary || !Array.isArray(primary.busy) || (Array.isArray(primary.errors) && primary.errors.length > 0))
    return { blocks: [], failed: true, coveredTo: null };
  const all = primary.busy.flatMap((b: { start?: unknown; end?: unknown } | null): Block[] => {
    const start = typeof b?.start === 'string' ? Date.parse(b.start) : NaN;
    const end = typeof b?.end === 'string' ? Date.parse(b.end) : NaN;
    return end > start ? [[start, end]] : [];
  }).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { blocks: all.slice(0, BUSY_MAX_BLOCKS), failed: false, coveredTo: all[BUSY_MAX_BLOCKS]?.[0] ?? null };
}
