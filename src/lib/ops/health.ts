import { createHash, timingSafeEqual } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { getPlatformPrisma, getPrisma, platformDatabaseConfigured } from '@/lib/db/prisma';
import { memoryDegradedPct, memorySnapshot } from './memory';

/**
 * Operations health (Phase 15). One row of scalars from crm_ops_health() (SECURITY DEFINER, executable
 * by the platform and worker roles only), turned into ok / degraded / down with env thresholds.
 * Counts and ages only: no ids, tenant data, error messages, hostnames or configuration values.
 */
export interface OpsHealthRow {
  lastBeatAgeS: number | null;
  pendingDue: number;
  oldestDueAgeS: number | null;
  expiredRunningLeases: number;
  failedJobs1h: number;
  unknownIntents: number;
  /** Sends left in 'dispatching' for more than 10 minutes (crm_ops_stuck_dispatching()). */
  stuckDispatching10m: number;
  unprocessedWebhooks15m: number;
  latestMigration: string | null;
}
/**
 * AI phone calls (ca1-d): the one row of crm_ops_voice(). Without an active line and without calls every
 * number is 0, and readToAgeS decides nothing.
 */
export interface VoiceOpsRow {
  activeLines: number;
  /** Age of voice_provider_checks.read_to; null = Plivo's records were never read. */
  readToAgeS: number | null;
  /** Phone calls that became not_confirmed in the last hour. */
  unconfirmed1h: number;
  /** Plivo records without a row of ours, although one was expected, in the last hour. */
  unseen1h: number;
  /** Plivo code 4590 in the last hour. */
  indiaBlock1h: number;
  /** Callers turned away with platform_busy in the last hour; never a browser test call. */
  busy1h: number;
  /** Calls still open 5 minutes after the sweep should have closed them. */
  stuck: number;
}
export type VoiceCheckName = 'voice_provider_check' | 'voice_unconfirmed' | 'voice_unseen' | 'voice_india_block' | 'voice_busy' | 'voice_stuck';
export interface HealthThresholds {
  /** Newest worker heartbeat older than this (or none) = down. HEALTH_WORKER_DOWN_S, default 90. */
  workerDownS: number;
  /** Oldest due pending job older than this = degraded. HEALTH_OLDEST_DUE_DEGRADED_S, default 300. */
  oldestDueDegradedS: number;
  /** More unknown outbound intents than this = degraded. HEALTH_UNKNOWN_INTENTS_DEGRADED, default 0. */
  unknownIntentsDegraded: number;
  /** More sends stuck in 'dispatching' over 10 minutes than this = degraded. HEALTH_STUCK_DISPATCHING_DEGRADED, default 0. */
  stuckDispatchingDegraded: number;
  /** More jobs that exhausted their retries in the last hour than this = degraded. HEALTH_FAILED_JOBS_DEGRADED, default 0. */
  failedJobsDegraded: number;
}
export type HealthStatus = 'ok' | 'degraded' | 'down';
export interface DeepHealth {
  status: HealthStatus;
  checks: {
    appDb: boolean;
    /** 'unconfigured' = PLATFORM_DATABASE_URL unset; 'unavailable' = the ops query failed or timed out. */
    ops: 'ok' | 'unconfigured' | 'unavailable';
    worker: { ageS: number | null; ok: boolean } | null;
    queue: { pendingDue: number; oldestDueS: number | null; expiredLeases: number; failed1h: number } | null;
    intents: { unknown: number; stuckDispatching10m: number } | null;
    webhooks: { unprocessed15m: number } | null;
    migrations: { latest: string | null } | null;
    /** Memory use in percent (web process, newest worker beats); null when not measured. */
    memory: { web: MemoryCheck | null; worker: MemoryCheck | null } | null;
    /** AI phone calls; 'unknown' = its own query failed or timed out (no other check changes). */
    voice: (VoiceOpsRow & { ok: boolean }) | 'unknown';
  };
}
export interface MemoryCheck { pct: number; ok: boolean }
/** The 4th argument of evaluateOpsHealth: a pct at or above degradedPct = degraded (never down). */
export interface MemoryInput { webPct: number | null; workerPct: number | null; degradedPct: number }

const DEFAULTS: HealthThresholds = { workerDownS: 90, oldestDueDegradedS: 300, unknownIntentsDegraded: 0, stuckDispatchingDegraded: 0, failedJobsDegraded: 0 };
const STATEMENT_TIMEOUT_MS = 2000;
const VOICE_TIMEOUT_MS = 1000;
/** Plivo's records further behind than this, while a line is active, means calls cannot be confirmed. */
export const VOICE_RECORDS_LATE_S = 15 * 60;

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  return value && /^\d{1,9}$/.test(value) ? Number(value) : fallback;
}
export function healthThresholds(env: Record<string, string | undefined> = process.env): HealthThresholds {
  return {
    workerDownS: nonNegativeInt(env.HEALTH_WORKER_DOWN_S, DEFAULTS.workerDownS),
    oldestDueDegradedS: nonNegativeInt(env.HEALTH_OLDEST_DUE_DEGRADED_S, DEFAULTS.oldestDueDegradedS),
    unknownIntentsDegraded: nonNegativeInt(env.HEALTH_UNKNOWN_INTENTS_DEGRADED, DEFAULTS.unknownIntentsDegraded),
    stuckDispatchingDegraded: nonNegativeInt(env.HEALTH_STUCK_DISPATCHING_DEGRADED, DEFAULTS.stuckDispatchingDegraded),
    failedJobsDegraded: nonNegativeInt(env.HEALTH_FAILED_JOBS_DEGRADED, DEFAULTS.failedJobsDegraded),
  };
}

/** The deep check needs HEALTH_TOKEN of at least this many characters; shorter = deep mode off. */
export const MIN_HEALTH_TOKEN_LENGTH = 32;
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();
/** Constant-time, length-independent comparison of `Authorization: Bearer <token>` with HEALTH_TOKEN. */
export function deepHealthAuthorized(authorization: string | null | undefined,
  token: string | undefined = process.env.HEALTH_TOKEN): boolean {
  const expected = token?.trim();
  if (!expected || expected.length < MIN_HEALTH_TOKEN_LENGTH || !authorization) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (!match) return false;
  return timingSafeEqual(digest(match[1]), digest(expected));
}

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));
const age = (value: unknown): number | null => (value === null || value === undefined ? null : Math.max(0, Math.round(Number(value))));

/** Reads crm_ops_health() and crm_ops_stuck_dispatching() with a 2 s statement timeout. `db` is the platform (web) or worker role. */
export async function readOpsHealth(db: PrismaClient): Promise<OpsHealthRow> {
  const rows = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
    return tx.$queryRaw<Record<string, unknown>[]>`SELECT h.*, crm_ops_stuck_dispatching() AS stuck_dispatching_10m FROM crm_ops_health() h`;
  }, { maxWait: STATEMENT_TIMEOUT_MS, timeout: STATEMENT_TIMEOUT_MS + 1000 });
  const row = rows[0] ?? {};
  return {
    lastBeatAgeS: age(row.last_beat_age_s),
    pendingDue: num(row.pending_due),
    oldestDueAgeS: age(row.oldest_due_age_s),
    expiredRunningLeases: num(row.expired_running_leases),
    failedJobs1h: num(row.failed_jobs_1h),
    unknownIntents: num(row.unknown_intents),
    stuckDispatching10m: num(row.stuck_dispatching_10m),
    unprocessedWebhooks15m: num(row.unprocessed_webhooks_15m),
    latestMigration: typeof row.latest_migration === 'string' ? row.latest_migration.slice(0, 200) : null,
  };
}

function memoryChecks(memory: MemoryInput | undefined): DeepHealth['checks']['memory'] {
  if (!memory) return null;
  const check = (pct: number | null): MemoryCheck | null =>
    pct === null || !Number.isFinite(pct) ? null : { pct, ok: pct < memory.degradedPct };
  return { web: check(memory.webPct), worker: check(memory.workerPct) };
}

/** The voice checks that are not healthy, in the order of docs/runbooks/alerts.md. */
export function voiceFailures(row: VoiceOpsRow): VoiceCheckName[] {
  const failing: VoiceCheckName[] = [];
  if (row.activeLines > 0 && (row.readToAgeS === null || row.readToAgeS > VOICE_RECORDS_LATE_S)) failing.push('voice_provider_check');
  if (row.unconfirmed1h > 0) failing.push('voice_unconfirmed');
  if (row.unseen1h > 0) failing.push('voice_unseen');
  if (row.indiaBlock1h > 0) failing.push('voice_india_block');
  if (row.busy1h > 0) failing.push('voice_busy');
  if (row.stuck > 0) failing.push('voice_stuck');
  return failing;
}

/** `voiceRow` null = its query failed: it shows as 'unknown' and changes nothing else. A voice problem is degraded, never down. */
export function evaluateOpsHealth(appDb: boolean, ops: OpsHealthRow | 'unconfigured' | 'unavailable',
  thresholds: HealthThresholds = healthThresholds(), memory?: MemoryInput, voiceRow: VoiceOpsRow | null = null): DeepHealth {
  const mem = memoryChecks(memory);
  const voice = voiceRow ? { ...voiceRow, ok: voiceFailures(voiceRow).length === 0 } : 'unknown' as const;
  const voiceBad = voice !== 'unknown' && !voice.ok;
  const memoryHigh = !!mem && (mem.web?.ok === false || mem.worker?.ok === false);
  if (typeof ops === 'string') {
    return { status: appDb ? 'degraded' : 'down',
      checks: { appDb, ops, worker: null, queue: null, intents: null, webhooks: null, migrations: null, memory: mem, voice } };
  }
  const workerOk = ops.lastBeatAgeS !== null && ops.lastBeatAgeS <= thresholds.workerDownS;
  const backlog = ops.oldestDueAgeS !== null && ops.oldestDueAgeS > thresholds.oldestDueDegradedS;
  const unknown = ops.unknownIntents > thresholds.unknownIntentsDegraded;
  // A send the worker claimed but never finished: it may or may not have gone out.
  const stuck = ops.stuckDispatching10m > thresholds.stuckDispatchingDegraded;
  // A webhook receipt still unprocessed after 15 minutes means inbound messages are missing even when
  // its job has already exhausted to `failed` and nothing stays due.
  const webhooks = ops.unprocessedWebhooks15m > 0;
  // A job that exhausted its retries (a send, a sync) is otherwise seen by nobody.
  const failed = ops.failedJobs1h > thresholds.failedJobsDegraded;
  const status: HealthStatus = !appDb || !workerOk ? 'down' : backlog || unknown || stuck || webhooks || failed || memoryHigh || voiceBad ? 'degraded' : 'ok';
  return {
    status,
    checks: {
      appDb,
      ops: 'ok',
      worker: { ageS: ops.lastBeatAgeS, ok: workerOk },
      queue: { pendingDue: ops.pendingDue, oldestDueS: ops.oldestDueAgeS, expiredLeases: ops.expiredRunningLeases, failed1h: ops.failedJobs1h },
      intents: { unknown: ops.unknownIntents, stuckDispatching10m: ops.stuckDispatching10m },
      webhooks: { unprocessed15m: ops.unprocessedWebhooks15m },
      migrations: { latest: ops.latestMigration },
      memory: mem,
      voice,
    },
  };
}

/** The application database probe the plain liveness check has always used. */
export async function appDatabaseReachable(db: PrismaClient = getPrisma()): Promise<boolean> {
  try { await db.$queryRaw`SELECT bot_paused FROM conversations LIMIT 0`; return true; } catch { return false; }
}

/** The newest worker beats' memory use (crm_ops_worker_memory_pct()); any error (not migrated yet) = null. */
export async function readWorkerMemoryPct(db: PrismaClient): Promise<number | null> {
  try {
    const rows = await db.$queryRaw<{ pct: unknown }[]>`SELECT crm_ops_worker_memory_pct() AS pct`;
    const pct = rows[0]?.pct;
    return pct === null || pct === undefined ? null : Number(pct);
  } catch { return null; }
}

/**
 * crm_ops_voice() in its own transaction with a 1 s limit, so a slow or missing function never touches the
 * other checks. Any error, or a row without the expected numbers, = null (unknown): never a false healthy 0.
 */
export async function readVoiceOps(db: PrismaClient): Promise<VoiceOpsRow | null> {
  try {
    const rows = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(VOICE_TIMEOUT_MS)}, true)`;
      return tx.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_ops_voice()`;
    }, { maxWait: VOICE_TIMEOUT_MS, timeout: VOICE_TIMEOUT_MS + 500 });
    const row = rows[0];
    const count = (value: unknown): number => {
      const n = value === null || value === undefined ? NaN : Number(value);
      if (!Number.isFinite(n)) throw new Error('crm_ops_voice: unexpected row');
      return n;
    };
    return {
      activeLines: count(row.active_lines),
      readToAgeS: row.read_to_age_s === null ? null : Math.max(0, Math.round(count(row.read_to_age_s))),
      unconfirmed1h: count(row.unconfirmed_1h),
      unseen1h: count(row.unseen_1h),
      indiaBlock1h: count(row.india_block_1h),
      busy1h: count(row.busy_1h),
      stuck: count(row.stuck),
    };
  } catch { return null; }
}

function webMemoryPct(): number | null {
  try { return memorySnapshot().pct; } catch { return null; }
}

export async function deepHealth(): Promise<DeepHealth> {
  const platform = platformDatabaseConfigured();
  const [appDb, ops, workerPct, voice] = await Promise.all([
    appDatabaseReachable(),
    platform
      ? readOpsHealth(getPlatformPrisma()).catch(() => 'unavailable' as const)
      : Promise.resolve('unconfigured' as const),
    platform ? readWorkerMemoryPct(getPlatformPrisma()) : Promise.resolve(null),
    platform ? readVoiceOps(getPlatformPrisma()) : Promise.resolve(null),
  ]);
  return evaluateOpsHealth(appDb, ops, healthThresholds(), { webPct: webMemoryPct(), workerPct, degradedPct: memoryDegradedPct() }, voice);
}
