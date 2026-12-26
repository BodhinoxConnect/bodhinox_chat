// v2.2-g: Google's busy times block our slots.
//
// refreshCalendarBusy calls Google (free/busy only) OUTSIDE any database transaction and saves the answer on the connection
// row. loadExternalBusy reads only what is saved, inside the caller's transaction, as BusyRows the slot code already knows.
// Our own events come back from Google as busy too: they are taken out again, because our appointments block slots through
// our own data (and a group session must keep its free places). Both do nothing, without a query, while the switch is off.

import { MAX_CANDIDATE_STAFF, type BusyRow } from '@/lib/appointments/availability';
import type { TenantTransaction } from '@/lib/db/tenant';
import { isDryRun } from '@/lib/runtime/dry-run-guard';
import { buildFreeBusyBody, calendarCall, CalendarHttpError, parseBusy, type Block } from './api';
import {
  BUSY_BOOKING_FRESH_MS, BUSY_ERROR_PAUSE_MS, BUSY_FRESH_MS, BUSY_MAX_AGE_MS, BUSY_MAX_BLOCKS, BUSY_WINDOW_MAX_DAYS, googleCalendarConfig,
  MAX_REFRESH_PER_CALL, READ_TIMEOUT_MS,
} from './config';
import { calendarAccessToken, calendarWorker, forgetCalendarAccessToken } from './connection';

const DAY = 86_400_000;

/** The longest range one refresh reads, in windows of BUSY_WINDOW_MAX_DAYS: yesterday up to the last day that can be booked. */
export function busyWindows(now: number, horizonDays: number): [Date, Date][] {
  const end = now + (horizonDays + 2) * DAY, size = BUSY_WINDOW_MAX_DAYS * DAY;
  const out: [Date, Date][] = [];
  for (let from = now - DAY; from < end; from += size) out.push([new Date(from), new Date(Math.min(from + size, end))]);
  return out;
}

/** The answers of consecutive windows as one list of separate blocks; `until` is how far it can be relied on. */
export function joinBusy(answers: readonly { blocks: Block[]; coveredTo: number | null }[], end: number): { blocks: Block[]; until: number } {
  const cut = answers.findIndex((a) => a.coveredTo !== null);
  const all = (cut < 0 ? answers : answers.slice(0, cut + 1)).flatMap((a) => a.blocks).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const blocks: Block[] = [];
  for (const [start, stop] of all) {
    const last = blocks.at(-1);
    // An entry across the edge of two windows comes back in both.
    if (last && start <= last[1]) last[1] = Math.max(last[1], stop); else blocks.push([start, stop]);
  }
  return { blocks: blocks.slice(0, BUSY_MAX_BLOCKS), until: blocks[BUSY_MAX_BLOCKS]?.[0] ?? (cut < 0 ? end : answers[cut].coveredTo as number) };
}

/** `blocks` minus `own`, sorted. Both are lists of [start, end) in milliseconds. */
export function subtractIntervals(blocks: readonly Block[], own: readonly Block[]): Block[] {
  const cuts = own.filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  const out: Block[] = [];
  for (const [start, end] of blocks) {
    let from = start;
    for (const [s, e] of cuts) {
      if (e <= from) continue;
      if (s >= end) break;
      if (s > from) out.push([from, s]);
      from = e;
    }
    if (from < end) out.push([from, end]);
  }
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

export type BusyScope = ({ serviceId: string; locationId: string; staffId?: string | null } | { appointmentId: string; staffId?: string | null })
  & { /** The time being booked: a calendar not read that far ahead counts as unchecked. */ startAt?: Date | null };

interface Candidate { staff_id: string; connection_id: string; status: string; busy_fetched_at: Date | null; busy_to: Date | null; last_read_error_at: Date | null }

/** The connected practitioners this booking or slot list is about, and how far ahead the workspace takes bookings. */
async function candidates(accountId: string, scope: BusyScope): Promise<{ rows: Candidate[]; horizonDays: number }> {
  return calendarWorker(accountId, async (tx) => {
    const appointmentId = 'appointmentId' in scope ? scope.appointmentId : null;
    const serviceId = 'serviceId' in scope ? scope.serviceId : null, locationId = 'locationId' in scope ? scope.locationId : null;
    const rows = await tx.$queryRaw<Candidate[]>`
      SELECT s.id::text AS staff_id, c.id::text AS connection_id, c.status, c.busy_fetched_at, c.busy_to, c.last_read_error_at
      FROM (SELECT p.id, p.user_id FROM appointment_staff p WHERE p.account_id=${accountId}::uuid AND p.archived_at IS NULL
          AND CASE
            WHEN ${scope.staffId ?? null}::uuid IS NOT NULL THEN p.id = ${scope.staffId ?? null}::uuid
            WHEN ${appointmentId}::uuid IS NOT NULL THEN p.id = (SELECT a.staff_id FROM appointments a
              WHERE a.account_id=${accountId}::uuid AND a.id=${appointmentId}::uuid)
            ELSE p.id IN (SELECT o.staff_id FROM appointment_offerings o WHERE o.account_id=${accountId}::uuid
              AND o.service_id=${serviceId}::uuid AND o.location_id=${locationId}::uuid) END
        ORDER BY p.id LIMIT ${MAX_CANDIDATE_STAFF}) s
      JOIN calendar_connections c ON c.account_id=${accountId}::uuid AND c.user_id=s.user_id`;
    if (!rows.length) return { rows, horizonDays: 0 };
    const [settings] = await tx.$queryRaw<{ horizon_days: number }[]>`SELECT horizon_days FROM appointment_settings WHERE account_id=${accountId}::uuid`;
    return { rows, horizonDays: settings?.horizon_days ?? BUSY_WINDOW_MAX_DAYS };
  });
}

/** A fixed code for a failed read; never Google's text. */
function readErrorCode(error: unknown): string {
  if (error instanceof CalendarHttpError) return `http_${error.status}`;
  return error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network';
}

/** Reads one claimed calendar from Google and saves the answer. Returns whether it was read. */
async function readCalendar(accountId: string, connectionId: string, horizonDays: number, fetcher: typeof fetch): Promise<Date | null> {
  // The token call gets the same short time limit: a customer may be waiting.
  const quick: typeof fetch = (input, init) => fetcher(input, { ...init, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
  let code: string;
  try {
    const access = await calendarAccessToken(accountId, connectionId, quick);
    if (access.ok) {
      // At most 7 calls (365 days ahead). One that fails fails the read: half an answer would offer times nobody checked.
      const windows = busyWindows(Date.now(), horizonDays);
      const answers = await Promise.all(windows.map(async ([start, end]) => parseBusy(await calendarCall(access.token,
        { method: 'POST', path: '/freeBusy', body: buildFreeBusyBody(start, end) }, READ_TIMEOUT_MS, fetcher))));
      if (!answers.some((a) => a.failed)) {
        const from = windows[0][0], joined = joinBusy(answers, windows[windows.length - 1][1].getTime());
        const until = new Date(joined.until);
        await calendarWorker(accountId, (tx) => tx.$executeRaw`UPDATE calendar_connections SET busy_blocks=${JSON.stringify(joined.blocks)}::jsonb,
            busy_from=${from}, busy_to=${until}, busy_fetched_at=now(), busy_claimed_until=NULL, last_read_error_code=NULL, last_read_error_at=NULL
          WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
        return until;
      }
      code = 'calendar_error';
    } else code = access.reason;
  } catch (error) {
    if (error instanceof CalendarHttpError && error.status === 401) forgetCalendarAccessToken(connectionId);
    code = readErrorCode(error);
  }
  console.warn('[google calendar] busy times could not be read', { code });
  await calendarWorker(accountId, (tx) => tx.$executeRaw`UPDATE calendar_connections SET last_read_error_code=${code}, last_read_error_at=now(),
      busy_claimed_until=NULL WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`);
  return null;
}

/**
 * Re-reads the busy times of the practitioners in `scope` when the saved ones are too old for `mode`. Call it before the
 * transaction that lists slots or books. Never throws: `unchecked` (filled for 'book' only) names the practitioners whose
 * calendar could not be checked; the booking goes ahead on our own data and the practitioner is told afterwards.
 */
export async function refreshCalendarBusy(accountId: string, scope: BusyScope, mode: 'list' | 'book', fetcher: typeof fetch = fetch): Promise<{ unchecked: string[] }> {
  // A flow dry run may not write or call anyone.
  if (!googleCalendarConfig() || isDryRun()) return { unchecked: [] };
  try {
    const { rows, horizonDays } = await candidates(accountId, scope);
    const now = Date.now();
    const age = (at: Date | null) => (at ? now - at.getTime() : Number.POSITIVE_INFINITY);
    // One member can be linked to more than one practitioner: each calendar is read once, the oldest first.
    const freshMs = mode === 'book' ? BUSY_BOOKING_FRESH_MS : BUSY_FRESH_MS;
    const connections = [...new Map(rows.map((r) => [r.connection_id, r])).values()];
    // Only a booking with one calendar always tries. "Any practitioner" can mean 50 of them, each with several calls, from one
    // public request: it keeps the limits of a slot list, and the ones left out count as unchecked when what is saved is old.
    const sole = mode === 'book' && connections.length === 1;
    const stale = connections.filter((c) => c.status === 'active'
      && age(c.busy_fetched_at) > freshMs
      && (sole || age(c.last_read_error_at) > BUSY_ERROR_PAUSE_MS))
      .sort((a, b) => age(b.busy_fetched_at) - age(a.busy_fetched_at) || a.connection_id.localeCompare(b.connection_id))
      .slice(0, MAX_REFRESH_PER_CALL);
    const ids = stale.map((c) => c.connection_id);
    const claimed = ids.length ? (await calendarWorker(accountId, (tx) => tx.$queryRaw<{ id: string }[]>`UPDATE calendar_connections
        SET busy_claimed_until = now() + interval '15 seconds'
      WHERE account_id=${accountId}::uuid AND id = ANY(${ids}::uuid[]) AND (busy_claimed_until IS NULL OR busy_claimed_until < now())
        -- Not when another request finished reading it since we looked.
        AND (busy_fetched_at IS NULL OR busy_fetched_at < now() - ${freshMs}::int * interval '1 millisecond')
      RETURNING id::text AS id`)).map((r) => r.id) : [];
    const read = new Map(await Promise.all(claimed.map(async (id) =>
      [id, await readCalendar(accountId, id, horizonDays, fetcher).catch(() => null)] as const)));
    if (mode === 'list') return { unchecked: [] };
    // Read, or being read, by another request: judge by what is saved now, not by what we saw before.
    const theirs = ids.filter((id) => !read.has(id));
    const saved = new Map(theirs.length ? (await calendarWorker(accountId, (tx) => tx.$queryRaw<Pick<Candidate, 'connection_id' | 'busy_fetched_at' | 'busy_to'>[]>`
      SELECT id::text AS connection_id, busy_fetched_at, busy_to FROM calendar_connections
      WHERE account_id=${accountId}::uuid AND id = ANY(${theirs}::uuid[])`)).map((r) => [r.connection_id, r]) : []);

    const checked = (r: Candidate): boolean => {
      if (r.status !== 'active') return false;
      const { busy_fetched_at: fetchedAt, busy_to: savedTo } = saved.get(r.connection_id) ?? r;
      let coveredTo = savedTo;
      if (read.has(r.connection_id)) coveredTo = read.get(r.connection_id) ?? null;
      // Someone else is reading it right now: what is saved counts while it is no older than a slot list allows.
      else if (age(fetchedAt) > BUSY_FRESH_MS) return false;
      return coveredTo !== null && (!scope.startAt || scope.startAt < coveredTo);
    };
    return { unchecked: rows.filter((r) => !checked(r)).map((r) => r.staff_id) };
  } catch (error) {
    console.warn('[google calendar] busy refresh failed', { error: error instanceof Error ? error.name : 'unknown' });
    return { unchecked: [] };
  }
}

/**
 * One of our own events was written: the next slot list or booking reads Google again. Until that is done the saved busy times
 * keep counting, or a concurrent booking would see none at all, but without `own` (where the event is and was): a cancelled or
 * moved appointment must not keep its old time closed.
 */
export async function releaseOwnBusy(tx: TenantTransaction, accountId: string, connectionId: string, own: readonly Block[]): Promise<void> {
  const [saved] = await tx.$queryRaw<{ busy_blocks: unknown }[]>`SELECT busy_blocks FROM calendar_connections
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid AND busy_fetched_at IS NOT NULL FOR UPDATE`;
  if (!saved) return;
  const blocks = subtractIntervals(Array.isArray(saved.busy_blocks) ? saved.busy_blocks.filter(isBlock) : [], own);
  // A minute past the limit, so the clocks of the server and the database need not agree exactly.
  await tx.$executeRaw`UPDATE calendar_connections SET busy_blocks=${JSON.stringify(blocks)}::jsonb,
      busy_fetched_at=least(busy_fetched_at, now() - ${BUSY_FRESH_MS + 60_000}::int * interval '1 millisecond')
    WHERE account_id=${accountId}::uuid AND id=${connectionId}::uuid`;
}

const isBlock = (b: unknown): b is Block => Array.isArray(b) && b.length === 2 && b.every((n) => Number.isFinite(n)) && b[0] < b[1];

/**
 * The saved Google busy times of these practitioners, without our own events, as rows for computeSlots. service_id is empty,
 * so a block never counts as a seat of a group session: any overlap closes the slot. Saved times older than
 * BUSY_MAX_AGE_MS are left out.
 */
export async function loadExternalBusy(tx: TenantTransaction, accountId: string, staffIds: readonly string[], now: Date): Promise<BusyRow[]> {
  if (!googleCalendarConfig() || !staffIds.length) return [];
  const rows = await tx.$queryRaw<{ staff_id: string; connection_id: string; busy_blocks: unknown }[]>`
    SELECT s.id::text AS staff_id, c.id::text AS connection_id, c.busy_blocks FROM appointment_staff s
    JOIN calendar_connections c ON c.account_id=s.account_id AND c.user_id=s.user_id
    WHERE s.account_id=${accountId}::uuid AND s.id = ANY(${staffIds}::uuid[]) AND c.status='active'
      AND c.busy_fetched_at > ${new Date(now.getTime() - BUSY_MAX_AGE_MS)}`;
  if (!rows.length) return [];
  // Where our events are, or were when Google last heard from us. Google is read from yesterday on, so older ones do not matter.
  const since = new Date(now.getTime() - 2 * DAY);
  const events = await tx.$queryRaw<{ connection_id: string; start_at: Date; end_at: Date; synced_start_at: Date | null; synced_end_at: Date | null }[]>`
    SELECT e.connection_id::text AS connection_id, a.start_at, a.end_at, e.synced_start_at, e.synced_end_at
    FROM appointment_calendar_events e JOIN appointments a ON a.account_id=e.account_id AND a.id=e.appointment_id
    WHERE e.account_id=${accountId}::uuid AND e.connection_id = ANY(${rows.map((r) => r.connection_id)}::uuid[]) AND e.sync_state <> 'deleted'
      AND (a.end_at > ${since} OR e.synced_end_at > ${since})`;
  const own = new Map<string, Block[]>();
  for (const e of events) {
    const list = own.get(e.connection_id) ?? [];
    list.push([e.start_at.getTime(), e.end_at.getTime()]);
    if (e.synced_start_at && e.synced_end_at) list.push([e.synced_start_at.getTime(), e.synced_end_at.getTime()]);
    own.set(e.connection_id, list);
  }
  return rows.flatMap((r) => subtractIntervals(Array.isArray(r.busy_blocks) ? r.busy_blocks.filter(isBlock) : [], own.get(r.connection_id) ?? [])
    .map(([start, end]) => ({
      id: `gcal:${r.staff_id}:${start}`, staff_id: r.staff_id, service_id: '', location_id: '',
      start_at: new Date(start), end_at: new Date(end), buffer_minutes: 0,
    })));
}
