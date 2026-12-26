// Backlog 330 c: Google Meet links for bookings, behind GOOGLE_MEET_LINKS_ENABLED (config.ts).
//
// The link belongs to the practitioner's calendar event: sync.ts first writes the event as before, then takes one more step
// that reads the event, uses a Meet link that is there, and only otherwise asks Google for one. This file has the parts of
// that step without a transaction, what the booking sheet shows, and the two staff buttons.
//
// Which link is ours: `appointments.meet_url`. A meeting_url that differs from it came from a person or from Zoom and is
// replaced only when staff ask for it ("Make a Meet link"). Nothing here logs a link or an id.
import { randomUUID } from 'node:crypto';
import { appointmentKeys } from '@/lib/appointments/keys';
import { EXTERNAL_BOOKING_SOURCES } from '@/lib/appointments/types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { backfillMeetingSyncTx, MEETING_BACKFILL_BATCH } from '@/lib/meetings/jobs';
import { MeetingError, type MeetingActor } from '@/lib/meetings/types';
import { auditTx } from '@/lib/payments/ledger';
import { eventsPath, type CalendarRequest } from './api';
import { meetLinksEnabled, usesMeet } from './config';
import { calendarWorker } from './connection';

export const MEET_STATES = ['pending', 'ready', 'failed'] as const;
export type MeetState = (typeof MEET_STATES)[number];

/** A pending link nobody worked on for this long is stuck (its job is gone; retries are at most 20 minutes apart). */
const STUCK = '1 hour';

// ---------------------------------------------------------------------------
// The request and Google's answer

/** The same for every repeat of one try, so Google sees one request; the event id already carries the booking and generation. */
export const meetRequestId = (eventId: string, attempt: number) => `${eventId}m${attempt}`;

/** Adds a Meet link to an event that is there. Only this: no guest, no name, nothing about the customer. */
export function meetRequest(eventId: string, attempt: number): CalendarRequest {
  return {
    method: 'PATCH',
    path: `${eventsPath(eventId)}?conferenceDataVersion=1&sendUpdates=none`,
    body: { conferenceData: { createRequest: { requestId: meetRequestId(eventId, attempt), conferenceSolutionKey: { type: 'hangoutsMeet' } } } },
  };
}

/** The address when it is a Google Meet room, without anything after the path; else null. */
export function meetLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 1300) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === 'https:' && url.host === 'meet.google.com' && !url.username && !url.password && /^\/[A-Za-z0-9_/-]{3,}$/.test(url.pathname)
    ? `https://meet.google.com${url.pathname}` : null;
}

export type MeetAnswer =
  | { kind: 'link'; link: string }
  /** `requestId` is the request Google is still working on, or could not do. */
  | { kind: 'pending' | 'refused'; requestId: string | null }
  /** The person put another kind of meeting on the event: it is theirs, never replaced. */
  | { kind: 'other' }
  | { kind: 'none' };

/** What an event says about its Meet link. */
export function readMeet(event: unknown): MeetAnswer {
  const e = event as { hangoutLink?: unknown; conferenceData?: { entryPoints?: unknown; createRequest?: { requestId?: unknown; status?: { statusCode?: unknown } } } } | null;
  const data = e?.conferenceData;
  const points = Array.isArray(data?.entryPoints) ? data.entryPoints as ({ entryPointType?: unknown; uri?: unknown } | null)[] : [];
  const link = points.map((p) => (p?.entryPointType === 'video' ? meetLink(p.uri) : null)).find(Boolean) ?? meetLink(e?.hangoutLink);
  if (link) return { kind: 'link', link };
  if (points.length) return { kind: 'other' };
  const request = data?.createRequest;
  if (!request) return { kind: 'none' };
  // `success` without a link yet is read again, like `pending`.
  return { kind: request.status?.statusCode === 'failure' ? 'refused' : 'pending', requestId: typeof request.requestId === 'string' ? request.requestId : null };
}

// ---------------------------------------------------------------------------
// The booking sheet

export interface AppointmentMeetView {
  /** `none`: no link was asked for yet, for example a booking made before Meet was chosen. */
  state: MeetState | 'none';
  error_code: string | null;
  /** The service has a link of its own that can take the place of a missing link, a Meet link or a failed try. */
  own_link: boolean;
}

/** Null, without a query, while the switch is off; also for a booking Meet has nothing to do with (Zoom, another service). */
export async function getAppointmentMeet(tx: TenantTransaction, accountId: string, appointmentId: string): Promise<AppointmentMeetView | null> {
  if (!meetLinksEnabled()) return null;
  const [row] = await tx.$queryRaw<AppointmentMeetView[]>`SELECT
      CASE WHEN e.meet_state='pending' AND e.updated_at < now() - ${STUCK}::interval THEN 'failed' ELSE coalesce(e.meet_state, 'none') END AS state,
      e.meet_error_code AS error_code,
      coalesce(s.meeting_url IS NOT NULL AND s.meeting_url IS DISTINCT FROM a.meeting_url
        AND (e.meet_state IS NOT NULL OR a.meeting_url IS NOT DISTINCT FROM a.meet_url), false) AS own_link
    FROM appointments a
    JOIN appointment_services s ON s.account_id=a.account_id AND s.id=a.service_id AND s.mode='online' AND s.meeting_link_kind='google_meet'
    LEFT JOIN appointment_calendar_events e ON e.account_id=a.account_id AND e.appointment_id=a.id
    WHERE a.account_id=${accountId}::uuid AND a.id=${appointmentId}::uuid AND a.status='confirmed' AND NOT (a.source = ANY(${[...EXTERNAL_BOOKING_SOURCES]}::text[]))
      AND NOT EXISTS(SELECT 1 FROM appointment_meetings m WHERE m.account_id=a.account_id AND m.appointment_id=a.id AND m.sync_state <> 'deleted')`;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Staff buttons (the route checked appointments.manage; the writes run as the worker, like Zoom's)

/**
 * "Try again" / "Make a Meet link" (`recreate`) and "Use my own link" (`use_link`). False when this booking has nothing to do
 * with Meet (switch off, another service, a Zoom meeting): the Zoom action of the same name then runs as before.
 */
export async function meetStaffAction(ctx: MeetingActor, appointmentId: string, action: 'recreate' | 'use_link'): Promise<boolean> {
  if (!meetLinksEnabled()) return false;
  return calendarWorker(ctx.accountId, async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM appointments
      WHERE account_id=${ctx.accountId}::uuid AND id=${appointmentId}::uuid FOR UPDATE`;
    if (!locked) throw new MeetingError('not_found');
    const view = await getAppointmentMeet(tx, ctx.accountId, appointmentId);
    if (!view) return false;
    const [a] = await tx.$queryRaw<{ version: number; ahead: boolean; connected: boolean; claimed: boolean }[]>`SELECT a.version,
        a.start_at > now() AS ahead, coalesce(e.claimed_until > now(), false) AS claimed,
        EXISTS(SELECT 1 FROM appointment_staff p JOIN calendar_connections c ON c.account_id=p.account_id AND c.user_id=p.user_id AND c.status='active'
          WHERE p.account_id=a.account_id AND p.id=a.staff_id) AS connected
      FROM appointments a LEFT JOIN appointment_calendar_events e ON e.account_id=a.account_id AND e.appointment_id=a.id
      WHERE a.account_id=${ctx.accountId}::uuid AND a.id=${appointmentId}::uuid`;
    // A run is talking to Google right now, or a link is on its way or there.
    if (!a?.ahead || a.claimed || view.state === 'pending' || view.state === 'ready') throw new MeetingError('conflict');
    if (action === 'use_link') {
      if (!view.own_link) throw new MeetingError('conflict');
      // Without its claim, a run that lost its time cannot put a Meet link over this one any more.
      await tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state=NULL, meet_error_code=NULL, claim_id=NULL, claimed_until=NULL
        WHERE account_id=${ctx.accountId}::uuid AND appointment_id=${appointmentId}::uuid`;
      await tx.$executeRaw`UPDATE appointments a SET meeting_url=s.meeting_url, meet_url=NULL, updated_at=now() FROM appointment_services s
        WHERE a.account_id=${ctx.accountId}::uuid AND a.id=${appointmentId}::uuid AND s.account_id=a.account_id AND s.id=a.service_id`;
    } else {
      if (!a.connected) throw new MeetingError('calendar_not_connected');
      // `pending` set here is also what allows replacing a link that is not ours: staff asked for it.
      await tx.$executeRaw`INSERT INTO appointment_calendar_events AS e(account_id, appointment_id, meet_state, meet_attempt)
        VALUES(${ctx.accountId}::uuid, ${appointmentId}::uuid, 'pending', 1)
        ON CONFLICT (account_id, appointment_id) DO UPDATE SET meet_state='pending', meet_attempt=e.meet_attempt + 1, meet_error_code=NULL`;
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
        VALUES('appointments.calendar_sync',${ctx.accountId}::uuid,${JSON.stringify({ appointmentId, version: a.version })}::jsonb,
          ${appointmentKeys.calendarSyncMeet(appointmentId, randomUUID())})`;
    }
    await auditTx(tx, ctx.accountId, ctx.userId, action === 'recreate' ? 'appointments.meet_recreate' : 'appointments.meet_use_link', appointmentId,
      { previousState: view.state });
    return true;
  });
}

// ---------------------------------------------------------------------------
// The service changed its kind of link: coming bookings that still have none

/** Longer than a booking transaction that read the service before the change. */
const CHANGE_DELAY = '10 seconds';

/** Queued in the transaction that changed the service; the app role cannot write a booking's link itself. */
export async function enqueueServiceLinks(tx: TenantTransaction, accountId: string, serviceId: string): Promise<void> {
  const change = randomUUID();
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES('appointments.service_links',${accountId}::uuid,${JSON.stringify({ serviceId, change })}::jsonb,${appointmentKeys.serviceLinks(serviceId, change)},
      now() + ${CHANGE_DELAY}::interval)`;
}

/**
 * Coming bookings of the service without any link get one the way the service works now: with Google Meet through
 * their calendar job (which also covers a practitioner without a calendar), else the service's own link, and Zoom as for a new
 * booking. A held one gets the own link too, because confirming it adds none; its jobs come with the confirmation. A booking
 * with a link or a Zoom meeting is never touched. A repeat finds only what is still missing. Switched off meanwhile: nothing.
 */
export async function handleServiceLinksJob(accountId: string, payload: { serviceId: string; change: string }): Promise<void> {
  if (!meetLinksEnabled()) return;
  for (let after: string | null = null; ;) {
    const last: string | null = await calendarWorker(accountId, async (tx) => {
      const [service] = await tx.$queryRaw<{ mode: string; meeting_link_kind: string }[]>`SELECT mode, meeting_link_kind FROM appointment_services
        WHERE account_id=${accountId}::uuid AND id=${payload.serviceId}::uuid`;
      if (service?.mode !== 'online') return null;
      const rows = await tx.$queryRaw<{ id: string; version: number }[]>`SELECT a.id::text AS id, a.version FROM appointments a
        WHERE a.account_id=${accountId}::uuid AND a.service_id=${payload.serviceId}::uuid AND a.status IN ('confirmed','held') AND a.start_at > now()
          AND a.meeting_url IS NULL AND NOT (a.source = ANY(${[...EXTERNAL_BOOKING_SOURCES]}::text[])) AND (${after}::uuid IS NULL OR a.id > ${after}::uuid)
          AND NOT EXISTS(SELECT 1 FROM appointment_meetings m WHERE m.account_id=a.account_id AND m.appointment_id=a.id AND m.sync_state <> 'deleted')
        ORDER BY a.id LIMIT ${MEETING_BACKFILL_BATCH} FOR UPDATE OF a`;
      if (!rows.length) return null;
      const ids = rows.map((r) => r.id);
      if (usesMeet(service)) {
        const jobs = rows.map((r) => ({ payload: { appointmentId: r.id, version: r.version }, key: appointmentKeys.calendarSyncMeet(r.id, payload.change) }));
        await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
          SELECT 'appointments.calendar_sync', ${accountId}::uuid, j->'payload', j->>'key' FROM jsonb_array_elements(${JSON.stringify(jobs)}::jsonb) j
          ON CONFLICT(dedupe_key) DO NOTHING`;
      } else {
        // Nothing is asked of Google any more: a wish left here would replace the own link if the service came back to Meet.
        await tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state=NULL, meet_error_code=NULL
          WHERE account_id=${accountId}::uuid AND appointment_id = ANY(${ids}::uuid[]) AND meet_state IS NOT NULL`;
        await tx.$executeRaw`UPDATE appointments a SET meeting_url=s.meeting_url, updated_at=now() FROM appointment_services s
          WHERE a.account_id=${accountId}::uuid AND a.id = ANY(${ids}::uuid[]) AND s.account_id=a.account_id AND s.id=a.service_id
            AND a.meeting_url IS NULL AND s.meeting_url IS NOT NULL`;
        await backfillMeetingSyncTx(tx, accountId, ids);
      }
      return rows.length < MEETING_BACKFILL_BATCH ? null : ids[ids.length - 1];
    });
    if (last === null) return;
    after = last;
  }
}
