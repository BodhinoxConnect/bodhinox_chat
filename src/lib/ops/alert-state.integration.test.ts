import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { createOpsAlerter, dbAlertState } from './alerts';
import type { OpsHealthRow } from './health';

// v1.1-a: the ops alert state is one shared row, so two worker replicas send one alert per change.

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const healthy: OpsHealthRow = { lastBeatAgeS: 5, pendingDue: 0, oldestDueAgeS: null, expiredRunningLeases: 0, failedJobs1h: 0,
  unknownIntents: 0, stuckDispatching10m: 0, unprocessedWebhooks15m: 0, latestMigration: 'test' };
const down: OpsHealthRow = { ...healthy, lastBeatAgeS: 500 };
const degraded: OpsHealthRow = { ...healthy, oldestDueAgeS: 900, pendingDue: 12 };
const URL_ = 'https://alerts.example.test/hook';
let owner: pg.Client;

const reset = () => owner.query(`UPDATE ops_alert_state SET reported='ok', pending=NULL, last_sent_at=NULL, last_check_at=NULL, check_token=NULL`);
/** Each replica's local clock, moved with the shared row so its own half-interval guard also passes. */
let clockOffset = 0;
const age = () => { clockOffset += 120_000; return owner.query(`UPDATE ops_alert_state SET last_check_at = now() - interval '2 minutes'`); };
const row = async () => (await owner.query('SELECT reported, pending, last_sent_at FROM ops_alert_state')).rows[0];

describe.skipIf(!ownerUrl || !workerUrl || !appUrl)('shared ops alert state on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const name = (await owner.query('SELECT current_database() AS name')).rows[0].name;
    if (!/test/i.test(name)) throw new Error('Requires an isolated test database');
    await reset();
  });
  afterEach(async () => { await reset(); });
  afterAll(async () => {
    if (owner) await owner.end();
    await disconnectDatabases();
  });

  function pair(read: OpsHealthRow) {
    const fetchImpl = vi.fn(async () => ({ ok: true }) as Response);
    const make = () => createOpsAlerter({ url: URL_, read: async () => read, fetchImpl: fetchImpl as unknown as typeof fetch, log: () => {}, now: () => Date.now() + clockOffset, state: dbAlertState() });
    return { a: make(), b: make(), fetchImpl };
  }

  it('two replicas ticking at once send one alert and record it', async () => {
    const { a, b, fetchImpl } = pair(down);
    expect((await Promise.all([a.tick(), b.tick()])).sort()).toEqual(['sent', 'skipped']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((await row()).reported).toBe('down');
    // Within the interval, either replica skips.
    expect(await a.tick()).toBe('skipped');
    expect(await b.tick()).toBe('skipped');
    // Next minute: still down, already reported.
    await age();
    expect((await Promise.all([a.tick(), b.tick()])).sort()).toEqual(['skipped', 'unchanged']);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('the two-check hold is counted once across replicas', async () => {
    const { a, b, fetchImpl } = pair(degraded);
    expect(await a.tick()).toBe('held');
    expect((await row()).pending).toBe('degraded');
    await age();
    expect(await b.tick()).toBe('sent');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await row()).toMatchObject({ reported: 'degraded', pending: null });
  });

  it('a replica holding a stale check token cannot overwrite the state, and says so', async () => {
    const stale = dbAlertState();
    expect(await stale.claim(60_000)).toMatchObject({ reported: 'ok', pending: null, sinceSentMs: Infinity });
    await age();
    const fresh = dbAlertState();
    expect(await fresh.claim(60_000)).not.toBeNull();
    // The lost write is reported (the alerter logs 'alert state not saved'), never silent.
    await expect(stale.markSent('down')).rejects.toThrow('alert check lost');
    await expect(stale.setPending('degraded')).rejects.toThrow('alert check lost');
    expect(await row()).toMatchObject({ reported: 'ok', pending: null, last_sent_at: null });
    await fresh.markSent('down');
    expect((await row()).reported).toBe('down');
  });

  it('the app role can neither read nor write it', async () => {
    const app = new pg.Client({ connectionString: appUrl });
    await app.connect();
    try {
      await expect(app.query('SELECT * FROM ops_alert_state')).rejects.toThrow(/permission denied/);
      await expect(app.query(`UPDATE ops_alert_state SET reported='down'`)).rejects.toThrow(/permission denied/);
    } finally { await app.end(); }
    // The worker role reaches it (raw SQL through Prisma).
    const seen = await getWorkerPrisma().$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ops_alert_state`;
    expect(seen[0].n).toBe(1);
  });
});
