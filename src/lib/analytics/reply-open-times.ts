// v3.0-e: business-hours first reply time, measured by the worker.
//
// Every 15 minutes, for each workspace that started measuring
// (analytics_reply_time_settings), the waits answered since the last run get
// their open seconds: the wait and its answer come from first-reply.ts, the
// hours that apply to the chat from scheduleFor (src/lib/inbox/hours.ts), the
// arithmetic from open-seconds.ts. The result is stored in
// first_reply_open_times and never recomputed, so changing the hours later
// changes no past figure. Waits that started before the day measuring started
// never get one. Nothing runs while REPORT_BUSINESS_HOURS_ENABLED is off.
//
// Rows hold ids, times and second counts only, and are deleted after 400 days.

import { Prisma } from '@prisma/client';
import type { AccountRole } from '@/lib/auth/roles';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { scheduleFor } from '@/lib/inbox/hours';
import { firstRepliesSql, isFirstReplyMessage } from './first-reply';
import { openSecondsBetween } from './open-seconds';
import { localDay, localMidnight, workspaceTimezone } from './range';
import { isReplyMeasure, replyOpenTimesEnabled, type ReplyMeasure, type ReplyTimeInfo } from './reply-time-config';

export const REPLY_OPEN_TIMES_JOB = 'analytics.reply_open_times';
export const REPLY_OPEN_TIMES_INTERVAL_MS = 15 * 60_000;
/** Waits measured per transaction (each chat's hours are a few small reads), and transactions per run. */
export const REPLY_OPEN_TIMES_BATCH = 500;
const MAX_BATCHES = 20;
const KEEP_DAYS = 400;
/** How far before the cursor a wait may have started; a wait ends within 7 days (first-reply.ts). */
const LOOKBACK_MS = 30 * 86_400_000;
/** Replies this much before the cursor are looked at again: a message can commit after a later one. */
const OVERLAP_MS = 5 * 60_000;
const TIMEOUT_MS = 60_000;

const worker = (accountId: string) => ({ accountId, role: 'owner' as const });
let lastSchedule = Number.NEGATIVE_INFINITY;

/** Called from scheduleWork: one job per measuring workspace per 15 minutes; no query at all while the switch is off. */
export async function scheduleReplyOpenTimes(now: number = Date.now(), force = false): Promise<number> {
  if (!replyOpenTimesEnabled()) return 0;
  if (!force && now - lastSchedule < REPLY_OPEN_TIMES_INTERVAL_MS) return 0;
  lastSchedule = now;
  const accounts = await getWorkerPrisma().$queryRaw<{ account_id: string }[]>`SELECT * FROM crm_accounts_measuring_reply_open_times()`;
  const slot = Math.floor(now / REPLY_OPEN_TIMES_INTERVAL_MS);
  let queued = 0;
  for (const { account_id } of accounts)
    queued += await getWorkerPrisma().$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES(${REPLY_OPEN_TIMES_JOB},${account_id}::uuid,'{}'::jsonb,${`reply-open-times:${account_id}:${slot}`},3)
      ON CONFLICT(dedupe_key) DO NOTHING`;
  return queued;
}

export function resetReplyOpenTimesScheduleForTests(): void {
  lastSchedule = Number.NEGATIVE_INFINITY;
}

type Wait = { conversation_id: string; wait_at: string; reply_at: string; wait_ms: number; reply_ms: number };

/** Measures one batch and moves the cursor. Null when the workspace does not measure. */
async function measureBatch(accountId: string, now: Date, batch: number): Promise<{ found: number; measured: number } | null> {
  return withTenant(worker(accountId), async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(TIMEOUT_MS)}, true)`;
    const [settings] = await tx.$queryRaw<{ since: string; cursor: Date }[]>`
      SELECT to_char(open_since,'YYYY-MM-DD') AS since, materialised_to AS cursor
      FROM analytics_reply_time_settings WHERE account_id=${accountId}::uuid`;
    if (!settings) return null;
    const since = localMidnight(settings.since, await workspaceTimezone(tx, accountId));
    const from = new Date(Math.max(since.getTime(), settings.cursor.getTime() - LOOKBACK_MS));
    const repliedFrom = new Date(settings.cursor.getTime() - OVERLAP_MS);
    // The times travel as text: a JavaScript Date would drop the microseconds and the key would match no wait.
    const waits = await tx.$queryRaw<Wait[]>(Prisma.sql`
      WITH active AS (
        SELECT DISTINCT a.conversation_id FROM messages a
        WHERE a.account_id=${accountId}::uuid AND a.created_at >= ${repliedFrom} AND a.created_at < ${now} AND ${isFirstReplyMessage('a')}
      ), ${firstRepliesSql(accountId, Prisma.sql`${from}::timestamptz`, Prisma.sql`${now}::timestamptz`,
        Prisma.sql`AND m.conversation_id IN (SELECT conversation_id FROM active)`, true)}
      SELECT conversation_id::text AS conversation_id, wait_at::text AS wait_at, reply_at::text AS reply_at,
        (extract(epoch FROM wait_at) * 1000)::float8 AS wait_ms, (extract(epoch FROM reply_at) * 1000)::float8 AS reply_ms
      FROM first_replies
      WHERE reply_at IS NOT NULL AND open_secs IS NULL AND reply_at >= ${repliedFrom}
      ORDER BY first_replies.reply_at, first_replies.conversation_id LIMIT ${batch}`);
    const schedules = new Map<string, Awaited<ReturnType<typeof scheduleFor>>>();
    const seconds: number[] = [];
    for (const wait of waits) {
      let schedule = schedules.get(wait.conversation_id);
      if (!schedule) {
        schedule = await scheduleFor(tx, accountId, { kind: 'conversation', conversationId: wait.conversation_id });
        schedules.set(wait.conversation_id, schedule);
      }
      seconds.push(openSecondsBetween(schedule, new Date(wait.wait_ms), new Date(wait.reply_ms)));
    }
    const measured = waits.length === 0 ? 0 : await tx.$executeRaw`
      INSERT INTO first_reply_open_times(account_id,conversation_id,wait_at,reply_at,open_secs)
      SELECT ${accountId}::uuid, w.conversation_id, w.wait_at::timestamptz, w.reply_at::timestamptz, w.open_secs
      FROM unnest(${waits.map((w) => w.conversation_id)}::uuid[], ${waits.map((w) => w.wait_at)}::text[],
        ${waits.map((w) => w.reply_at)}::text[], ${seconds}::int[]) AS w(conversation_id, wait_at, reply_at, open_secs)
      ON CONFLICT (account_id, conversation_id, wait_at) DO UPDATE
        SET reply_at=EXCLUDED.reply_at, open_secs=EXCLUDED.open_secs, measured_at=now()
        WHERE first_reply_open_times.reply_at <> EXCLUDED.reply_at`;
    const full = waits.length === batch;
    // Forward only: two runs of one workspace can overlap.
    await tx.$executeRaw`UPDATE analytics_reply_time_settings
      SET materialised_to=GREATEST(materialised_to, ${full ? waits[waits.length - 1].reply_at : now.toISOString()}::text::timestamptz)
      WHERE account_id=${accountId}::uuid`;
    return { found: waits.length, measured };
  }, getWorkerPrisma(), { timeoutMs: TIMEOUT_MS });
}

/** The 'analytics.reply_open_times' job. `batch` is for tests. */
export async function runReplyOpenTimes(accountId: string, now: Date = new Date(), batch: number = REPLY_OPEN_TIMES_BATCH,
  maxBatches: number = MAX_BATCHES): Promise<{ measured: number; deleted: number }> {
  if (!replyOpenTimesEnabled()) return { measured: 0, deleted: 0 };
  let measured = 0;
  for (let i = 0; i < maxBatches; i++) {
    const result = await measureBatch(accountId, now, batch);
    if (!result) return { measured, deleted: 0 };
    measured += result.measured;
    if (result.found < batch) break;
  }
  const deleted = await withTenant(worker(accountId), (tx) => tx.$executeRaw`DELETE FROM first_reply_open_times
    WHERE account_id=${accountId}::uuid AND wait_at < now() - make_interval(days => ${KEEP_DAYS}::int)`, getWorkerPrisma());
  return { measured, deleted };
}

// ------------------------------------------------------------------ settings (app role)

/** Since when the workspace measures (null = not started) and which measure its reports show first. */
export async function readReplyTimeInfo(tx: TenantTransaction, accountId: string): Promise<ReplyTimeInfo> {
  const [row] = await tx.$queryRaw<{ since: string; measure: string }[]>`
    SELECT to_char(open_since,'YYYY-MM-DD') AS since, default_measure AS measure
    FROM analytics_reply_time_settings WHERE account_id=${accountId}::uuid`;
  return { since: row?.since ?? null, defaultMeasure: row && isReplyMeasure(row.measure) ? row.measure : 'clock' };
}

/**
 * Saves the measure shown first. The first save starts measuring, from today in
 * the workspace's zone; later ones never move that day. Admins and owners only
 * (the route checks, and so do the table's policies).
 */
export async function saveReplyTimeDefault(actor: { accountId: string; userId: string; role: AccountRole }, measure: ReplyMeasure,
  now: Date = new Date()): Promise<ReplyTimeInfo> {
  return withTenant(actor, async (tx) => {
    const zone = await workspaceTimezone(tx, actor.accountId);
    const today = localDay(now, zone);
    const before = await readReplyTimeInfo(tx, actor.accountId);
    await tx.$executeRaw`INSERT INTO analytics_reply_time_settings
      (account_id,default_measure,open_since,materialised_to,started_by,updated_by)
      VALUES(${actor.accountId}::uuid,${measure},${today}::date,${localMidnight(today, zone)},${actor.userId}::uuid,${actor.userId}::uuid)
      ON CONFLICT (account_id) DO UPDATE SET default_measure=EXCLUDED.default_measure, updated_by=EXCLUDED.updated_by, updated_at=now()`;
    await tx.$executeRaw`INSERT INTO audit_logs(account_id,user_id,action,resource_id,metadata)
      VALUES(${actor.accountId}::uuid,${actor.userId}::uuid,'analytics.reply_time_default_saved',${actor.accountId},
        ${JSON.stringify({ measure, started: before.since === null })}::jsonb)`;
    return readReplyTimeInfo(tx, actor.accountId);
  });
}
