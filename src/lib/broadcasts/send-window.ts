// ============================================================
// Quiet hours for campaigns (batch 7). A campaign may carry a send window:
// start and end as minutes after local midnight in an IANA time zone (the
// workspace's when the campaign was created). start > end spans midnight
// (22:00–06:00). Outside the window the dispatcher does not send: the pass
// stops and one job is queued for the moment the window opens, so nothing
// busy-loops. The maths is pure and DST-safe; unit-tested.
// ============================================================

import { workspaceTimezone } from '@/lib/analytics/range';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { enqueueJob } from '@/lib/jobs/queue';

export interface SendWindow {
  /** Minutes after local midnight, 0–1439. */
  start: number;
  end: number;
  timeZone: string;
}

const DAY_MINUTES = 1440;

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** "09:00" → 540; null when malformed. */
export function parseClock(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/** 540 → "09:00". */
export function formatClock(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function zonedParts(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute'), s: get('second') };
}

/** Offset of the zone from UTC at an instant, in ms (east positive). */
function offsetAt(instant: number, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(instant / 1000) * 1000;
}

/** The UTC instant of a local wall-clock time. A time skipped by a DST jump resolves to after the jump, one that comes twice to one of them. */
export function zonedInstant(y: number, m: number, d: number, minutes: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  const first = guess - offsetAt(guess, timeZone);
  const instant = guess - offsetAt(first, timeZone);
  // A skipped time fits neither offset; the later of the two is after the jump (west of UTC the last one is before it).
  return offsetAt(instant, timeZone) === guess - instant ? instant : Math.max(first, instant);
}

/** Local minutes after midnight (with seconds as a fraction). */
function localMinutes(instant: number, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  return p.h * 60 + p.min + p.s / 60;
}

/** Whole minutes after midnight in a zone. */
export const localClock = (at: Date, timeZone: string): number => Math.floor(localMinutes(at.getTime(), timeZone));

export function insideWindow(now: Date, window: SendWindow): boolean {
  const m = localMinutes(now.getTime(), window.timeZone);
  return window.start < window.end
    ? m >= window.start && m < window.end
    : m >= window.start || m < window.end;
}

/**
 * When the window next opens, or null when `now` is inside it. Outside a window
 * the next opening is later today when the local time is before `start`, else
 * tomorrow (this holds for midnight-spanning windows too).
 */
export function nextWindowOpening(now: Date, window: SendWindow): Date | null {
  if (insideWindow(now, window)) return null;
  const p = zonedParts(now.getTime(), window.timeZone);
  const m = p.h * 60 + p.min + p.s / 60;
  const dayOffset = m < window.start ? 0 : 1;
  // Date.UTC normalises day overflow (31 + 1 → next month).
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d + dayOffset));
  const opening = zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), window.start, window.timeZone);
  // Never earlier than a second from now, so a requeue cannot spin.
  return new Date(Math.max(opening, now.getTime() + 1000));
}

/** The calendar day of an instant in a zone, as YYYY-MM-DD. */
export function localDay(at: Date, timeZone: string): string {
  const p = zonedParts(at.getTime(), timeZone);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

/** The hours in which a campaign without a window of its own goes on after it waited for the next day (backlog 79). */
const NEXT_DAY_HOURS = { start: 9 * 60, end: 21 * 60 };

/** When a campaign goes on the next day of `timeZone`: at the start of its window, or 09:00 when it has none. */
export function nextDayStart(now: Date, timeZone: string, window: SendWindow | null): Date {
  const { start, timeZone: zone } = window ?? { ...NEXT_DAY_HOURS, timeZone };
  const today = localDay(now, timeZone);
  const p = zonedParts(now.getTime(), zone);
  // The window may be in another zone, so its day can begin before or after the workspace's.
  for (let offset = 0; ; offset++) {
    const day = new Date(Date.UTC(p.y, p.m - 1, p.d + offset));
    const at = new Date(zonedInstant(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), start, zone));
    if (localDay(at, timeZone) > today) return at;
  }
}

/** A window from stored columns; null when the campaign has none (or a stored zone is no longer valid). */
export function windowFromRow(row: { send_window_start: number | null; send_window_end: number | null; send_window_time_zone: string | null }): SendWindow | null {
  if (row.send_window_start === null || row.send_window_end === null || !row.send_window_time_zone) return null;
  if (row.send_window_start === row.send_window_end || !isValidTimeZone(row.send_window_time_zone)) return null;
  return { start: row.send_window_start, end: row.send_window_end, timeZone: row.send_window_time_zone };
}

/** Validates a window from the wizard; returns an error message or null. */
export function sendWindowError(start: number, end: number): string | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < 0 || start >= DAY_MINUTES || end >= DAY_MINUTES)
    return 'Choose a valid send window';
  if (start === end) return 'The send window must start and end at different times';
  return null;
}

/**
 * Read by the dispatcher: the time a campaign's window next opens, or null when
 * it has no window or is inside it now. A campaign that waits for the next day
 * (waiting_until, lib/broadcasts/daily-limit) waits until then, whichever job asks;
 * when that job runs late, it goes on only in its window, or by day when it has none. A campaign with a time per person
 * (send_time_mode, lib/broadcasts/local-time) has neither: each person's own hours decide, and a job that comes early finds nobody.
 * `retry`: a "Retry failed" pass. With several numbers (backlog 74) it does not wait for the full ones while one of its own has room;
 * it holds the people of a full one itself.
 */
export async function broadcastWindowWait(accountId: string, broadcastId: string, now = new Date(), retry?: { allowed?: readonly string[] }): Promise<Date | null> {
  const rows = await withTenant({ accountId, role: 'owner' }, (tx) => tx.$queryRaw<{
    send_window_start: number | null; send_window_end: number | null; send_window_time_zone: string | null; waiting_until: Date | null;
    waiting_reason: string | null; send_time_mode: string | null; number_mode: string | null;
  }[]>`SELECT send_window_start, send_window_end, send_window_time_zone, waiting_until, waiting_reason, send_time_mode, number_mode FROM broadcasts
    WHERE account_id=${accountId}::uuid AND id=${broadcastId}::uuid`, getWorkerPrisma());
  const waiting = rows[0]?.waiting_until;
  const waits = !!waiting && waiting > now && rows[0].waiting_reason !== 'local_time' && rows[0].waiting_reason !== 'retry';
  // Loaded here: daily-limit uses this file.
  if (waits && !(retry && rows[0].number_mode && await (await import('./daily-limit')).retryHasRoom(accountId, broadcastId, retry.allowed))) return waiting;
  let window = rows[0] ? windowFromRow(rows[0]) : null;
  // Not for 'retry' (an Instagram campaign whose account was limited, backlog 262): until the morning its people's 24 hours could end.
  if (waiting && !waits && !window && !rows[0].send_time_mode && rows[0].waiting_reason !== 'retry')
    window = { ...NEXT_DAY_HOURS, timeZone: await withTenant({ accountId, role: 'owner' }, (tx) => workspaceTimezone(tx, accountId), getWorkerPrisma()) };
  return window ? nextWindowOpening(now, window) : null;
}

/**
 * Called by the dispatcher before a pass and after a pass stopped: outside the
 * campaign's window, queue this same pass for the moment the window opens and
 * return true (the caller then sends nothing). One job replaces one job, so
 * waiting never multiplies passes; the delivery lock still serialises them.
 */
export async function requeueForSendWindow(accountId: string, broadcastId: string, payload: Record<string, unknown>, jobId: string, now = new Date()): Promise<boolean> {
  const opensAt = await broadcastWindowWait(accountId, broadcastId, now, payload.scope === 'failed'
    ? { allowed: Array.isArray(payload.allowedNumbers) ? payload.allowedNumbers.map(String) : undefined } : undefined);
  if (!opensAt) return false;
  await enqueueJob('broadcast.dispatch', payload, {
    tenantId: accountId,
    runAt: opensAt,
    // Resume runs the campaign's first job row again, with the same id: the finished follow-up job of its earlier run has this key.
    requeueCompleted: true,
    dedupeKey: `broadcast:${broadcastId}:window:${jobId}`,
  });
  return true;
}
