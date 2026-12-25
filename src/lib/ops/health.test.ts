import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/prisma', () => ({
  getPrisma: vi.fn(), getPlatformPrisma: vi.fn(), platformDatabaseConfigured: vi.fn(() => false),
}));

import { getPlatformPrisma, getPrisma, platformDatabaseConfigured } from '@/lib/db/prisma';
import { deepHealth, deepHealthAuthorized, evaluateOpsHealth, healthThresholds, readOpsHealth, readVoiceOps, voiceFailures,
  type OpsHealthRow, type VoiceOpsRow } from './health';

const token = 'a'.repeat(40);
const healthy: OpsHealthRow = { lastBeatAgeS: 5, pendingDue: 0, oldestDueAgeS: null, expiredRunningLeases: 0, failedJobs1h: 0,
  unknownIntents: 0, stuckDispatching10m: 0, unprocessedWebhooks15m: 0, latestMigration: '20261113090100_ops_health_fn' };
const thresholds = { workerDownS: 90, oldestDueDegradedS: 300, unknownIntentsDegraded: 0, stuckDispatchingDegraded: 0, failedJobsDegraded: 0 };

describe('[OPS-01] deep health token', () => {
  it('accepts only the exact bearer token', () => {
    expect(deepHealthAuthorized(`Bearer ${token}`, token)).toBe(true);
    expect(deepHealthAuthorized(`bearer ${token}`, token)).toBe(true);
    expect(deepHealthAuthorized(`Bearer ${token}x`, token)).toBe(false);
    expect(deepHealthAuthorized(`Bearer ${token.slice(1)}`, token)).toBe(false);
    expect(deepHealthAuthorized(token, token)).toBe(false);
    expect(deepHealthAuthorized(`Basic ${token}`, token)).toBe(false);
    expect(deepHealthAuthorized(null, token)).toBe(false);
  });
  it('is off when HEALTH_TOKEN is unset, blank or shorter than 32 characters', () => {
    expect(deepHealthAuthorized('Bearer ', '')).toBe(false);
    expect(deepHealthAuthorized('Bearer undefined', undefined)).toBe(false);
    expect(deepHealthAuthorized(`Bearer ${'s'.repeat(31)}`, 's'.repeat(31))).toBe(false);
  });
});

describe('[OPS-01] deep health evaluation', () => {
  it('reads thresholds from env with safe defaults', () => {
    expect(healthThresholds({})).toEqual(thresholds);
    expect(healthThresholds({ HEALTH_WORKER_DOWN_S: '120', HEALTH_OLDEST_DUE_DEGRADED_S: '60', HEALTH_UNKNOWN_INTENTS_DEGRADED: '3', HEALTH_STUCK_DISPATCHING_DEGRADED: '2', HEALTH_FAILED_JOBS_DEGRADED: '5' }))
      .toEqual({ workerDownS: 120, oldestDueDegradedS: 60, unknownIntentsDegraded: 3, stuckDispatchingDegraded: 2, failedJobsDegraded: 5 });
    expect(healthThresholds({ HEALTH_WORKER_DOWN_S: '-5', HEALTH_OLDEST_DUE_DEGRADED_S: 'x' })).toEqual(thresholds);
  });

  it('ok when every signal is inside its threshold', () => {
    const result = evaluateOpsHealth(true, healthy, thresholds);
    expect(result.status).toBe('ok');
    expect(result.checks).toEqual({ appDb: true, ops: 'ok', worker: { ageS: 5, ok: true },
      queue: { pendingDue: 0, oldestDueS: null, expiredLeases: 0, failed1h: 0 }, intents: { unknown: 0, stuckDispatching10m: 0 },
      webhooks: { unprocessed15m: 0 }, migrations: { latest: '20261113090100_ops_health_fn' }, memory: null, voice: 'unknown' });
  });

  it('down for a stale or missing heartbeat or an unreachable app database', () => {
    expect(evaluateOpsHealth(true, { ...healthy, lastBeatAgeS: 91 }, thresholds).status).toBe('down');
    expect(evaluateOpsHealth(true, { ...healthy, lastBeatAgeS: null }, thresholds).status).toBe('down');
    expect(evaluateOpsHealth(false, healthy, thresholds).status).toBe('down');
    expect(evaluateOpsHealth(false, 'unavailable', thresholds).status).toBe('down');
  });

  it('degraded for a due backlog, unknown intents, or an unreadable ops query', () => {
    expect(evaluateOpsHealth(true, { ...healthy, pendingDue: 40, oldestDueAgeS: 301 }, thresholds).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, unknownIntents: 1 }, thresholds).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, unprocessedWebhooks15m: 1 }, thresholds).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, unknownIntents: 1 }, { ...thresholds, unknownIntentsDegraded: 1 }).status).toBe('ok');
    expect(evaluateOpsHealth(true, { ...healthy, failedJobs1h: 1 }, thresholds).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, stuckDispatching10m: 1 }, thresholds).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, stuckDispatching10m: 3 }, { ...thresholds, stuckDispatchingDegraded: 3 }).status).toBe('ok');
    expect(evaluateOpsHealth(true, { ...healthy, failedJobs1h: 2 }, { ...thresholds, failedJobsDegraded: 2 }).status).toBe('ok');
    const unconfigured = evaluateOpsHealth(true, 'unconfigured', thresholds);
    expect(unconfigured).toEqual({ status: 'degraded', checks: { appDb: true, ops: 'unconfigured', worker: null, queue: null,
      intents: null, webhooks: null, migrations: null, memory: null, voice: 'unknown' } });
  });

  it('maps the SQL row (bigint counts, fractional ages) with a 2 s statement timeout', async () => {
    const statements: string[] = [];
    const tx = { $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      statements.push(strings.join('?') + JSON.stringify(values));
      if (strings.join('').includes('crm_ops_health')) return [{ last_beat_age_s: 12.6, pending_due: BigInt(3), oldest_due_age_s: 40.2,
        expired_running_leases: BigInt(1), failed_jobs_1h: BigInt(2), unknown_intents: BigInt(0), stuck_dispatching_10m: BigInt(5), unprocessed_webhooks_15m: BigInt(4),
        latest_migration: '20261113090100_ops_health_fn' }];
      return [];
    }) };
    const db = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    const row = await readOpsHealth(db as never);
    expect(row).toEqual({ lastBeatAgeS: 13, pendingDue: 3, oldestDueAgeS: 40, expiredRunningLeases: 1, failedJobs1h: 2,
      unknownIntents: 0, stuckDispatching10m: 5, unprocessedWebhooks15m: 4, latestMigration: '20261113090100_ops_health_fn' });
    expect(statements[0]).toContain('statement_timeout');
    expect(statements[0]).toContain('"2000"');
  });
});

describe('voice in the deep health check (ca1-d)', () => {
  const quiet: VoiceOpsRow = { activeLines: 0, readToAgeS: null, unconfirmed1h: 0, unseen1h: 0, indiaBlock1h: 0, busy1h: 0, stuck: 0 };
  const evaluate = (voice: VoiceOpsRow | null, ops: OpsHealthRow | 'unavailable' = healthy) => evaluateOpsHealth(true, ops, thresholds, undefined, voice);
  const sqlRow = { active_lines: 1, read_to_age_s: 61.7, unconfirmed_1h: BigInt(2), unseen_1h: 0, india_block_1h: 0, busy_1h: 3, stuck: 0 };
  /** A client whose ops, memory and voice statements answer as given; an Error rejects. */
  function client(voice: unknown, ops: unknown = { last_beat_age_s: 5, pending_due: 0, failed_jobs_1h: 0 }) {
    const options: unknown[] = [];
    const statements: string[] = [];
    const query = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?');
      statements.push(text + JSON.stringify(values));
      if (text.includes('crm_ops_voice')) { if (voice instanceof Error) throw voice; return [voice]; }
      if (text.includes('crm_ops_health')) return [ops];
      return [];
    };
    return { options, statements, db: { $queryRaw: query,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>, opts: unknown) => { options.push(opts); return fn({ $queryRaw: query }); } } as never };
  }

  it('an installation without voice changes nothing: zeros are ok, although no record was ever read', () => {
    expect(voiceFailures(quiet)).toEqual([]);
    expect(evaluate(quiet).status).toBe('ok');
    expect(evaluate(quiet).checks.voice).toEqual({ ...quiet, ok: true });
  });

  it.each<[string, Partial<VoiceOpsRow>]>([
    ['voice_provider_check', { activeLines: 1, readToAgeS: null }],
    ['voice_provider_check', { activeLines: 1, readToAgeS: 901 }],
    ['voice_unconfirmed', { unconfirmed1h: 1 }],
    ['voice_unseen', { unseen1h: 1 }],
    ['voice_india_block', { indiaBlock1h: 1 }],
    ['voice_busy', { busy1h: 1 }],
    ['voice_stuck', { stuck: 1 }],
  ])('%s is degraded, never down (%o)', (name, over) => {
    const row = { ...quiet, ...over };
    expect(voiceFailures(row)).toEqual([name]);
    expect(evaluate(row).status).toBe('degraded');
    expect(evaluate(row).checks.voice).toMatchObject({ ok: false });
  });

  it('records up to 15 minutes old are fine, and old ones do not matter without an active line', () => {
    expect(voiceFailures({ ...quiet, activeLines: 1, readToAgeS: 900 })).toEqual([]);
    expect(voiceFailures({ ...quiet, activeLines: 0, readToAgeS: 90_000 })).toEqual([]);
  });

  it('never hides a down, and an unknown voice leaves every other result as it is', () => {
    const dead = { ...healthy, lastBeatAgeS: null };
    expect(evaluate({ ...quiet, stuck: 9 }, dead).status).toBe('down');
    expect(evaluate(null, dead).status).toBe('down');
    expect(evaluate(null).status).toBe('ok');
    expect(evaluate(null).checks.voice).toBe('unknown');
    expect(evaluate(null, 'unavailable').status).toBe('degraded');
  });

  it('reads crm_ops_voice() alone, with a 1 s limit', async () => {
    const c = client(sqlRow);
    expect(await readVoiceOps(c.db)).toEqual({ activeLines: 1, readToAgeS: 62, unconfirmed1h: 2, unseen1h: 0, indiaBlock1h: 0, busy1h: 3, stuck: 0 });
    expect(c.statements).toHaveLength(2);
    expect(c.statements[0]).toContain('statement_timeout');
    expect(c.statements[0]).toContain('"1000"');
    expect(c.statements[1]).not.toContain('crm_ops_health');
    expect(c.options).toEqual([{ maxWait: 1000, timeout: 1500 }]);
  });

  it('an error, no row or a missing number is unknown, never a healthy zero', async () => {
    expect(await readVoiceOps(client(new Error('canceling statement due to statement timeout')).db)).toBeNull();
    expect(await readVoiceOps(client(undefined).db)).toBeNull();
    for (const column of Object.keys(sqlRow))
      expect(await readVoiceOps(client({ ...sqlRow, [column]: undefined }).db), column).toBeNull();
    expect(await readVoiceOps(client({ ...sqlRow, read_to_age_s: null }).db)).toMatchObject({ readToAgeS: null });
  });

  it('a failing voice query leaves the deep check alone: a dead worker is still down', async () => {
    vi.mocked(platformDatabaseConfigured).mockReturnValue(true);
    vi.mocked(getPrisma).mockReturnValue({ $queryRaw: async () => [] } as never);
    vi.mocked(getPlatformPrisma).mockReturnValue(client(new Error('function crm_ops_voice() does not exist'), { last_beat_age_s: 500, pending_due: 0 }).db);
    const health = await deepHealth();
    expect(health.status).toBe('down');
    expect(health.checks).toMatchObject({ ops: 'ok', worker: { ageS: 500, ok: false }, voice: 'unknown' });
  });
});

describe('[OPS-01] memory in the deep health check (v1.1-b)', () => {
  const memory = (webPct: number | null, workerPct: number | null) => ({ webPct, workerPct, degradedPct: 85 });
  it('without the memory argument the status is unchanged and memory is null', () => {
    expect(evaluateOpsHealth(true, healthy, thresholds).checks.memory).toBeNull();
    expect(evaluateOpsHealth(true, { ...healthy, unknownIntents: 1 }, thresholds).status).toBe('degraded');
  });
  it('a pct at or above the limit is degraded, below it ok, unknown (null) ok', () => {
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(84, null)).status).toBe('ok');
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(84, null)).checks.memory).toEqual({ web: { pct: 84, ok: true }, worker: null });
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(85, null)).status).toBe('degraded');
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(10, 90)).status).toBe('degraded');
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(10, 90)).checks.memory).toEqual({ web: { pct: 10, ok: true }, worker: { pct: 90, ok: false } });
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(null, null)).status).toBe('ok');
  });
  it('memory never turns a result into down and never hides a down', () => {
    expect(evaluateOpsHealth(true, healthy, thresholds, memory(999, 999)).status).toBe('degraded');
    expect(evaluateOpsHealth(true, { ...healthy, lastBeatAgeS: null }, thresholds, memory(10, 10)).status).toBe('down');
    expect(evaluateOpsHealth(false, 'unavailable', thresholds, memory(99, 99)).status).toBe('down');
    expect(evaluateOpsHealth(true, 'unconfigured', thresholds, memory(10, null)).checks.memory).toEqual({ web: { pct: 10, ok: true }, worker: null });
  });
});
