// ============================================================
// A campaign that reaches each person at a time of day where they are (backlog 92). Server only; the switch is in
// local-time-flag. broadcasts.send_time_mode decides, never the switch: a campaign that has it keeps it.
//
// A person's zone is the one quiet hours use: from the country of their number, else the workspace's. broadcast_recipients.send_after
// is when their time comes. The dispatch pass (jobs/handlers) of such a campaign:
//   dueRecipients  gives everybody a time first, in batches, counted from the moment the member chose and not from when the
//                  worker gets to it; then picks up to 1,000 people whose time has come, earliest first. Those whose latest
//                  hour has passed move to the next day at the same local time.
//   notBefore      right before each send (the one check in daily-limit campaignControl) the person's own hours again.
//   queueNextTime  one job for whoever is next. A person without a time, or whose time is to come, is never sent to.
//   tryAgainLater  after a pass that could not send (number disconnected, workspace on hold, Meta's rate limit): one job in an hour.
// Jobs only wake the campaign up; who may be sent to is always read again.
// ============================================================

import { Prisma } from '@prisma/client';
import { workspaceTimezone } from '@/lib/analytics/range';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';
import { haltCampaigns } from '@/lib/whatsapp/send-refusals';
import { guardWakeAt, loadActiveSendGuard, quietHoldUntil, type ActiveSendGuard } from '@/lib/send-guard/guard';
import { contactTimeZone } from '@/lib/send-guard/zone';
import type { SendTime, SendTimePreview } from './local-time-flag';
import { notOnSql } from './several-numbers';
import { insideWindow, localClock, localDay, nextWindowOpening, zonedInstant, type SendWindow } from './send-window';

const BATCH = 1000;
/** Best times are whole hours from 09:00, before 20:00. */
const BEST_FIRST = 9 * 60;
const BEST_END = 20 * 60;
/** How much a person must have written, in how many days, for a best time. */
const BEST_MESSAGES = 5;
const BEST_ON_DAYS = 3;
const BEST_WITHIN_DAYS = 90;

export interface TimedCampaign extends SendTime {
  /** The moment the member chose: its schedule, or when it was made. */
  from: Date;
  /** The workspace's zone, for people whose own is not known. */
  zone: string;
}

const worker = <T>(accountId: string, work: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, work, getWorkerPrisma());

/** The campaign's setting; null for every campaign without one, and then nothing here runs. */
export async function timedCampaign(accountId: string, broadcastId: string): Promise<TimedCampaign | null> {
  return worker(accountId, async (tx) => {
    const [row] = await tx.$queryRaw<{ mode: SendTime['mode']; start: number; latest: number; chosen: Date }[]>`
      SELECT send_time_mode AS mode, local_start AS start, local_latest AS latest, COALESCE(scheduled_at, created_at) AS chosen
      FROM broadcasts WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND send_time_mode IS NOT NULL`;
    return row ? { mode: row.mode, start: row.start, latest: row.latest, from: row.chosen, zone: await workspaceTimezone(tx, accountId) } : null;
  });
}

/** The part of a contact's number that tells the country, as a group key; '' without a usable number. Reads `contacts c`. */
export const zoneKeySql = Prisma.sql`CASE WHEN length(c.phone_normalized) BETWEEN 8 AND 15 THEN left(c.phone_normalized, 4) ELSE '' END`;
/** The zone of a group key; null when it does not tell one. */
const zoneOfKey = (key: string): string | null => (key ? contactTimeZone(key.padEnd(8, '0')) : null);

/** The first time a clock time comes at or after `from`, on the workspace's calendar day of `from` or a later one there. */
function firstTime(from: Date, clock: number, zone: string, workspaceZone: string): { at: Date; days: number } {
  const [y, m, d] = localDay(from, workspaceZone).split('-').map(Number);
  for (let days = 0; ; days++) {
    const day = new Date(Date.UTC(y, m - 1, d + days));
    const at = new Date(zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), clock, zone));
    if (at >= from) return { at, days };
  }
}

/** Results by zone and clock time: most people of a campaign share a few, and time zone maths is slow. */
function remembered<T>(work: (zone: string, clock: number) => T): (zone: string, clock: number) => T {
  const known = new Map<string, T>();
  return (zone, clock) => {
    const key = `${zone}|${clock}`;
    if (!known.has(key)) known.set(key, work(zone, clock));
    return known.get(key)!;
  };
}

/** The hours in which a person may get it: from their own time until the campaign's latest hour. */
function hoursOf(t: SendTime, sendAfter: Date | null, timeZone: string): SendWindow {
  const own = t.mode === 'best' && sendAfter ? localClock(sendAfter, timeZone) : t.start;
  // A best time is always between 09:00 and 20:00; anything else is the chosen time on a day the clocks changed.
  return { start: own >= BEST_FIRST && own < Math.min(BEST_END, t.latest) ? own : t.start, end: t.latest, timeZone };
}

/** When a person may be sent to; null means now. `pending` people also wait for their own time to come. */
export function notBefore(t: TimedCampaign, person: { zone_key: string; send_after: Date | null; pending: boolean }, now: Date): Date | null {
  const hours = hoursOf(t, person.send_after, zoneOfKey(person.zone_key) ?? t.zone);
  if (person.pending && person.send_after === null) return nextWindowOpening(now, hours) ?? new Date(now.getTime() + 60_000);
  if (person.pending && person.send_after! > now) return person.send_after;
  return nextWindowOpening(now, hours);
}

async function saveTimes(tx: TenantTransaction, accountId: string, broadcastId: string, times: { id: string; at: Date }[]): Promise<void> {
  if (times.length) await tx.$executeRaw`
    UPDATE broadcast_recipients r SET send_after=x.at FROM jsonb_to_recordset(${JSON.stringify(times)}::jsonb) AS x(id uuid, at timestamptz)
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.id=x.id AND r.status='pending'`;
}

/** The hours a best time may be: before the campaign's latest hour and outside the workspace's quiet hours. */
function bestHours(t: SendTime, guard: ActiveSendGuard | null): number[] {
  const hours: number[] = [];
  for (let minute = BEST_FIRST; minute < Math.min(BEST_END, t.latest); minute += 60) {
    const s = guard?.settings;
    const quiet = s?.quietHoursEnabled && insideMinutes(minute, s.quietStart, s.quietEnd);
    if (!quiet) hours.push(minute / 60);
  }
  return hours;
}
const insideMinutes = (m: number, start: number, end: number) => (start < end ? m >= start && m < end : m >= start || m < end);

/**
 * The hour (0 to 23, where the person is) at which each of these contacts wrote to this workspace most often in the last 90 days,
 * the earlier one of two; a contact with fewer than 5 messages on 3 days is left out. Only messages in `hours` count.
 */
export async function bestHoursOf(tx: TenantTransaction, accountId: string, people: { contact: string; zone: string }[], hours: number[], now: Date): Promise<Map<string, number>> {
  const since = new Date(now.getTime() - BEST_WITHIN_DAYS * 86_400_000);
  const rows = await tx.$queryRaw<{ contact: string; hour: number }[]>`
    WITH people AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(people)}::jsonb) AS p(contact uuid, zone text)),
    wrote AS (
      SELECT p.contact, m.created_at AT TIME ZONE p.zone AS local FROM people p
      JOIN conversations c ON c.account_id=${accountId}::uuid AND c.contact_id=p.contact
      JOIN messages m ON m.account_id=${accountId}::uuid AND m.conversation_id=c.id AND m.sender_type='customer' AND m.created_at >= ${since}),
    counted AS (SELECT contact, extract(hour FROM local)::int AS hour, local::date AS day FROM wrote WHERE extract(hour FROM local)::int = ANY(${hours}::int[])),
    enough AS (SELECT contact FROM counted GROUP BY contact HAVING count(*) >= ${BEST_MESSAGES}::int AND count(DISTINCT day) >= ${BEST_ON_DAYS}::int)
    SELECT DISTINCT ON (contact) contact::text AS contact, hour FROM counted JOIN enough USING (contact)
    GROUP BY contact, hour ORDER BY contact, count(*) DESC, hour`;
  return new Map(rows.map((row) => [row.contact, row.hour]));
}

// The order of each keeps the planner on broadcast_recipients_send_after_idx, also for a campaign that is a large part of the table.
export const withoutTimeSql = (accountId: string, broadcastId: string) => Prisma.sql`
  SELECT r.id::text AS id, r.contact_id::text AS contact, ${zoneKeySql} AS zone_key
  FROM broadcast_recipients r LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
  WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='pending' AND r.send_after IS NULL
  ORDER BY r.send_after, r.id LIMIT ${BATCH}`;
// `full`: numbers without a place today (backlog 74); their people wait and the others go on.
export const dueSql = (accountId: string, broadcastId: string, now: Date, full: readonly string[] = []) => Prisma.sql`
  SELECT r.id::text AS id, r.send_after, ${zoneKeySql} AS zone_key
  FROM broadcast_recipients r LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
  WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.status='pending' AND r.send_after <= ${now}
    AND r.outcome_uncertain_at IS NULL ${notOnSql(full)}
  ORDER BY r.send_after, r.id LIMIT ${BATCH}`;
export const nextTimeSql = (accountId: string, broadcastId: string, full: readonly string[] = []) => Prisma.sql`
  SELECT (SELECT r.id FROM broadcast_recipients r WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid
      AND r.status='pending' AND r.send_after IS NULL ORDER BY r.send_after, r.id LIMIT 1) IS NOT NULL AS unplanned,
    (SELECT r.send_after FROM broadcast_recipients r WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid
      AND r.status='pending' AND r.send_after IS NOT NULL AND r.outcome_uncertain_at IS NULL ${notOnSql(full)} ORDER BY r.send_after, r.id LIMIT 1) AS at`;

/** Gives every waiting person without a time theirs; false when the time ran out first (the next pass goes on). Best times are not logged. */
async function giveTimes(accountId: string, broadcastId: string, t: TimedCampaign, { deadline, assertLease }: PassLimits): Promise<boolean> {
  const first = remembered((zone, clock) => firstTime(t.from, clock, zone, t.zone).at);
  let hours: number[] | null = null;
  for (;;) {
    const rows = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; contact: string | null; zone_key: string }[]>(withoutTimeSql(accountId, broadcastId)));
    if (!rows.length) return true;
    if (Date.now() >= deadline) return false;
    const people = rows.map((row) => ({ ...row, zone: zoneOfKey(row.zone_key) ?? t.zone }));
    let best = new Map<string, number>();
    if (t.mode === 'best') {
      hours ??= bestHours(t, await loadActiveSendGuard(accountId));
      // One contact can be on several rows of a CSV.
      const contacts = new Map(people.flatMap((p) => (p.contact ? [[p.contact, p.zone] as const] : [])));
      best = await worker(accountId, (tx) => bestHoursOf(tx, accountId, [...contacts].map(([contact, zone]) => ({ contact, zone })), hours!, new Date()));
    }
    assertLease();
    await worker(accountId, (tx) => saveTimes(tx, accountId, broadcastId, people.map((p) => {
      const hour = p.contact ? best.get(p.contact) : undefined;
      return { id: p.id, at: first(p.zone, hour === undefined ? t.start : hour * 60) };
    })));
  }
}

interface PassLimits { deadline: number; assertLease: () => void; full?: readonly string[] }

/** The people of one pass, earliest time first, at most 1,000; empty when nobody's time has come (or the pass ran out of time). */
export async function dueRecipients(accountId: string, broadcastId: string, t: TimedCampaign, limits: PassLimits): Promise<string[]> {
  if (!(await giveTimes(accountId, broadcastId, t, limits))) return [];
  for (;;) {
    const now = new Date();
    const rows = await worker(accountId, (tx) => tx.$queryRaw<{ id: string; send_after: Date; zone_key: string }[]>(dueSql(accountId, broadcastId, now, limits.full)));
    const opening = remembered((zone, clock) => nextWindowOpening(now, { start: clock, end: t.latest, timeZone: zone }));
    const late: { id: string; at: Date }[] = [];
    const due: string[] = [];
    for (const row of rows) {
      const hours = hoursOf(t, row.send_after, zoneOfKey(row.zone_key) ?? t.zone);
      const at = opening(hours.timeZone, hours.start);
      if (at) late.push({ id: row.id, at });
      else due.push(row.id);
    }
    limits.assertLease();
    // Not reached by the latest hour (a pause, the daily limit, a slow start): the next day at the same local time.
    if (late.length) await worker(accountId, (tx) => saveTimes(tx, accountId, broadcastId, late));
    if (due.length || !rows.length || Date.now() >= limits.deadline) return due;
  }
}

/** Waiting people a pass held back (quiet hours, or their latest hour came while it ran) get a new time, so they do not stand in front of the others. */
export async function moveHeld(accountId: string, broadcastId: string, t: TimedCampaign, held: ReadonlyMap<string, Date>): Promise<void> {
  const guard = await loadActiveSendGuard(accountId);
  await worker(accountId, async (tx) => {
    const rows = await tx.$queryRaw<{ id: string; send_after: Date | null; zone_key: string }[]>`
      SELECT r.id::text AS id, r.send_after, ${zoneKeySql} AS zone_key
      FROM broadcast_recipients r LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.id = ANY(${[...held.keys()]}::uuid[]) AND r.status='pending'`;
    await saveTimes(tx, accountId, broadcastId, rows.map((row) => {
      const hours = hoursOf(t, row.send_after, zoneOfKey(row.zone_key) ?? t.zone);
      const until = held.get(row.id)!;
      let at = nextWindowOpening(until, hours) ?? until;
      // Quiet hours changed since the best time was worked out and now always cover it: the person gets it when they end.
      if (t.mode === 'best' && guard && quietHoldUntil(guard, row.zone_key.padEnd(8, '0'), at) &&
        insideWindow(until, { ...hours, start: Math.min(t.start, BEST_FIRST) })) at = until;
      return { id: row.id, at };
    }));
  });
}

/** When the next waiting person's time comes: 'now' when it has come (or a person has no time yet), null when nobody waits. */
export async function nextTime(accountId: string, broadcastId: string, full: readonly string[] = []): Promise<Date | 'now' | null> {
  const [row] = await worker(accountId, (tx) => tx.$queryRaw<{ unplanned: boolean; at: Date | null }[]>(nextTimeSql(accountId, broadcastId, full)));
  if (row.unplanned) return 'now';
  return row.at && row.at <= new Date() ? 'now' : row.at;
}

/**
 * The one job that goes on with the waiting people at `at`. A job of theirs that is already queued is kept (it may carry the
 * campaign's header file) and only moved earlier. Since when and how often nothing could be sent (`notSending`) is always this pass's.
 */
export async function queueWaiting(accountId: string, broadcastId: string, payload: Record<string, unknown>, jobId: string, at: Date): Promise<void> {
  const held = JSON.stringify(payload.notSending === undefined ? {} : { notSending: payload.notSending });
  const kept = await worker(accountId, (tx) => tx.$executeRaw`UPDATE jobs SET run_at=LEAST(run_at, ${at}), payload=(payload - 'notSending') || ${held}::jsonb, updated_at=now()
    WHERE tenant_id=${accountId}::uuid AND type='broadcast.dispatch' AND status='pending' AND id<>${jobId}::uuid
      AND payload->>'broadcastId'=${broadcastId} AND payload->>'scope' IS DISTINCT FROM 'failed'`);
  if (kept) return;
  // A retry is already applied, and its list of people and numbers is not the waiting ones'.
  const { retryId: _retry, recipientIds: _ids, pendingAfter: _after, allowedNumbers: _allowed, ...rest } = payload;
  void _retry; void _ids; void _after; void _allowed;
  await enqueueJob('broadcast.dispatch', { ...rest, scope: 'pending', throttles: 0 },
    { tenantId: accountId, runAt: at, requeueCompleted: true, dedupeKey: `broadcast:${broadcastId}:next:${jobId}` });
}

/** After a pass: goes on at once when more people are due, else at the next person's time, and the campaign shows that it waits. */
export async function queueNextTime(accountId: string, broadcastId: string, payload: Record<string, unknown>, jobId: string, soonMs = 2_000,
  full: readonly string[] = []): Promise<void> {
  // Only people of a full number are left: the next pass finds that out and waits for the next day.
  const next = await nextTime(accountId, broadcastId, full) ?? (full.length ? 'now' : null);
  if (next === null) return;
  // The job comes first, so a crash in between never leaves the campaign waiting without one.
  await queueWaiting(accountId, broadcastId, payload, jobId, next === 'now' ? new Date(Date.now() + soonMs) : guardWakeAt(next));
  if (next !== 'now') await worker(accountId, (tx) => tx.$executeRaw`
    UPDATE broadcasts SET waiting_until=${next}, waiting_reason='local_time', updated_at=now()
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid AND status='sending'`);
}

/**
 * Tried every hour while nothing can be sent, for a day at least and three failed tries at least (two short disconnects a day apart are
 * not a day without sending); then the campaign pauses and its admins are told.
 */
const RETRY_MS = 3_600_000;
const GIVE_UP_MS = 24 * RETRY_MS;
const GIVE_UP_TRIES = 3;
/** In the job's payload: the first failed try and how many there were, without a send in between. */
interface NotSending { since: number; tries: number }

/**
 * For a campaign with a time per person that is sending while people wait and no job is queued for them: whatever stopped the pass,
 * nobody would look at it for each of them. When somebody's time has come it tries again in an hour, and after a day of failed tries
 * it pauses with its reason. Does nothing for every other campaign, or one that is paused, cancelled or already has its job.
 */
export async function tryAgainLater(accountId: string, broadcastId: string, payload: Record<string, unknown>, jobId: string): Promise<void> {
  // A scheduled one whose start could not be claimed is due as well.
  const open = Prisma.sql`b.account_id=${accountId}::uuid AND b.id=${broadcastId}::uuid AND b.send_time_mode IS NOT NULL
    AND (b.status='sending' OR (b.status='scheduled' AND b.scheduled_at <= ${new Date()}))`;
  const stuck = await worker(accountId, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM broadcasts b WHERE ${open}
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.tenant_id=b.account_id AND j.type='broadcast.dispatch' AND j.status='pending' AND j.id<>${jobId}::uuid
      AND j.payload->>'broadcastId'=${broadcastId} AND j.payload->>'scope' IS DISTINCT FROM 'failed')`);
  if (!stuck.length) return;
  const next = await nextTime(accountId, broadcastId);
  if (next === null) return;
  if (next !== 'now') return queueNextTime(accountId, broadcastId, payload, jobId);
  const before = payload.notSending as NotSending | undefined;
  const notSending: NotSending = { since: before?.since ?? Date.now(), tries: (before?.tries ?? 0) + 1 };
  const until = new Date(Date.now() + RETRY_MS);
  const over = Date.now() - notSending.since >= GIVE_UP_MS && notSending.tries >= GIVE_UP_TRIES;
  // The job comes first, so a crash in between never leaves the campaign without one.
  if (!over) await queueWaiting(accountId, broadcastId, { ...payload, notSending }, jobId, until);
  await worker(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE broadcasts b SET status='sending', waiting_until=${until}, waiting_reason='retry', updated_at=now() WHERE ${open}`;
    if (over) await haltCampaigns(tx, accountId, { broadcastId, reason: 'not_sending' });
  });
}

/** Where the number's daily limit is reached: the first moment of a later day of the workspace at which one of its people may be sent to. */
export async function nextDayTime(accountId: string, broadcastId: string, t: TimedCampaign, left: string[]): Promise<Date> {
  const today = localDay(new Date(), t.zone).split('-').map(Number);
  const tomorrow = new Date(zonedInstant(...nextDate(today), 0, t.zone));
  const groups = await worker(accountId, (tx) => tx.$queryRaw<{ zone_key: string; send_after: Date | null }[]>`
    SELECT DISTINCT ${zoneKeySql} AS zone_key, r.send_after
    FROM broadcast_recipients r LEFT JOIN contacts c ON c.account_id=r.account_id AND c.id=r.contact_id
    WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND (r.status='pending' OR r.id = ANY(${left}::uuid[]))`);
  const times = groups.map((group) => {
    const from = group.send_after && group.send_after > tomorrow ? group.send_after : tomorrow;
    return (nextWindowOpening(from, hoursOf(t, group.send_after, zoneOfKey(group.zone_key) ?? t.zone)) ?? from).getTime();
  });
  return new Date(times.length ? Math.min(...times) : firstTime(tomorrow, t.start, t.zone, t.zone).at);
}
const nextDate = ([y, m, d]: number[]): [number, number, number] => {
  const day = new Date(Date.UTC(y, m - 1, d + 1));
  return [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
};

/** The start of the chosen day in the workspace's zone, so that people further east are reached on that day too; never in the past. */
export function startOfChosenDay(at: Date, workspaceZone: string, now: Date): Date {
  const [y, m, d] = localDay(at, workspaceZone).split('-').map(Number);
  return new Date(Math.max(zonedInstant(y, m, d, 0, workspaceZone), now.getTime()));
}

/** What the wizard says and creation checks. `groups`: how many people per zone key. */
export function previewTimes(groups: { zone_key: string; n: number }[], sendTime: SendTime, from: Date, workspaceZone: string): SendTimePreview {
  const local = sendTime.mode === 'local';
  const clocks = local ? [sendTime.start] : [sendTime.start, ...bestHours(sendTime, null).map((hour) => hour * 60)];
  const first = remembered((zone, clock) => firstTime(from, clock, zone, workspaceZone));
  let unknownZone = 0, nextDay = 0, last = from;
  for (const { zone_key, n } of groups) {
    const known = zoneOfKey(zone_key);
    if (!known) unknownZone += n;
    for (const clock of clocks) {
      const { at, days } = first(known ?? workspaceZone, clock);
      if (local && days > 0) nextDay += n;
      if (at > last) last = at;
    }
  }
  const dayNumber = (at: Date) => Date.parse(`${localDay(at, workspaceZone)}T00:00:00Z`) / 86_400_000;
  return { unknownZone, nextDay: local ? nextDay : null, extraDays: dayNumber(last) - dayNumber(from), lastAt: last.toISOString() };
}
