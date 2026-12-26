// Call reports (v2.0-f): WhatsApp call counts and durations from whatsapp_calls (v2.0-a), for the
// Analytics "Calls" page (/api/analytics/calls) and the downloadable 'call_summary' report kind.
// Both are behind WHATSAPP_CALLING_ENABLED, checked at the route and in the report library.
//
// Counts and durations only: never a phone number, a contact, a conversation, a Meta call id or a
// session description (SDP). contact_id is read only inside the "missed call returned" EXISTS.
//
// Live queries, no rollup table: every query is one pass over a MATERIALIZED scope CTE that is one
// range scan on the v2.0-a indexes (account_id, started_at) / (account_id, whatsapp_config_id,
// started_at); the returned-call check uses (account_id, contact_id, started_at). calls.load.test.ts
// is the proof at 200,000 rows.
//
// Runs in the caller's tenant transaction (RLS) and also names account_id explicitly. A number-limited
// agent or viewer sees only the numbers they are granted (callNumberAccessSql); the worker and owners
// and admins see every number.
//
// Definitions (kept here so the page, the report and v2.0-d agree):
// - incoming = inbound calls; outgoing = outbound calls (by started_at, in the workspace time zone).
// - answered = accepted_at set, or status accepted/completed; for inbound calls (outgoingAnswered for
//   outbound). missed / rejected = inbound calls with that status.
// - answer rate = answered / (answered + missed + rejected); calls still ringing count neither way.
// - talk time = duration_seconds, else ended_at - accepted_at, for answered calls that ended
//   ('completed' or 'failed'); live and 'unknown' calls add nothing.
// - time to answer = accepted_at - started_at for answered inbound calls (average and median).
// - missed call returned = a missed inbound call with a known contact that got an outbound call to the
//   same contact from the same number within MISSED_RETURN_WINDOW_MINUTES after it ended (the call back
//   need not be answered, but Meta must have placed it: a refused or unclear dial, closed by us
//   with ended_by NULL, does not count). A message reply does not count.

import { Prisma } from '@prisma/client';

import type { TenantTransaction } from '@/lib/db/tenant';
import { SESSION_ROLE_SQL } from '@/lib/inbox/inbox-scope';
import { memberFiguresVisible } from './member-figures';
import { AnalyticsInputError } from './queries';
import { bucketKeys, type AnalyticsRange } from './range';

export const MISSED_RETURN_WINDOW_MINUTES = 60;
/** Rows in the per-teammate and per-number tables. */
export const CALL_AGENT_LIMIT = 200;
export const CALL_NUMBER_LIMIT = 50;

export interface CallTotals {
  incoming: number;
  answered: number;
  missed: number;
  rejected: number;
  outgoing: number;
  outgoingAnswered: number;
  answerRate: number | null;
  talkSeconds: number;
  avgTalkSeconds: number | null;
  ringAvgSeconds: number | null;
  ringMedianSeconds: number | null;
  missedReturned: number;
}
export interface CallSeriesPoint { key: string; incoming: number; answered: number; missed: number; outgoing: number }
export interface CallAgentRow { userId: string | null; name: string | null; answered: number; talkSeconds: number; avgTalkSeconds: number | null }
export interface CallNumberRow {
  id: string;
  label: string | null;
  incoming: number;
  answered: number;
  missed: number;
  rejected: number;
  outgoing: number;
  talkSeconds: number;
  answerRate: number | null;
}
export interface CallReport {
  totals: CallTotals;
  previous: CallTotals;
  series: CallSeriesPoint[];
  byHour: { incoming: number[]; missed: number[] };
  byWeekday: { incoming: number[]; missed: number[] };
  /** Incoming calls by local [weekday 0=Monday .. 6][hour 0..23]. */
  byWeekHour: { incoming: number[][]; missed: number[][] };
  agents: CallAgentRow[];
  numbers: CallNumberRow[];
}
export interface CallFilters { whatsappConfigId?: string | null }
export interface CallSummaryRow {
  day: string;
  numberId: string;
  number: string | null;
  incoming: number;
  answered: number;
  missed: number;
  rejected: number;
  outgoing: number;
  outgoingAnswered: number;
  talkSeconds: number;
  avgTalkSeconds: number | null;
  avgRingSeconds: number | null;
  missedReturned: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALIAS = /^[a-z_][a-z0-9_]*$/;

function assertAlias(alias: string): void {
  if (!ALIAS.test(alias)) throw new Error('Invalid SQL alias');
}

/** Answered share of answered + missed + rejected; null when there is none (ringing calls are not counted). */
export function answerRate(answered: number, missed: number, rejected: number): number | null {
  const whole = answered + missed + rejected;
  return whole > 0 ? answered / whole : null;
}

/** Zero-fills a series to every bucket of the range, in bucket order. */
export function fillSeries(rows: CallSeriesPoint[], range: Pick<AnalyticsRange, 'startDay' | 'endDay' | 'bucket'>): CallSeriesPoint[] {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return bucketKeys(range).map((key) => byKey.get(key) ?? { key, incoming: 0, answered: 0, missed: 0, outgoing: 0 });
}

/**
 * SQL boolean: the member may see calls on the number of call row `alias` (same rule as channelAccessSql
 * in src/lib/inbox/inbox-scope.ts; whatsapp_calls has no channel column). Owners, admins and the worker
 * are never limited; an agent or viewer without a scope row sees every number.
 */
export function callNumberAccessSql(alias: string): string {
  assertAlias(alias);
  return `(${SESSION_ROLE_SQL} NOT IN ('agent','viewer')
    OR NOT EXISTS (SELECT 1 FROM member_channel_scopes s WHERE s.account_id = ${alias}.account_id AND s.user_id = app_user_id())
    OR EXISTS (SELECT 1 FROM member_channel_grants g WHERE g.account_id = ${alias}.account_id AND g.user_id = app_user_id()
      AND g.whatsapp_config_id = ${alias}.whatsapp_config_id))`;
}

/** SQL boolean: call row `alias` is a missed inbound call returned by a call back within the window. */
export function missedReturnedSql(alias: string): string {
  assertAlias(alias);
  // The window's ends are computed in their own one-row subquery (OFFSET 0 keeps it from being
  // flattened) so that, under RLS, both bounds stay plain comparisons the planner may use in the
  // (account_id, contact_id, started_at) index scan instead of filtering every call of the contact.
  return `(${alias}.direction = 'inbound' AND ${alias}.status = 'missed' AND ${alias}.contact_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM (SELECT COALESCE(${alias}.ended_at, ${alias}.started_at) AS after_at,
        COALESCE(${alias}.ended_at, ${alias}.started_at) + interval '${MISSED_RETURN_WINDOW_MINUTES} minutes' AS until_at OFFSET 0) w
      JOIN whatsapp_calls rc ON rc.started_at > w.after_at AND rc.started_at <= w.until_at
      WHERE rc.account_id = ${alias}.account_id AND rc.contact_id = ${alias}.contact_id
        AND rc.whatsapp_config_id = ${alias}.whatsapp_config_id AND rc.direction = 'outbound'
        AND NOT (rc.status IN ('failed', 'unknown') AND rc.ended_by IS NULL)))`;
}

function assertFilters(filters: CallFilters): void {
  if (filters.whatsappConfigId != null && !UUID.test(filters.whatsappConfigId)) throw new AnalyticsInputError('Invalid number');
}

const ANSWERED = `(c.accepted_at IS NOT NULL OR c.status IN ('accepted','completed'))`;

/**
 * JIT off for the rest of this transaction only. The per-row access and returned-call subplans make the
 * planner's estimate large enough to trigger full JIT compilation, which took longer than the query
 * itself (about 380 ms of 480 ms for 30 days at 200,000 calls; calls.load.test.ts).
 */
export async function withoutJit(tx: TenantTransaction): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT set_config('jit', 'off', true)`);
}

/**
 * CTE `scope`: one row per call in the range the member may see, with the derived flags. Selects no
 * contact, conversation, Meta id or SDP column.
 */
function scopeCte(accountId: string, range: AnalyticsRange, filters: CallFilters): Prisma.Sql {
  return Prisma.sql`scope AS MATERIALIZED (
    SELECT c.whatsapp_config_id, c.direction, c.status, c.answered_by,
      (c.started_at AT TIME ZONE ${range.timezone}) AS local,
      ${Prisma.raw(ANSWERED)} AS answered,
      CASE WHEN c.accepted_at IS NOT NULL AND c.status IN ('completed','failed')
        THEN COALESCE(c.duration_seconds, GREATEST(0, EXTRACT(EPOCH FROM c.ended_at - c.accepted_at)))::int END AS talk,
      CASE WHEN c.direction='inbound' AND c.accepted_at IS NOT NULL
        THEN GREATEST(0, EXTRACT(EPOCH FROM c.accepted_at - c.started_at)) END AS ring,
      ${Prisma.raw(missedReturnedSql('c'))} AS returned
    FROM whatsapp_calls c
    WHERE c.account_id=${accountId}::uuid
      AND c.started_at >= ${range.from.toISOString()}::timestamptz AND c.started_at < ${range.to.toISOString()}::timestamptz
      ${filters.whatsappConfigId ? Prisma.sql`AND c.whatsapp_config_id=${filters.whatsappConfigId}::uuid` : Prisma.empty}
      AND ${Prisma.raw(callNumberAccessSql('c'))}
  )`;
}

const COUNTS = Prisma.raw(`
  count(*) FILTER (WHERE direction='inbound')::int AS incoming,
  count(*) FILTER (WHERE direction='inbound' AND answered)::int AS answered,
  count(*) FILTER (WHERE direction='inbound' AND status='missed')::int AS missed,
  count(*) FILTER (WHERE direction='inbound' AND status='rejected')::int AS rejected,
  count(*) FILTER (WHERE direction='outbound')::int AS outgoing,
  count(*) FILTER (WHERE direction='outbound' AND answered)::int AS "outgoingAnswered",
  COALESCE(sum(talk), 0)::bigint AS "talkSeconds",
  round(avg(talk))::int AS "avgTalkSeconds",
  round(avg(ring) FILTER (WHERE direction='inbound' AND answered))::int AS "ringAvgSeconds",
  count(*) FILTER (WHERE returned)::int AS "missedReturned"`);

type TotalsRow = Omit<CallTotals, 'answerRate' | 'talkSeconds'> & { talkSeconds: number | bigint | string };

function toTotals(row: TotalsRow | undefined): CallTotals {
  const r = row ?? { incoming: 0, answered: 0, missed: 0, rejected: 0, outgoing: 0, outgoingAnswered: 0, talkSeconds: 0,
    avgTalkSeconds: null, ringAvgSeconds: null, ringMedianSeconds: null, missedReturned: 0 };
  return {
    incoming: r.incoming, answered: r.answered, missed: r.missed, rejected: r.rejected,
    outgoing: r.outgoing, outgoingAnswered: r.outgoingAnswered,
    answerRate: answerRate(r.answered, r.missed, r.rejected),
    talkSeconds: Number(r.talkSeconds), avgTalkSeconds: r.avgTalkSeconds,
    ringAvgSeconds: r.ringAvgSeconds, ringMedianSeconds: r.ringMedianSeconds, missedReturned: r.missedReturned,
  };
}

/** Workspace totals for the range (one pass over the scope). */
export async function callTotals(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  filters: CallFilters = {}): Promise<CallTotals> {
  assertFilters(filters);
  await withoutJit(tx);
  const rows = await tx.$queryRaw<TotalsRow[]>(Prisma.sql`
    WITH ${scopeCte(accountId, range, filters)}
    SELECT ${COUNTS},
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY ring) FILTER (WHERE direction='inbound' AND answered))::numeric)::int
        AS "ringMedianSeconds"
    FROM scope`);
  return toTotals(rows[0]);
}

interface BreakdownJson {
  series: CallSeriesPoint[] | null;
  hours: { slot: number; incoming: number; missed: number }[] | null;
  weekdays: { slot: number; incoming: number; missed: number }[] | null;
  agents: CallAgentRow[] | null;
  numbers: Omit<CallNumberRow, 'answerRate'>[] | null;
  grid: { d: number; h: number; incoming: number; missed: number }[] | null;
}

function slots(n: number, rows: { slot: number; incoming: number; missed: number }[] | null) {
  const incoming = Array<number>(n).fill(0);
  const missed = Array<number>(n).fill(0);
  for (const r of rows ?? []) {
    if (r.slot >= 0 && r.slot < n) {
      incoming[r.slot] = r.incoming;
      missed[r.slot] = r.missed;
    }
  }
  return { incoming, missed };
}

function weekHourSlots(rows: BreakdownJson['grid']): CallReport['byWeekHour'] {
  const incoming = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  const missed = Array.from({ length: 7 }, () => Array<number>(24).fill(0));
  for (const r of rows ?? []) {
    incoming[r.d][r.h] = r.incoming;
    missed[r.d][r.h] = r.missed;
  }
  return { incoming, missed };
}

/**
 * The Calls page: totals for the range and the previous one, the series, hour and weekday, teammates and
 * numbers. `agents: false` skips the per-teammate breakdown (returned empty): it is an advanced_reports
 * figure, like the Team tab, and v3.2-b: it names only the members whose figures the reader may see.
 */
export async function callReport(tx: TenantTransaction, accountId: string, range: AnalyticsRange, previous: AnalyticsRange,
  filters: CallFilters = {}, options: { agents?: boolean } = {}): Promise<CallReport> {
  assertFilters(filters);
  if (range.bucket !== 'day' && range.bucket !== 'week') throw new AnalyticsInputError('Invalid bucket');
  const totals = await callTotals(tx, accountId, range, filters);
  const prev = await callTotals(tx, accountId, previous, filters);
  const rows = await tx.$queryRaw<{ data: BreakdownJson }[]>(Prisma.sql`
    WITH ${scopeCte(accountId, range, filters)}
    SELECT json_build_object(
      'series', (SELECT json_agg(x ORDER BY x.key) FROM (
        SELECT to_char(date_trunc(${range.bucket}::text, local), 'YYYY-MM-DD') AS key,
          count(*) FILTER (WHERE direction='inbound')::int AS incoming,
          count(*) FILTER (WHERE direction='inbound' AND answered)::int AS answered,
          count(*) FILTER (WHERE direction='inbound' AND status='missed')::int AS missed,
          count(*) FILTER (WHERE direction='outbound')::int AS outgoing
        FROM scope GROUP BY 1) x),
      'hours', (SELECT json_agg(x) FROM (
        SELECT EXTRACT(HOUR FROM local)::int AS slot, count(*)::int AS incoming,
          count(*) FILTER (WHERE status='missed')::int AS missed
        FROM scope WHERE direction='inbound' GROUP BY 1) x),
      'weekdays', (SELECT json_agg(x) FROM (
        SELECT (EXTRACT(ISODOW FROM local)::int - 1) AS slot, count(*)::int AS incoming,
          count(*) FILTER (WHERE status='missed')::int AS missed
        FROM scope WHERE direction='inbound' GROUP BY 1) x),
      'grid', (SELECT json_agg(x) FROM (
        SELECT (EXTRACT(ISODOW FROM local)::int - 1) AS d, EXTRACT(HOUR FROM local)::int AS h,
          count(*)::int AS incoming, count(*) FILTER (WHERE status='missed')::int AS missed
        FROM scope WHERE direction='inbound' GROUP BY 1, 2) x),
      'agents', ${options.agents === false ? Prisma.sql`NULL::json` : Prisma.sql`(SELECT json_agg(x ORDER BY x.answered DESC, x.name NULLS LAST, x."userId" NULLS LAST) FROM (
        SELECT a.answered_by::text AS "userId",
          (SELECT p.full_name FROM profiles p WHERE p.user_id=a.answered_by LIMIT 1) AS name,
          count(*)::int AS answered, COALESCE(sum(a.talk), 0)::bigint AS "talkSeconds", round(avg(a.talk))::int AS "avgTalkSeconds"
        FROM scope a WHERE a.answered AND ${memberFiguresVisible('a.answered_by')} GROUP BY a.answered_by
        ORDER BY count(*) DESC, a.answered_by NULLS LAST LIMIT ${CALL_AGENT_LIMIT}) x)`},
      'numbers', (SELECT json_agg(x ORDER BY x.incoming + x.outgoing DESC, x.label NULLS LAST, x.id) FROM (
        SELECT n.whatsapp_config_id::text AS id, w.display_name AS label,
          count(*) FILTER (WHERE n.direction='inbound')::int AS incoming,
          count(*) FILTER (WHERE n.direction='inbound' AND n.answered)::int AS answered,
          count(*) FILTER (WHERE n.direction='inbound' AND n.status='missed')::int AS missed,
          count(*) FILTER (WHERE n.direction='inbound' AND n.status='rejected')::int AS rejected,
          count(*) FILTER (WHERE n.direction='outbound')::int AS outgoing,
          COALESCE(sum(n.talk), 0)::bigint AS "talkSeconds"
        FROM scope n LEFT JOIN whatsapp_config w ON w.account_id=${accountId}::uuid AND w.id=n.whatsapp_config_id
        GROUP BY n.whatsapp_config_id, w.display_name
        ORDER BY count(*) DESC, n.whatsapp_config_id LIMIT ${CALL_NUMBER_LIMIT}) x)
    ) AS data`);
  const data: BreakdownJson = rows[0]?.data ?? { series: null, hours: null, weekdays: null, agents: null, numbers: null, grid: null };
  return {
    totals,
    previous: prev,
    series: fillSeries(data.series ?? [], range),
    byHour: slots(24, data.hours),
    byWeekday: slots(7, data.weekdays),
    byWeekHour: weekHourSlots(data.grid),
    agents: (data.agents ?? []).map((a) => ({ ...a, talkSeconds: Number(a.talkSeconds) })),
    numbers: (data.numbers ?? []).map((n) => ({ ...n, talkSeconds: Number(n.talkSeconds),
      answerRate: answerRate(n.answered, n.missed, n.rejected) })),
  };
}

/**
 * The 'call_summary' report: one row per local day and number with any call, every number (the worker
 * runs it unlimited). `limit` is the caller's row cap plus one (reports.ts passes MAX_REPORT_ROWS + 1;
 * taken as a parameter so this file does not import reports.ts).
 */
export async function callSummaryRows(tx: TenantTransaction, accountId: string, range: AnalyticsRange,
  limit: number): Promise<CallSummaryRow[]> {
  await withoutJit(tx);
  const rows = await tx.$queryRaw<(Omit<CallSummaryRow, 'talkSeconds'> & { talkSeconds: number | bigint })[]>(Prisma.sql`
    WITH ${scopeCte(accountId, range, {})}
    SELECT to_char(s.local, 'YYYY-MM-DD') AS day, s.whatsapp_config_id::text AS "numberId", w.display_name AS number,
      count(*) FILTER (WHERE s.direction='inbound')::int AS incoming,
      count(*) FILTER (WHERE s.direction='inbound' AND s.answered)::int AS answered,
      count(*) FILTER (WHERE s.direction='inbound' AND s.status='missed')::int AS missed,
      count(*) FILTER (WHERE s.direction='inbound' AND s.status='rejected')::int AS rejected,
      count(*) FILTER (WHERE s.direction='outbound')::int AS outgoing,
      count(*) FILTER (WHERE s.direction='outbound' AND s.answered)::int AS "outgoingAnswered",
      COALESCE(sum(s.talk), 0)::bigint AS "talkSeconds",
      round(avg(s.talk))::int AS "avgTalkSeconds",
      round(avg(s.ring) FILTER (WHERE s.direction='inbound' AND s.answered))::int AS "avgRingSeconds",
      count(*) FILTER (WHERE s.returned)::int AS "missedReturned"
    FROM scope s LEFT JOIN whatsapp_config w ON w.account_id=${accountId}::uuid AND w.id=s.whatsapp_config_id
    GROUP BY 1, 2, 3
    ORDER BY day, "numberId"
    LIMIT ${limit}`);
  return rows.map((r) => ({ ...r, talkSeconds: Number(r.talkSeconds) }));
}
