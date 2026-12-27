/**
 * How long each member was online, away or busy (backlog 315): the lines of member_presence_spans, cut to the days of the range. Time in
 * the app, not working time. Owners and admins see everybody, others only themselves; the table's row rules say the same.
 */
import { Prisma } from '@prisma/client';

import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import type { TenantContext, TenantTransaction } from '@/lib/db/tenant';
import { readPresenceRecording, type PresenceRecording } from '@/lib/presence-recording';
import { AnalyticsInputError } from './queries';
import { localDay, workspaceTimezone, type AnalyticsRange } from './range';

/** Seconds per state; all null when nothing was recorded for the person in the range (which is not "zero hours"). */
export interface AvailabilityTimes { online: number | null; away: number | null; busy: number | null }
export interface AvailabilityPerson extends AvailabilityTimes { userId: string; name: string | null }
/** One local day with at least one line. `first` and `last`: when Bodhinox was first and last open that day. */
export interface AvailabilityDay { day: string; online: number; away: number; busy: number; first: string; last: string }

export interface AvailabilityReport {
  recording: PresenceRecording | null;
  /** There are lines from before `recording.since`: it was off for a while in between, so days can be missing. */
  earlier: boolean;
  /** Without `member`: a row per member the reader may see. */
  people?: AvailabilityPerson[];
  /** With `member`: their days. */
  days?: AvailabilityDay[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const seconds = (from: Prisma.Sql, to: Prisma.Sql, status: string) =>
  Prisma.sql`COALESCE(sum(extract(epoch FROM ${to} - ${from})) FILTER (WHERE l.status=${status}), 0)::float8`;

/** Null: `member` is nobody the reader may see. */
export async function availabilityReport(tx: TenantTransaction, input: {
  accountId: string; userId: string; role: AccountRole; range: Pick<AnalyticsRange, 'from' | 'to' | 'timezone'>; member: string | null;
}): Promise<AvailabilityReport | null> {
  const { range, member } = input;
  if (member !== null && !UUID.test(member)) throw new AnalyticsInputError('Invalid member');
  const everybody = hasMinRole(input.role, 'admin');
  if (member !== null && !everybody && member.toLowerCase() !== input.userId.toLowerCase()) return null;
  const only = member ?? (everybody ? null : input.userId);
  const acc = Prisma.sql`${input.accountId}::uuid`;
  const from = Prisma.sql`${range.from.toISOString()}::timestamptz`, to = Prisma.sql`${range.to.toISOString()}::timestamptz`;
  const who = Prisma.sql`who AS (
    SELECT m.user_id, p.full_name AS name, mp.last_seen_at FROM account_memberships m LEFT JOIN profiles p ON p.user_id=m.user_id
      LEFT JOIN member_presence mp ON mp.account_id=m.account_id AND mp.user_id=m.user_id
    WHERE m.account_id=${acc} ${only ? Prisma.sql`AND m.user_id=${only}::uuid` : Prisma.empty})`;
  // A person's lines never overlap, so of those from before the range only the last one can reach into it: both reads use the index by
  // person and start, however long the history is. An open line ends now, or at the last report once that is 75 seconds old.
  const lines = Prisma.sql`lines AS (
    SELECT w.user_id, l.status, GREATEST(l.started_at, ${from}) AS s, LEAST(l.until, ${to}) AS e
    FROM who w CROSS JOIN LATERAL (
      SELECT r.status, r.started_at, COALESCE(r.ended_at, CASE WHEN w.last_seen_at >= now() - interval '75 seconds' THEN now() ELSE w.last_seen_at END) AS until
      FROM ((SELECT s.status, s.started_at, s.ended_at FROM member_presence_spans s
          WHERE s.account_id=${acc} AND s.user_id=w.user_id AND s.started_at >= ${from} AND s.started_at < ${to})
        UNION ALL (SELECT s.status, s.started_at, s.ended_at FROM member_presence_spans s
          WHERE s.account_id=${acc} AND s.user_id=w.user_id AND s.started_at < ${from} ORDER BY s.started_at DESC LIMIT 1)) r
    ) l WHERE l.until > l.started_at AND l.until > ${from})`;

  const recording = await readPresenceRecording(tx, input.accountId);
  if (!recording) return { recording, earlier: false, ...(member ? { days: [] } : { people: [] }) };
  const [{ earlier }] = await tx.$queryRaw<{ earlier: boolean }[]>(Prisma.sql`WITH ${who} SELECT EXISTS (
    SELECT 1 FROM who w CROSS JOIN LATERAL (SELECT 1 FROM member_presence_spans s
      WHERE s.account_id=${acc} AND s.user_id=w.user_id AND s.started_at < ${recording.since}::timestamptz LIMIT 1) o) AS earlier`);
  if (!member) {
    const [s, e] = [Prisma.sql`l.s`, Prisma.sql`l.e`];
    // Added up first and joined after: joined to the lines themselves, the planner may read all of them again for every member.
    const people = await tx.$queryRaw<AvailabilityPerson[]>(Prisma.sql`WITH ${who}, ${lines}, totals AS MATERIALIZED (
        SELECT l.user_id, ${seconds(s, e, 'online')} AS online, ${seconds(s, e, 'away')} AS away, ${seconds(s, e, 'busy')} AS busy FROM lines l GROUP BY l.user_id)
      SELECT w.user_id::text AS "userId", w.name, t.online, t.away, t.busy FROM who w LEFT JOIN totals t ON t.user_id=w.user_id
      ORDER BY w.name NULLS LAST, w.user_id`);
    return { recording, earlier, people };
  }
  const zone = Prisma.sql`${range.timezone}::text`;
  // Each line with the local days it touches (one, or two over midnight).
  const [s, e] = [Prisma.sql`GREATEST(l.s, d.s)`, Prisma.sql`LEAST(l.e, d.e)`];
  const days = await tx.$queryRaw<(Omit<AvailabilityDay, 'first' | 'last'> & { first: Date; last: Date })[]>(Prisma.sql`WITH ${who}, ${lines}
    SELECT to_char(d.day, 'YYYY-MM-DD') AS day, min(${s}) AS first, max(${e}) AS last, ${seconds(s, e, 'online')} AS online, ${seconds(s, e, 'away')} AS away, ${seconds(s, e, 'busy')} AS busy
    FROM lines l
      CROSS JOIN LATERAL generate_series(date_trunc('day', l.s AT TIME ZONE ${zone}), l.e AT TIME ZONE ${zone}, interval '1 day') g
      CROSS JOIN LATERAL (SELECT g AS day, g AT TIME ZONE ${zone} AS s, (g + interval '1 day') AT TIME ZONE ${zone} AS e) d
    WHERE l.s < d.e AND l.e > d.s GROUP BY d.day ORDER BY d.day`);
  return { recording, earlier, days: days.map((d) => ({ ...d, first: d.first.toISOString(), last: d.last.toISOString() })) };
}

/** Everything kept about the reader, for the note on their profile. */
export interface OwnAvailability { range: { startDay: string; endDay: string; timezone: string }; availability: AvailabilityReport }

/** Whoever is recorded sees their own times, without the plan or the Reports area, also after it was turned off. Null: nothing is recorded of them. */
export async function ownAvailability(tx: TenantTransaction, ctx: TenantContext): Promise<OwnAvailability | null> {
  if (!ctx.userId) return null;
  const [{ first }] = await tx.$queryRaw<{ first: Date | null }[]>`SELECT min(started_at) AS first FROM member_presence_spans
    WHERE account_id=${ctx.accountId}::uuid AND user_id=${ctx.userId}::uuid`;
  if (!first && !(await readPresenceRecording(tx, ctx.accountId))?.enabled) return null;
  const timezone = await workspaceTimezone(tx, ctx.accountId);
  const to = new Date(), range = { from: first ?? to, to, timezone };
  // As a viewer: whatever the reader's role, never anybody else.
  const availability = await availabilityReport(tx, { accountId: ctx.accountId, userId: ctx.userId, role: 'viewer', range, member: ctx.userId });
  return availability && { range: { startDay: localDay(range.from, timezone), endDay: localDay(to, timezone), timezone }, availability };
}
