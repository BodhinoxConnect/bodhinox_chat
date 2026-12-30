// v2.2-g: one Google event per appointment, in the practitioner's own calendar.
//
// A worker job (appointments.calendar_sync) for each version of an appointment. The event's id is fixed in advance from the
// appointment's id and a generation number, and saved on the link row BEFORE Google is called, so a retry after an unclear
// answer finds or repeats the same event and can never make a second one. The generation goes up only when the event must be
// made anew: another calendar, or the person deleted it in Google.
//
// Each pass: decide and claim the link row in one short transaction, call Google OUTSIDE any transaction, write the result only
// WHERE claim_id is ours, then look once more, so a cancel that came while a create was in flight deletes the new event.
//
// Backlog 330 c: when the service uses Google Meet, one more pass after the event asks for its link (meet.ts). The event never
// depends on the link: a link that cannot be made leaves the event as it is and gives the team a task.
//
// These jobs are separate from every customer message: whatever Google answers, no notice or reminder is held back or repeated.
import { randomUUID } from 'node:crypto';
import { appOrigin } from '@/lib/auth/csrf';
import { appointmentKeys } from '@/lib/appointments/keys';
import { openSystemTask } from '@/lib/appointments/tasks';
import { isExternalBookingSource, type AppointmentSource, type AppointmentStatus } from '@/lib/appointments/types';
import type { TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { leaseFetch } from '@/lib/jobs/lease';
import { buildEventBody, calendarCall, CalendarHttpError, eventId, eventsPath, type Block, type CalendarRequest } from './api';
import { releaseOwnBusy } from './busy';
import { googleCalendarConfig, meetLinksEnabled, usesMeet, WRITE_TIMEOUT_MS } from './config';
import { calendarAccessToken, calendarWorker, forgetCalendarAccessToken } from './connection';
import { meetRequest, meetRequestId, readMeet, type MeetAnswer, type MeetState } from './meet';

export const CALENDAR_SYNC_JOB = 'appointments.calendar_sync';
/**
 * `unchecked`: Google could not be read when this version was booked, so the practitioner is told. `sweep`: the calendar was
 * just connected, so the event of a cancelled appointment may still be in it from before, with no record of it here. `late`:
 * how many times the job was queued again after Google failed every attempt. `reassigned`: another practitioner (or another
 * member behind them) has the booking now, so a Google Meet link made for the former one is no longer right.
 */
export interface CalendarSyncPayload { appointmentId: string; version: number; unchecked?: boolean; sweep?: boolean; late?: number;
  reassigned?: boolean }
/**
 * Hours to wait before trying again when Google failed every attempt of a job. A cancelled appointment gets no further change,
 * so nothing else would ever remove its event.
 */
const LATE_HOURS = [1, 6, 24];
/** The first deletes of an event whose create got no answer do not trust a 404: Google may still be making it. */
const UNCLEAR_CREATE_TRIES = 3;

/** A condition worth another try (another run holds the row, Google is busy or unclear): the job backs off and runs again. */
export class CalendarSyncRetry extends Error {
  constructor(readonly reason: string) {
    super(`calendar_sync_retry:${reason}`);
    this.name = 'CalendarSyncRetry';
  }
}

/**
 * Queues the job in the caller's booking transaction when the practitioner has a calendar connected, or the appointment
 * already has an event that must follow the change, or its Google Meet link must be made or taken back. One SELECT and one INSERT; no query at all while the switch is off.
 */
export async function enqueueCalendarSync(tx: TenantTransaction, accountId: string, row: { id: string; staff_id: string | null; status: AppointmentStatus },
  version: number, unchecked = false, reassigned = false): Promise<boolean> {
  // An unconfirmed hold has no event yet; it only has to remember that Google could not be read.
  if (!googleCalendarConfig() || (row.status === 'held' && !unchecked)) return false;
  const [r] = await tx.$queryRaw<{ linked: boolean; wanted: boolean }[]>`SELECT EXISTS(SELECT 1 FROM appointments a
      WHERE a.account_id=${accountId}::uuid AND a.id=${row.id}::uuid AND a.meet_url IS NOT NULL) AS linked, EXISTS(SELECT 1 FROM appointment_staff s
      JOIN calendar_connections c ON c.account_id=s.account_id AND c.user_id=s.user_id
      WHERE s.account_id=${accountId}::uuid AND s.id=${row.staff_id}::uuid)
    OR EXISTS(SELECT 1 FROM appointment_calendar_events e
      WHERE e.account_id=${accountId}::uuid AND e.appointment_id=${row.id}::uuid AND e.sync_state <> 'deleted')
    OR EXISTS(SELECT 1 FROM appointments a JOIN appointment_services v ON v.account_id=a.account_id AND v.id=a.service_id
      WHERE a.account_id=${accountId}::uuid AND a.id=${row.id}::uuid AND ${meetLinksEnabled()}::boolean AND a.status='confirmed'
        AND v.mode='online' AND v.meeting_link_kind='google_meet') AS wanted`;
  if (!r?.wanted && !r?.linked) return false;
  const payload: CalendarSyncPayload = { appointmentId: row.id, version, ...(unchecked ? { unchecked: true } : {}), ...(reassigned && r.linked ? { reassigned: true } : {}) };
  const inserted = await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    VALUES(${CALENDAR_SYNC_JOB},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${appointmentKeys.calendarSync(row.id, version)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
  return inserted > 0;
}

export interface AppointmentCalendarView { state: 'pending' | 'active' | 'deleted' | 'error'; error_code: string | null }

/** What the appointment sheet shows. Null, without a query, while the switch is off. */
export async function getAppointmentCalendar(tx: TenantTransaction, accountId: string, appointmentId: string): Promise<AppointmentCalendarView | null> {
  if (!googleCalendarConfig()) return null;
  const [row] = await tx.$queryRaw<AppointmentCalendarView[]>`SELECT sync_state AS state, last_error_code AS error_code
    FROM appointment_calendar_events WHERE account_id=${accountId}::uuid AND appointment_id=${appointmentId}::uuid AND event_id IS NOT NULL`;
  return row ?? null;
}

// ---------------------------------------------------------------------------
// Decide and claim

interface Snapshot {
  id: string; status: AppointmentStatus; version: number; start_at: Date; end_at: Date; timezone: string; staff_id: string | null;
  service_name: string; source: AppointmentSource; contact_id: string | null;
  /** The practitioner's calendar now. */
  connection_id: string | null; connection_status: 'active' | 'error' | null;
  /** The link row (nulls when there is none), and whether its calendar can still be written. */
  link_connection_id: string | null; link_usable: boolean; event_id: string | null; generation: number | null;
  sync_state: 'pending' | 'active' | 'deleted' | 'error' | null; synced_start_at: Date | null; synced_end_at: Date | null;
  busy_unchecked_at: Date | null; warned_version: number | null;
  /** Google Meet (backlog 330 c). `meet`: the service uses it, and no Zoom meeting holds the booking. */
  meet: boolean; meeting_url: string | null; meet_url: string | null;
  meet_state: MeetState | null; meet_attempt: number | null; meet_error_code: string | null;
}

async function loadSnapshot(tx: TenantTransaction, accountId: string, appointmentId: string): Promise<Snapshot | null> {
  const [row] = await tx.$queryRaw<(Omit<Snapshot, 'meet'> & { mode: string; meeting_link_kind: string; zoom: boolean })[]>`SELECT a.id::text AS id, a.status, a.version, a.start_at, a.end_at, a.timezone,
      a.staff_id::text AS staff_id, a.service_name, a.source, a.contact_id::text AS contact_id,
      c.id::text AS connection_id, c.status AS connection_status,
      e.connection_id::text AS link_connection_id, coalesce(lc.status='active', false) AS link_usable, e.event_id, e.generation,
      e.sync_state, e.synced_start_at, e.synced_end_at, e.busy_unchecked_at, e.warned_version,
      a.meeting_url, a.meet_url, e.meet_state, e.meet_attempt, e.meet_error_code, v.mode, v.meeting_link_kind,
      EXISTS(SELECT 1 FROM appointment_meetings m WHERE m.account_id=a.account_id AND m.appointment_id=a.id AND m.sync_state <> 'deleted') AS zoom
    FROM appointments a
    JOIN appointment_services v ON v.account_id=a.account_id AND v.id=a.service_id
    LEFT JOIN appointment_staff s ON s.account_id=a.account_id AND s.id=a.staff_id
    LEFT JOIN calendar_connections c ON c.account_id=s.account_id AND c.user_id=s.user_id
    LEFT JOIN appointment_calendar_events e ON e.account_id=a.account_id AND e.appointment_id=a.id
    LEFT JOIN calendar_connections lc ON lc.account_id=e.account_id AND lc.id=e.connection_id
    WHERE a.account_id=${accountId}::uuid AND a.id=${appointmentId}::uuid`;
  return row ? { ...row, meet: usesMeet(row) && !row.zoom } : null;
}

type Plan =
  | { kind: 'none' }
  /** The event cannot be reached any more: nothing is called. */
  | { kind: 'drop'; state: 'deleted' | 'error' }
  | { kind: 'delete'; connectionId: string; eventId: string }
  /** A cancelled appointment whose event may be left from an earlier connection: its possible ids are deleted. */
  | { kind: 'sweep'; connectionId: string; generation: number }
  | { kind: 'patch'; connectionId: string; generation: number }
  /**
   * `verify`: an earlier try may have made this very event, so look before creating. `adopt`: the event row of a
   * Google Meet booking went with a connection, so its event may still be there, under any generation.
   */
  | { kind: 'create'; connectionId: string; generation: number; verify: boolean; adopt: boolean }
  /** The event is right and still needs its Google Meet link. */
  | { kind: 'meet'; connectionId: string; eventId: string; generation: number; attempt: number };

/**
 * Whether the booking is to have a Google Meet link of ours. A link that is not ours (typed for the service, or from before
 * Meet was chosen) stays, unless staff asked for a Meet link: only that leaves `pending` beside another link.
 */
const meetWanted = (s: Snapshot): boolean => s.meet && s.status === 'confirmed' && !isExternalBookingSource(s.source) && s.end_at.getTime() > Date.now()
  && (s.meeting_url === null || s.meeting_url === s.meet_url || s.meet_state === 'pending');
/** The customer has no link, or staff asked for a new one. */
const meetMissing = (s: Snapshot): boolean => meetWanted(s) && (s.meeting_url === null || s.meet_state === 'pending');

/** Of these, the answers that say this calendar has no room for the booking. Any other refusal may be about one call only. */
const NO_ROOM = new Set(['meet_permission', 'meet_refused', 'other_meeting']);
/** Google said no, and will again: only "Try again" on the booking, or connecting the calendar again, starts a new try. */
const MEET_REFUSED = /^(meet_permission|meet_refused|other_meeting|http_4(?!29)\d\d)$/;

function meetPlan(s: Snapshot): Plan {
  if (!meetWanted(s) || (s.meet_state === 'ready' && s.meet_url !== null)
    || (s.meet_state === 'failed' && MEET_REFUSED.test(s.meet_error_code ?? ''))) return { kind: 'none' };
  return { kind: 'meet', connectionId: s.connection_id as string, eventId: s.event_id as string, generation: s.generation ?? 0, attempt: s.meet_attempt ?? 0 };
}

export function decide(s: Snapshot, sweep = false): Plan {
  // Attendance was recorded: the event stays as it was.
  if (s.status === 'completed' || s.status === 'no_show') return { kind: 'none' };
  const mine = s.staff_id !== null && !isExternalBookingSource(s.source) && s.connection_id !== null;
  const wanted = mine && s.status === 'confirmed';
  const keep = wanted && s.connection_status === 'active';
  const live = s.event_id !== null && s.sync_state !== null && s.sync_state !== 'deleted';
  if (live && (!keep || s.link_connection_id !== s.connection_id)) {
    if (s.link_usable) return { kind: 'delete', connectionId: s.link_connection_id as string, eventId: s.event_id as string };
    // Google withdrew this calendar's access: still wanted there, so it shows as a problem until the member reconnects.
    return { kind: 'drop', state: wanted && s.link_connection_id === s.connection_id ? 'error' : 'deleted' };
  }
  if (sweep && mine && s.status === 'cancelled' && s.connection_status === 'active')
    return { kind: 'sweep', connectionId: s.connection_id as string, generation: s.generation ?? 0 };
  if (!keep) return { kind: 'none' };
  const connectionId = s.connection_id as string;
  // An event that is taken back takes its link along, so a link without a written event is one from an earlier connection.
  // Just connected: an event whose link was refused may be left too. A booking from a colleague has no first generation here to find it by.
  const adopt = s.meet_url !== null || (sweep && s.meet);
  if (!live) return { kind: 'create', connectionId, generation: s.event_id === null ? 0 : (s.generation ?? 0) + 1, verify: false, adopt };
  const generation = s.generation ?? 0;
  // No answer was ever saved for this event id: the first create failed or its answer was lost.
  if (!s.synced_start_at) return { kind: 'create', connectionId, generation, verify: true, adopt };
  const moved = s.synced_start_at.getTime() !== s.start_at.getTime() || s.synced_end_at?.getTime() !== s.end_at.getTime();
  return moved || s.sync_state !== 'active' ? { kind: 'patch', connectionId, generation } : meetPlan(s);
}

type CallPlan = Extract<Plan, { kind: 'delete' | 'sweep' | 'patch' | 'create' | 'meet' }>;
interface Work {
  accountId: string; appt: Snapshot; plan: CallPlan; claim: string; fetcher: typeof fetch;
  /** One of the first tries: a 404 may only mean that Google has not finished making the event. */
  early: boolean;
}

/** Longer than every call of one pass together, so a slow run is never overtaken by another. */
const CLAIM_SECONDS = 180;

/** A connection that needs attention leaves every booking unchecked: one task a day for that practitioner is enough. */
async function toldToday(tx: TenantTransaction, accountId: string, s: Snapshot): Promise<boolean> {
  if (s.connection_status !== 'error') return false;
  const [row] = await tx.$queryRaw<{ told: boolean }[]>`SELECT EXISTS(SELECT 1 FROM tasks t
    JOIN appointments a ON a.account_id=t.account_id AND a.id=t.appointment_id
    WHERE t.account_id=${accountId}::uuid AND t.kind='calendar_check' AND t.created_at > now() - interval '1 day' AND a.staff_id=${s.staff_id}::uuid) AS told`;
  return row?.told ?? false;
}

/** Taken before the event row whenever the booking's link may change too, in the order the staff buttons use (meet.ts). */
const lockAppointment = (tx: TenantTransaction, accountId: string, appointmentId: string) => tx.$queryRaw`SELECT 1 AS locked FROM appointments
  WHERE account_id=${accountId}::uuid AND id=${appointmentId}::uuid FOR UPDATE`;

/**
 * Takes back the Google Meet link we made: its event leaves that calendar, so nobody there would let the customer in. Until a
 * new one is ready there is none; a service that does not use Meet now gets its own link back. `own`: no new one will come, so
 * the service's own link is used whatever it chose. Also while the switch is off.
 */
const dropMeetLink = (tx: TenantTransaction, accountId: string, appointmentId: string, own = false) => tx.$executeRaw`UPDATE appointments a SET
    meeting_url=CASE WHEN a.meeting_url IS DISTINCT FROM a.meet_url THEN a.meeting_url
      WHEN ${!own && meetLinksEnabled()}::boolean AND s.meeting_link_kind='google_meet' THEN NULL ELSE s.meeting_url END,
    meet_url=NULL, updated_at=now()
  FROM appointment_services s
  WHERE a.account_id=${accountId}::uuid AND a.id=${appointmentId}::uuid AND s.account_id=a.account_id AND s.id=a.service_id AND a.meet_url IS NOT NULL`;

/**
 * The practitioner has no calendar we can write to, so there is nowhere to make a Meet link: the service's own link is used
 * when the booking has none, and the team gets the task, once. The caller holds the booking's lock (prepare).
 */
async function meetWithoutCalendar(tx: TenantTransaction, accountId: string, appointmentId: string): Promise<null | 'busy'> {
  const missing = (s: Snapshot | null) => !!s && meetMissing(s) && s.connection_status !== 'active'
    && !(s.meet_state === 'failed' && s.meet_error_code === 'no_calendar');
  if (!meetLinksEnabled() || !missing(await loadSnapshot(tx, accountId, appointmentId))) return null;
  const written = await tx.$executeRaw`INSERT INTO appointment_calendar_events AS e(account_id, appointment_id, meet_state, meet_error_code)
    VALUES(${accountId}::uuid, ${appointmentId}::uuid, 'failed', 'no_calendar')
    ON CONFLICT (account_id, appointment_id) DO UPDATE SET meet_state='failed', meet_error_code='no_calendar'
      WHERE e.claimed_until IS NULL OR e.claimed_until < now()`;
  if (!written) return 'busy';
  await tx.$executeRaw`UPDATE appointments a SET meeting_url=s.meeting_url, updated_at=now() FROM appointment_services s
    WHERE a.account_id=${accountId}::uuid AND a.id=${appointmentId}::uuid AND s.account_id=a.account_id AND s.id=a.service_id AND a.meeting_url IS NULL`;
  await openSystemTask(tx, accountId, { kind: 'meeting_sync', appointmentId });
  return null;
}

/** One short transaction: the warning about an unread calendar, the decision and the claim. Null when there is nothing to call. */
async function prepare(accountId: string, payload: CalendarSyncPayload, first: boolean, early: boolean, fetcher: typeof fetch): Promise<Work | null> {
  return calendarWorker(accountId, async (tx) => {
    const { appointmentId, sweep } = payload;
    let appt = await loadSnapshot(tx, accountId, appointmentId);
    if (!appt) return null;
    if (appt.meet || appt.meet_url !== null) {
      await lockAppointment(tx, accountId, appointmentId);
      appt = await loadSnapshot(tx, accountId, appointmentId);
      if (!appt) return null;
    }
    // Once for each version, however often the job runs: staff may have closed the task meanwhile.
    const unwarned = !!payload.unchecked && (appt.warned_version ?? 0) < payload.version;
    if (first && (unwarned || appt.busy_unchecked_at)) {
      // A public hold has no customer yet: the warning waits on the link row until the booking is confirmed.
      const tell = appt.status === 'confirmed' && appt.contact_id !== null;
      if (tell && !(await toldToday(tx, accountId, appt))) await openSystemTask(tx, accountId, { kind: 'calendar_check', appointmentId });
      await tx.$executeRaw`INSERT INTO appointment_calendar_events AS e(account_id, appointment_id, busy_unchecked_at, warned_version)
        VALUES(${accountId}::uuid, ${appointmentId}::uuid, CASE WHEN ${appt.status === 'held'}::boolean THEN now() END, ${unwarned ? payload.version : null}::int)
        ON CONFLICT (account_id, appointment_id) DO UPDATE SET busy_unchecked_at=EXCLUDED.busy_unchecked_at,
          warned_version=coalesce(EXCLUDED.warned_version, e.warned_version)`;
    }
    // The event row went with the former member's connection, or never was: nothing below would notice the old link.
    if ((payload.reassigned || appt.status === 'cancelled') && appt.meet_url !== null && appt.meet_state !== 'ready') {
      await dropMeetLink(tx, accountId, appointmentId);
      appt = await loadSnapshot(tx, accountId, appointmentId);
      if (!appt) return null;
    }
    if (decide(appt, sweep).kind === 'none') return meetWithoutCalendar(tx, accountId, appointmentId);
    await tx.$executeRaw`INSERT INTO appointment_calendar_events(account_id, appointment_id) VALUES(${accountId}::uuid, ${appointmentId}::uuid)
      ON CONFLICT DO NOTHING`;
    const claim = randomUUID();
    const claimed = await tx.$executeRaw`UPDATE appointment_calendar_events SET claim_id=${claim}::uuid,
        claimed_until=now() + ${CLAIM_SECONDS}::int * interval '1 second'
      WHERE account_id=${accountId}::uuid AND appointment_id=${appointmentId}::uuid AND (claimed_until IS NULL OR claimed_until < now())`;
    if (!claimed) return 'busy' as const;
    // Decide again with the row in hand: the run that held it before may have changed it.
    appt = await loadSnapshot(tx, accountId, appointmentId);
    let plan: Plan = appt ? decide(appt, sweep) : { kind: 'none' };
    if (plan.kind === 'drop') {
      await tx.$executeRaw`UPDATE appointment_calendar_events SET sync_state=${plan.state},
          last_error_code=${plan.state === 'error' ? 'not_connected' : null}::text
        WHERE account_id=${accountId}::uuid AND claim_id=${claim}::uuid AND appointment_id=${appointmentId}::uuid`;
      if (plan.state === 'deleted' && appt?.meet_url) await dropMeetLink(tx, accountId, appointmentId);
      // The new practitioner may have a calendar of their own.
      appt = plan.state === 'deleted' ? await loadSnapshot(tx, accountId, appointmentId) : null;
      plan = appt ? decide(appt, sweep) : { kind: 'none' };
    }
    if (!appt || plan.kind === 'none' || plan.kind === 'drop') {
      await tx.$executeRaw`UPDATE appointment_calendar_events SET claim_id=NULL, claimed_until=NULL
        WHERE account_id=${accountId}::uuid AND claim_id=${claim}::uuid AND appointment_id=${appointmentId}::uuid`;
      return meetWithoutCalendar(tx, accountId, appointmentId);
    }
    // Before Google is asked: a customer must not wait in the room of someone who no longer has the booking.
    if (plan.kind === 'delete' && appt.meet_url !== null) await dropMeetLink(tx, accountId, appointmentId);
    if (plan.kind === 'meet') await tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state='pending', meet_error_code=NULL
      WHERE account_id=${accountId}::uuid AND claim_id=${claim}::uuid AND appointment_id=${appointmentId}::uuid`;
    // A new event has no link yet; what staff asked for stays asked for.
    if (plan.kind === 'create') await tx.$executeRaw`UPDATE appointment_calendar_events SET connection_id=${plan.connectionId}::uuid,
        event_id=${eventId(appointmentId, plan.generation)}, generation=${plan.generation}, sync_state='pending',
        synced_version=NULL, synced_start_at=NULL, synced_end_at=NULL, meet_state=nullif(nullif(meet_state, 'ready'), 'failed'), meet_error_code=NULL
      WHERE account_id=${accountId}::uuid AND claim_id=${claim}::uuid AND appointment_id=${appointmentId}::uuid`;
    return { accountId, appt, plan, claim, fetcher, early };
  }).then((result) => {
    if (result === 'busy') throw new CalendarSyncRetry('busy');
    return result;
  });
}

// ---------------------------------------------------------------------------
// Google calls and their results

/** Google refused in a way that another try will not change, or our access was withdrawn. */
class CalendarRefused extends Error {
  constructor(readonly code: string) {
    super(`calendar_refused:${code}`);
    this.name = 'CalendarRefused';
  }
}

const httpStatus = (error: unknown) => (error instanceof CalendarHttpError ? error.status : null);
const RATE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded', 'RESOURCE_EXHAUSTED']);

/** One call with a valid token; a 401 gets one new token and one repeat. */
async function call(w: Work, request: CalendarRequest): Promise<{ status?: unknown }> {
  for (let again = false; ; again = true) {
    const access = await calendarAccessToken(w.accountId, w.plan.connectionId, w.fetcher);
    if (!access.ok) throw access.reason === 'not_connected' ? new CalendarRefused('not_connected') : new CalendarSyncRetry('token');
    try {
      return await calendarCall(access.token, request, WRITE_TIMEOUT_MS, w.fetcher);
    } catch (error) {
      if (httpStatus(error) !== 401 || again) throw error;
      forgetCalendarAccessToken(w.plan.connectionId);
    }
  }
}

const isGone = (error: unknown) => httpStatus(error) === 404 || httpStatus(error) === 410;
/**
 * With Google Meet a second event would be a second room. Google answers a deleted event with `cancelled` or 410, so a 404 for
 * one that was made is looked at again before it counts as gone.
 */
const notYetGone = (w: Work, error: unknown) => w.appt.meet && w.early && httpStatus(error) === 404;
/** Each person's deletion of the event in Google costs one more generation; more than this at once means something is wrong. */
const MAX_GENERATIONS = 4;

/** Saves the next event id before Google hears of it. */
async function nextGeneration(w: Work, generation: number): Promise<number> {
  const next = generation + 1;
  await calendarWorker(w.accountId, async (tx) => {
    // The Meet link was the deleted event's: it goes with it.
    if (w.appt.meet_url !== null) await lockAppointment(tx, w.accountId, w.appt.id);
    const saved = await tx.$executeRaw`UPDATE appointment_calendar_events
      SET event_id=${eventId(w.appt.id, next)}, generation=${next}, sync_state='pending', synced_version=NULL, synced_start_at=NULL, synced_end_at=NULL,
        meet_state=nullif(nullif(meet_state, 'ready'), 'failed'), meet_error_code=NULL
      WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`;
    if (!saved) throw new CalendarSyncRetry('claim_lost');
    if (w.appt.meet_url !== null) await dropMeetLink(tx, w.accountId, w.appt.id);
  });
  return next;
}

/** The generation of the event an earlier connection left in this calendar, the one with the booking's Meet link first. */
async function findEvent(w: Work): Promise<number | null> {
  let found: number | null = null;
  for (let g = 0; g <= MAX_GENERATIONS; g++) {
    try {
      const event = await call(w, { method: 'GET', path: eventsPath(eventId(w.appt.id, g)) });
      if (event.status === 'cancelled') continue;
      found = g;
      const answer = readMeet(event);
      if (answer.kind === 'link' && answer.link === w.appt.meet_url) break;
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }
  return found;
}

/** Saves which event was found before it is written to; its Meet link stays the booking's. */
async function adoptEvent(w: Work, generation: number): Promise<void> {
  const saved = await calendarWorker(w.accountId, (tx) => tx.$executeRaw`UPDATE appointment_calendar_events
    SET event_id=${eventId(w.appt.id, generation)}, generation=${generation}
    WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`);
  if (!saved) throw new CalendarSyncRetry('claim_lost');
}

/** Makes sure exactly one event with the appointment's time exists. */
async function upsertEvent(w: Work, plan: Extract<CallPlan, { kind: 'patch' | 'create' }>): Promise<void> {
  const full = buildEventBody(w.appt, appOrigin(), getT('Appointments')('googleCalendar.eventNote'));
  const change = { summary: full.summary, start: full.start, end: full.end };
  /** False when the event is gone (deleted by the person). */
  const patch = async (generation: number): Promise<boolean> => {
    try {
      const event = await call(w, { method: 'PATCH', path: `${eventsPath(eventId(w.appt.id, generation))}?sendUpdates=none`, body: change });
      return event.status !== 'cancelled';
    } catch (error) {
      if (notYetGone(w, error)) throw new CalendarSyncRetry('event_missing');
      if (isGone(error)) return false;
      throw error;
    }
  };
  /** 'missing' only when Google does not know the id at all. */
  const look = async (generation: number): Promise<'there' | 'deleted' | 'missing'> => {
    try {
      return (await call(w, { method: 'GET', path: eventsPath(eventId(w.appt.id, generation)) })).status === 'cancelled' ? 'deleted' : 'there';
    } catch (error) {
      if (httpStatus(error) === 404) return 'missing';
      if (httpStatus(error) === 410) return 'deleted';
      throw error;
    }
  };
  let { generation } = plan;
  let there = plan.kind === 'patch';
  const left = plan.kind === 'create' && plan.adopt ? await findEvent(w) : null;
  if (left !== null) {
    await adoptEvent(w, left);
    generation = left;
    there = true;
  } else if (plan.kind === 'create' && plan.verify) {
    const found = await look(generation);
    there = found === 'there';
    if (found === 'deleted') generation = await nextGeneration(w, generation);
  }
  for (let tries = 0; tries < MAX_GENERATIONS; tries++) {
    if (!there) {
      try {
        await call(w, { method: 'POST', path: `${eventsPath()}?sendUpdates=none`, body: { id: eventId(w.appt.id, generation), ...full } });
        return;
      } catch (error) {
        if (httpStatus(error) !== 409) throw error;
        // This id exists already: an earlier try reached Google, or an earlier connection made it. Used only if it is still
        // in the calendar: writing to one the person deleted could bring it back beside its successor.
        const found = await look(generation);
        if (found === 'missing' && w.appt.meet && w.early) throw new CalendarSyncRetry('event_missing');
        if (found !== 'there') {
          generation = await nextGeneration(w, generation);
          continue;
        }
      }
    }
    if (await patch(generation)) return;
    generation = await nextGeneration(w, generation);
    there = false;
  }
  throw new CalendarRefused('event_ids_used');
}

/** 'missing' when Google does not know the id, 'before' when it was deleted earlier. */
async function deleteEvent(w: Work, id: string): Promise<'now' | 'before' | 'missing'> {
  try {
    await call(w, { method: 'DELETE', path: `${eventsPath(id)}?sendUpdates=none` });
    return 'now';
  } catch (error) {
    if (!isGone(error)) throw error;
    return httpStatus(error) === 410 ? 'before' : 'missing';
  }
}

/**
 * Deletes every event this appointment can have: the known generations, and later ones while Google says the last was deleted.
 * With Google Meet also past a missing one: a calendar the booking came to later has no first generation.
 */
async function sweepEvents(w: Work, generation: number): Promise<void> {
  for (let g = 0; g <= generation + MAX_GENERATIONS; g++) {
    const result = await deleteEvent(w, eventId(w.appt.id, g));
    if (g >= generation && (result === 'now' || (result === 'missing' && !w.appt.meet))) return;
  }
}

/** Google's words for "this access does not include that". */
const NO_PERMISSION = new Set(['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'PERMISSION_DENIED']);

/**
 * The event's Google Meet link. The event is read first and a link that is there is used, so a try whose answer was lost, a
 * crash and "Try again" all end with the one link of the event. Null when the person deleted the event: it is made anew.
 */
async function ensureMeetLink(w: Work, plan: Extract<CallPlan, { kind: 'meet' }>): Promise<string | null> {
  try {
    let event = await call(w, { method: 'GET', path: eventsPath(plan.eventId) });
    if (event.status === 'cancelled') return null;
    let answer: MeetAnswer = readMeet(event);
    // Nothing asked yet, or only by an earlier try that staff gave up on.
    if (answer.kind === 'none' || ('requestId' in answer && answer.requestId !== meetRequestId(plan.eventId, plan.attempt))) {
      event = await call(w, meetRequest(plan.eventId, plan.attempt));
      if (event.status === 'cancelled') return null;
      answer = readMeet(event);
    }
    if (answer.kind === 'link') return answer.link;
    if (answer.kind === 'refused') throw new CalendarRefused('meet_refused');
    if (answer.kind === 'other') throw new CalendarRefused('other_meeting');
    throw new CalendarSyncRetry('meet_pending');
  } catch (error) {
    if (notYetGone(w, error)) throw new CalendarSyncRetry('event_missing');
    if (isGone(error)) return null;
    if (error instanceof CalendarHttpError && error.status === 403 && NO_PERMISSION.has(error.reason ?? '')) throw new CalendarRefused('meet_permission');
    throw error;
  }
}

/**
 * Saves the link on the event row and the booking together, only while the claim is ours and the booking still wants it from
 * this practitioner. Returns whether to look again.
 */
async function writeMeetLink(w: Work, link: string): Promise<boolean> {
  return calendarWorker(w.accountId, async (tx) => {
    await lockAppointment(tx, w.accountId, w.appt.id);
    const now = await loadSnapshot(tx, w.accountId, w.appt.id);
    // Cancelled, moved to a colleague, or given a Zoom meeting meanwhile: the next look puts it right.
    const wanted = !!now && meetWanted(now) && now.staff_id === w.appt.staff_id;
    const written = await tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state=CASE WHEN ${wanted}::boolean THEN 'ready' ELSE meet_state END,
        meet_error_code=NULL, claim_id=NULL, claimed_until=NULL
      WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`;
    if (!written) return false;
    if (wanted) await tx.$executeRaw`UPDATE appointments SET meeting_url=${link}, meet_url=${link}, updated_at=now()
      WHERE account_id=${w.accountId}::uuid AND id=${w.appt.id}::uuid`;
    return !wanted || now?.version !== w.appt.version;
  });
}

const releaseClaim = (w: Work) => calendarWorker(w.accountId, (tx) => tx.$executeRaw`UPDATE appointment_calendar_events
  SET claim_id=NULL, claimed_until=NULL WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`);

/**
 * The link could not be made. The event is right and stays so; `final` tells the team, unless nobody needs the link any more.
 * `refused`: Google will not make one for this event. A link the booking still has is then the room of an earlier calendar,
 * which nobody may be watching: the service's own link takes its place, or none.
 */
async function writeMeetFailure(w: Work, code: string, final: boolean, refused: boolean): Promise<void> {
  await calendarWorker(w.accountId, async (tx) => {
    await lockAppointment(tx, w.accountId, w.appt.id);
    const now = final ? await loadSnapshot(tx, w.accountId, w.appt.id) : null;
    const written = await tx.$executeRaw`UPDATE appointment_calendar_events SET claim_id=NULL, claimed_until=NULL, meet_error_code=${code},
        meet_state=CASE WHEN ${final}::boolean THEN 'failed' ELSE meet_state END
      WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`;
    if (!written || !now || !meetWanted(now)) return;
    if (refused && now.meet_url !== null) await dropMeetLink(tx, w.accountId, w.appt.id, true);
    await openSystemTask(tx, w.accountId, { kind: 'meeting_sync', appointmentId: w.appt.id });
  });
}

async function writeDone(w: Work): Promise<void> {
  const deleted = w.plan.kind === 'delete' || w.plan.kind === 'sweep';
  await calendarWorker(w.accountId, async (tx) => {
    const written = await tx.$executeRaw`UPDATE appointment_calendar_events SET sync_state=${deleted ? 'deleted' : 'active'}, synced_version=${w.appt.version},
        synced_start_at=${deleted ? null : w.appt.start_at}::timestamptz, synced_end_at=${deleted ? null : w.appt.end_at}::timestamptz,
        last_error_code=NULL, claim_id=NULL, claimed_until=NULL
      WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`;
    if (!written) return;
    const { start_at, end_at, synced_start_at, synced_end_at } = w.appt;
    await releaseOwnBusy(tx, w.accountId, w.plan.connectionId, [[start_at.getTime(), end_at.getTime()],
      ...(synced_start_at && synced_end_at ? [[synced_start_at.getTime(), synced_end_at.getTime()] as Block] : [])]);
  });
}

/** Releases the claim after a failure; `final` also marks the event as a problem staff can see, and `again` queues a late try. */
async function writeFailure(w: Work, code: string, final: boolean, again: CalendarSyncPayload | null): Promise<void> {
  await calendarWorker(w.accountId, async (tx) => {
    if (final && w.appt.meet) await lockAppointment(tx, w.accountId, w.appt.id);
    const written = await tx.$executeRaw`UPDATE appointment_calendar_events SET claim_id=NULL, claimed_until=NULL, last_error_code=${code},
        sync_state=CASE WHEN ${final}::boolean THEN 'error' ELSE sync_state END
      WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid AND claim_id=${w.claim}::uuid`;
    // Without its event the booking has no Google Meet link either. A late try that works makes it after all.
    const now = written && final && w.appt.meet ? await loadSnapshot(tx, w.accountId, w.appt.id) : null;
    if (now && meetMissing(now) && now.meet_state !== 'failed') {
      await tx.$executeRaw`UPDATE appointment_calendar_events SET meet_state='failed', meet_error_code='calendar_error'
        WHERE account_id=${w.accountId}::uuid AND appointment_id=${w.appt.id}::uuid`;
      await openSystemTask(tx, w.accountId, { kind: 'meeting_sync', appointmentId: w.appt.id });
    }
    const late = again?.late ?? 0;
    if (!written || !again || late >= LATE_HOURS.length) return;
    const payload: CalendarSyncPayload = { appointmentId: again.appointmentId, version: again.version, ...(again.sweep ? { sweep: true } : {}), late: late + 1 };
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
      VALUES(${CALENDAR_SYNC_JOB},${w.accountId}::uuid,${JSON.stringify(payload)}::jsonb,${appointmentKeys.calendarSyncLate(w.appt.id, w.claim)},
        now() + ${LATE_HOURS[late]}::int * interval '1 hour')
      ON CONFLICT(dedupe_key) DO NOTHING`;
  });
}

/** The code to save, and whether another try can help. */
function classify(error: unknown): { code: string; retry: boolean } {
  if (error instanceof CalendarRefused) return { code: error.code, retry: false };
  if (error instanceof CalendarSyncRetry) return { code: error.reason, retry: true };
  if (error instanceof CalendarHttpError) return {
    code: `http_${error.status}`,
    retry: error.status === 429 || error.status >= 500 || (error.status === 403 && RATE_REASONS.has(error.reason ?? '')),
  };
  return { code: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network', retry: true };
}

/** One decision and its call. Returns whether to look again: the appointment changed meanwhile, or it moved to another calendar. */
async function runPass(accountId: string, payload: CalendarSyncPayload, first: boolean, meta: { attempts: number; maxAttempts: number },
  fetcher: typeof fetch): Promise<boolean> {
  const lastAttempt = meta.attempts >= meta.maxAttempts;
  const w = await prepare(accountId, payload, first, meta.attempts < UNCLEAR_CREATE_TRIES && !lastAttempt, fetcher);
  if (!w) return false;
  if (w.plan.kind === 'meet') {
    let link: string | null;
    try {
      link = await ensureMeetLink(w, w.plan);
      if (link === null) {
        await nextGeneration(w, w.plan.generation);
        await releaseClaim(w);
        return true;
      }
    } catch (error) {
      const { code: plain, retry } = classify(error);
      // "Too many calls" can come as a 403 too: with a code of its own it is not taken for a refusal, and a later change tries again.
      const code = retry && plain === 'http_403' ? 'rate_limited' : plain;
      console.warn('[google calendar] Meet link not made', { code });
      await writeMeetFailure(w, code, !retry || lastAttempt, NO_ROOM.has(code));
      if (retry && !lastAttempt) throw new CalendarSyncRetry(code);
      return false;
    }
    return writeMeetLink(w, link);
  }
  try {
    if (w.plan.kind === 'delete') {
      const result = await deleteEvent(w, w.plan.eventId);
      if (result === 'missing' && w.appt.sync_state === 'pending' && meta.attempts < UNCLEAR_CREATE_TRIES && !lastAttempt)
        throw new CalendarSyncRetry('create_unclear');
    } else if (w.plan.kind === 'sweep') await sweepEvents(w, w.plan.generation);
    else await upsertEvent(w, w.plan);
  } catch (error) {
    const { code, retry } = classify(error);
    console.warn('[google calendar] event could not be written', { code });
    await writeFailure(w, code, !retry || lastAttempt, retry && lastAttempt ? payload : null);
    if (retry && !lastAttempt) throw new CalendarSyncRetry(code);
    return false;
  }
  await writeDone(w);
  const [now] = await calendarWorker(accountId, (tx) => tx.$queryRaw<{ version: number }[]>`SELECT version FROM appointments
    WHERE account_id=${accountId}::uuid AND id=${payload.appointmentId}::uuid`);
  return !!now && (now.version !== w.appt.version || (w.plan.kind === 'delete' && (w.appt.status === 'confirmed' || !!payload.sweep))
    // The event is there: now its Google Meet link.
    || (w.appt.meet && (w.plan.kind === 'create' || w.plan.kind === 'patch')));
}

export async function handleCalendarSyncJob(accountId: string, payload: CalendarSyncPayload, meta: { attempts: number; maxAttempts: number },
  fetcher: typeof fetch = leaseFetch): Promise<void> {
  if (!googleCalendarConfig()) return;
  // With Google Meet: the old event deleted, the new one made, its link, and once more when the person deletes it meanwhile.
  const passes = meetLinksEnabled() ? 5 : 2;
  for (let pass = 0; pass < passes; pass++) if (!(await runPass(accountId, payload, pass === 0, meta, fetcher))) return;
  if (meetLinksEnabled()) throw new CalendarSyncRetry('still_changing');
}
