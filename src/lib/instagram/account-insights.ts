// v2.4-h: the daily Instagram account insights sync (behind IG_INSIGHTS_ENABLED).
//
// scheduleInstagramInsights runs on every worker tick (handlers.ts scheduleWork) and acts at most once an hour per
// process, like the token sweep: one instagram.insights_sync job per workspace listed by
// crm_instagram_accounts_for_sweep(), deduped per workspace per UTC day. runInsightsSync reads, for each active
// account, the total followers (followers_count), reach and new follows for the last 3 complete days, and the
// audience by age, gender and city (Meta shows these from 100 followers), and stores them in
// instagram_insights_daily. Read-only toward Meta (no send, so no outbound intent); a retry is safe.
//
// Each Meta call is caught on its own: an invalid token skips the account (the token sweep owns its health), a
// missing permission marks today's row no_permission and skips the rest (figures already read are still stored), code
// 100 or an empty set stores null for that figure, a throttle rethrows so the job retries, anything else logs the error
// name only. Once an insights call has succeeded the permission is proven, so a later code 10/200 on a demographics
// call (Meta's "not enough followers" refusal, e.g. subcode 2108006) is a null figure, not a missing permission. Meta's own shapes
// are parsed defensively: an unknown shape is null, never an exception. No token, username or figure is logged.
import { Prisma } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { instagramInsightsEnabled } from './config';
import { asWorker, readToken } from './connection';
import { getAccountInsights, getFollowersCount, isMetaThrottle, isMetaTokenInvalid, onConnection } from './graph';
import { INSTAGRAM_INSIGHTS_SYNC_JOB } from './jobs';

export { INSTAGRAM_INSIGHTS_SYNC_JOB };

const SCHEDULE_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/** Complete days re-read each run (Meta's figures can be up to 48 hours late). */
const SERIES_DAYS = 3;
/** Meta returns at most 45 entries per breakdown. */
const BREAKDOWN_MAX = 45;
const KEY_MAX = 64;
export const AUDIENCE_BREAKDOWNS = ['age', 'gender', 'city'] as const;
export type AudienceBreakdown = (typeof AUDIENCE_BREAKDOWNS)[number];

let lastSchedule = Number.NEGATIVE_INFINITY;
let missingFunctionLogged = false;

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const todayStart = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS;
const safeCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

// ---------------------------------------------------------------- parsers (pure)

export interface DailyFigures { reach?: number; newFollowers?: number }

/** Meta's end_time (e.g. 2026-12-18T08:00:00+0000) as the UTC day the value is for: date(end_time) - 1 day. */
function seriesDay(endTime: unknown): string | null {
  if (typeof endTime !== 'string' || endTime.length > 40) return null;
  const ms = Date.parse(endTime.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? utcDay(todayStart(ms) - DAY_MS) : null;
}

/** reach and follower_count (period=day, time_series) by day. A value that is not a non-negative integer is dropped. */
export function parseDailySeries(data: unknown): Map<string, DailyFigures> {
  const days = new Map<string, DailyFigures>();
  if (!Array.isArray(data)) return days;
  for (const item of data) {
    const metric = record(item);
    const field = metric?.name === 'reach' ? 'reach' : metric?.name === 'follower_count' ? 'newFollowers' : null;
    if (!metric || !field || !Array.isArray(metric.values)) continue;
    for (const point of metric.values) {
      const row = record(point);
      const day = seriesDay(row?.end_time);
      const value = safeCount(row?.value);
      if (!day || value === null) continue;
      days.set(day, { ...days.get(day), [field]: value });
    }
  }
  return days;
}

export interface BreakdownEntry { k: string; v: number }

/** One follower_demographics breakdown (total_value), at most 45 entries; null for an unknown shape or no entries. */
export function parseBreakdown(data: unknown): BreakdownEntry[] | null {
  if (!Array.isArray(data)) return null;
  const metric = data.map(record).find((item) => item?.name === 'follower_demographics');
  const breakdowns = record(metric?.total_value)?.breakdowns;
  const results = Array.isArray(breakdowns) ? record(breakdowns[0])?.results : undefined;
  if (!Array.isArray(results)) return null;
  const entries: BreakdownEntry[] = [];
  for (const result of results) {
    const row = record(result);
    const raw = Array.isArray(row?.dimension_values) ? row.dimension_values[0] : undefined;
    const k = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, KEY_MAX) : '';
    const v = safeCount(row?.value);
    if (!k || v === null) continue;
    entries.push({ k, v });
    if (entries.length === BREAKDOWN_MAX) break;
  }
  return entries.length > 0 ? entries : null;
}

export type InsightsErrorKind = 'token' | 'permission' | 'unsupported' | 'throttle' | 'other';

/** How a failed insights call is handled (see the header). */
export function classifyInsightsError(error: unknown): InsightsErrorKind {
  if (isMetaTokenInvalid(error)) return 'token';
  // 80002 is Instagram's own rate limit (Meta's Instagram Platform rate-limiting reference).
  if (isMetaThrottle(error) || (error instanceof MetaApiError && error.code === 80002)) return 'throttle';
  const code = error instanceof MetaApiError ? error.code : null;
  // Code 10 with subcode 2108006: the account is too small for this figure (permission is present).
  if (code === 10 && error instanceof MetaApiError && error.subcode === 2108006) return 'unsupported';
  if (code === 10 || code === 200) return 'permission';
  if (code === 100) return 'unsupported';
  return 'other';
}

// ---------------------------------------------------------------- scheduling

/** Queues today's sync per workspace with a live Instagram account; 0 while the switch is off. */
export async function scheduleInstagramInsights(now: number = Date.now(), force = false): Promise<number> {
  if (!instagramInsightsEnabled()) return 0;
  if (!force && now - lastSchedule < SCHEDULE_INTERVAL_MS) return 0;
  lastSchedule = now;
  let accounts: { account_id: string }[];
  try {
    accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text AS account_id FROM crm_instagram_accounts_for_sweep()`;
  } catch (error) {
    if (/crm_instagram_accounts_for_sweep|42883/.test(error instanceof Error ? error.message : '')) {
      if (!missingFunctionLogged) console.error('[instagram] insights sweep function missing');
      missingFunctionLogged = true;
      return 0;
    }
    throw error;
  }
  const day = utcDay(now);
  for (const { account_id } of accounts) {
    await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${INSTAGRAM_INSIGHTS_SYNC_JOB},${account_id}::uuid,'{}'::jsonb,${`iginsights:${account_id}:${day}`},2)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
  return accounts.length;
}

/** Test hook. */
export function resetInstagramInsightsScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

// ---------------------------------------------------------------- the job

interface InsightsAccountRow { id: string; ig_user_id: string; connection_kind: string | null; access_token_enc: string | null }

interface DayRow {
  day: string;
  status: 'ok' | 'no_permission';
  followersTotal: number | null;
  newFollowers: number | null;
  reach: number | null;
  audience: Partial<Record<AudienceBreakdown, BreakdownEntry[]>> | null;
}

type Outcome<T> = { value: T | null } | { stop: 'token' | 'permission' };

/** One Meta call: a value (null when Meta gave nothing usable), or why the account stops. A throttle rethrows. */
async function attempt<T>(run: () => Promise<T>, permissionProven = false): Promise<Outcome<T>> {
  try {
    return { value: await run() };
  } catch (error) {
    const kind = classifyInsightsError(error);
    if (kind === 'throttle') throw error;
    if (kind === 'token' || (kind === 'permission' && !permissionProven)) return { stop: kind };
    if (kind === 'permission') return { value: null };
    if (kind === 'other') console.error('[instagram] insights call failed', error instanceof Error ? error.name : 'unknown');
    return { value: null };
  }
}

/** Reads one account's figures; null when the token is invalid (nothing is written). */
async function collect(row: InsightsAccountRow, token: string, now: number): Promise<DayRow[] | null> {
  const start = todayStart(now);
  const today = utcDay(start);
  const kind = row.connection_kind;
  const id = row.ig_user_id;
  const rows = new Map<string, DayRow>();
  const at = (day: string): DayRow => {
    let found = rows.get(day);
    if (!found) rows.set(day, found = { day, status: 'ok', followersTotal: null, newFollowers: null, reach: null, audience: null });
    return found;
  };
  const stopped = (outcome: Outcome<unknown>): 'token' | 'permission' | null => ('stop' in outcome ? outcome.stop : null);
  // Today's row is marked; the figures already read (earlier days' reach and new followers) are still stored.
  const noPermission = () => {
    at(today).status = 'no_permission';
    return [...rows.values()];
  };

  const followers = await attempt(() => onConnection(kind, () => getFollowersCount(id, token)));
  if (stopped(followers) === 'token') return null;
  if (stopped(followers) === 'permission') return noPermission();
  if ('value' in followers && followers.value !== null) at(today).followersTotal = followers.value;

  const since = (start - SERIES_DAYS * DAY_MS) / 1000;
  const until = start / 1000;
  const series = await attempt(() => onConnection(kind, () => getAccountInsights(id, token, { metrics: ['reach', 'follower_count'], period: 'day', metricType: 'time_series', since, until })));
  if (stopped(series) === 'token') return null;
  if (stopped(series) === 'permission') return noPermission();
  const window = new Set(Array.from({ length: SERIES_DAYS }, (_, i) => utcDay(start - (i + 1) * DAY_MS)));
  // A successful insights call proves the grant includes the insights permission.
  const permissionProven = 'value' in series && series.value !== null;
  if ('value' in series) for (const [day, figures] of parseDailySeries(series.value)) {
    if (!window.has(day)) continue;
    if (figures.reach !== undefined) at(day).reach = figures.reach;
    if (figures.newFollowers !== undefined) at(day).newFollowers = figures.newFollowers;
  }

  for (const breakdown of AUDIENCE_BREAKDOWNS) {
    const result = await attempt(() => onConnection(kind, () => getAccountInsights(id, token, { metrics: ['follower_demographics'], period: 'lifetime', metricType: 'total_value', timeframe: 'this_month', breakdown })), permissionProven);
    if (stopped(result) === 'token') return null;
    if (stopped(result) === 'permission') return noPermission();
    const entries = 'value' in result ? parseBreakdown(result.value) : null;
    if (entries) at(today).audience = { ...at(today).audience, [breakdown]: entries };
  }
  at(today);
  return [...rows.values()];
}

/** Stores the rows: a rerun updates, never duplicates; a figure missing now keeps the stored one. */
async function store(accountId: string, instagramAccountId: string, rows: DayRow[]): Promise<void> {
  await asWorker(accountId, async (tx) => {
    for (const row of rows) {
      const audience = row.audience ? JSON.stringify(row.audience) : null;
      await tx.$executeRaw(Prisma.sql`INSERT INTO instagram_insights_daily
          (account_id, instagram_account_id, day, status, followers_total, new_followers, reach, audience)
        VALUES (${accountId}::uuid, ${instagramAccountId}::uuid, ${row.day}::date, ${row.status},
          ${row.followersTotal}::int, ${row.newFollowers}::int, ${row.reach}::int, ${audience}::jsonb)
        ON CONFLICT (account_id, instagram_account_id, day) DO UPDATE SET
          status = EXCLUDED.status,
          followers_total = COALESCE(EXCLUDED.followers_total, instagram_insights_daily.followers_total),
          new_followers = COALESCE(EXCLUDED.new_followers, instagram_insights_daily.new_followers),
          reach = COALESCE(EXCLUDED.reach, instagram_insights_daily.reach),
          audience = COALESCE(COALESCE(instagram_insights_daily.audience, '{}'::jsonb) || EXCLUDED.audience,
            instagram_insights_daily.audience)`);
    }
  });
}

/** The instagram.insights_sync job (handlers.ts via jobs.ts). Returns how many accounts were stored. */
export async function runInsightsSync(accountId: string, now: number = Date.now()): Promise<number> {
  if (!instagramInsightsEnabled()) return 0;
  const accounts = await asWorker(accountId, (tx) => tx.$queryRaw<InsightsAccountRow[]>`
    SELECT id::text AS id, ig_user_id, connection_kind, access_token_enc FROM instagram_accounts
    WHERE account_id=${accountId}::uuid AND status='active'
    ORDER BY id LIMIT 50`);
  let stored = 0;
  for (const row of accounts) {
    const token = readToken(row);
    if (!token) continue;
    const rows = await collect(row, token, now);
    if (!rows) continue;
    await store(accountId, row.id, rows);
    stored++;
  }
  return stored;
}
