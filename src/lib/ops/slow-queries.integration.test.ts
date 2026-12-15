import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getAuthPrisma, getPlatformPrisma, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { flushSlowQueries, resetSlowQueriesForTests } from './slow-queries';

// Local Docker test database only (node scripts/test-db-local.cjs run); no env file is loaded.
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL;
let owner: pg.Client;
const hex = (n: number) => n.toString(16).padStart(16, '0');

type Row = { fingerprint: string; db_role: string; shape: string; hits: string; total_ms: string; max_ms: number };
const rows = async (): Promise<Row[]> => (await owner.query('SELECT * FROM ops_slow_queries ORDER BY total_ms DESC')).rows;
const record = (value: unknown) =>
  getWorkerPrisma().$queryRaw<{ stored: number }[]>`SELECT crm_ops_record_slow_queries(${JSON.stringify(value)}::jsonb) AS stored`.then((r) => r[0].stored);

describe.skipIf(!ownerUrl || !appUrl || !authUrl || !workerUrl || !platformUrl)('[v1.1-b] slow queries on real PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const name = (await owner.query('SELECT current_database() AS name')).rows[0].name as string;
    if (!/test/i.test(name)) throw new Error('Slow-query tests require an isolated test database');
    await owner.query('DELETE FROM ops_slow_queries');
    Object.assign(process.env, { DATABASE_URL: appUrl, AUTH_DATABASE_URL: authUrl, WORKER_DATABASE_URL: workerUrl, PLATFORM_DATABASE_URL: platformUrl,
      SLOW_QUERY_MS: '200' });
    resetSlowQueriesForTests();
    await disconnectDatabases();
    // Warm the pool, then forget anything the warm-up counted.
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await getPrisma().$queryRaw`SELECT 1`;
    await flushSlowQueries(async () => undefined);
  });
  afterAll(async () => {
    if (owner) { await owner.query('DELETE FROM ops_slow_queries'); await owner.end(); }
    delete process.env.SLOW_QUERY_MS;
    resetSlowQueriesForTests();
    await disconnectDatabases();
  });

  it('records a slow statement as one literal-free row and counts it again on the next flush', async () => {
    await getWorkerPrisma().$executeRaw`SELECT pg_sleep(0.35)`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    expect(await flushSlowQueries()).toBeGreaterThanOrEqual(1);
    let stored = (await rows()).filter((r) => r.shape.includes('pg_sleep'));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ db_role: 'worker', shape: 'SELECT pg_sleep(?)', hits: '1' });
    expect(stored[0].max_ms).toBeGreaterThanOrEqual(350);
    expect((await rows()).some((r) => r.shape.includes('crm_ops_record_slow_queries'))).toBe(false);

    await getWorkerPrisma().$executeRaw`SELECT pg_sleep(0.3)`;
    await flushSlowQueries();
    stored = (await rows()).filter((r) => r.shape.includes('pg_sleep'));
    expect(stored).toHaveLength(1);
    expect(stored[0].hits).toBe('2');
  });

  it('a statement inside withTenant is stored without any account id (nothing tenant-specific)', async () => {
    const account = randomUUID();
    await withTenant({ accountId: account }, (tx) => tx.$executeRaw`SELECT pg_sleep(0.25), current_setting('app.account_id')`);
    await flushSlowQueries();
    const all = await rows();
    const tenantRow = all.find((r) => r.shape.includes('current_setting'));
    expect(tenantRow).toMatchObject({ db_role: 'app', shape: 'SELECT pg_sleep(?), current_setting(?)' });
    expect(JSON.stringify(all)).not.toContain(account);
  });

  it('the write function skips malformed rows, clamps numbers, prunes stale rows and caps the table at 300 by replacing the least recently seen row', async () => {
    await owner.query('DELETE FROM ops_slow_queries');
    const ok = { fingerprint: hex(1), db_role: 'app', shape: 'SELECT ?', hits: 1, total_ms: 10, max_ms: 10 };
    expect(await record({ rows: [ok] })).toBe(0);
    expect(await record('not an array')).toBe(0);
    expect(await record([{ ...ok, fingerprint: 'ZZZ' }, { ...ok, db_role: 'superuser' }, { ...ok, shape: '' }, { ...ok, hits: 'x' }, 5])).toBe(0);
    expect(await rows()).toEqual([]);
    expect(await record([{ ...ok, hits: 1e12, total_ms: 1e15, max_ms: 1e10, shape: 'x'.repeat(500) }])).toBe(1);
    expect((await rows())[0]).toMatchObject({ hits: '100000', total_ms: '3600000000', max_ms: 3600000 });
    expect((await rows())[0].shape).toHaveLength(240);

    // Prune: a row unseen for 15 days goes when a new key arrives.
    await owner.query(`UPDATE ops_slow_queries SET last_seen_at = NOW() - INTERVAL '15 days'`);
    expect(await record([{ ...ok, fingerprint: hex(2) }])).toBe(1);
    expect((await rows()).map((r) => r.fingerprint)).toEqual([hex(2)]);

    // Cap: at 300 rows a new key replaces the row seen least recently; existing keys still count.
    await owner.query(`INSERT INTO ops_slow_queries(fingerprint,db_role,shape,hits,total_ms,max_ms)
      SELECT lpad(to_hex(1000 + g), 16, '0'), 'worker', 'SELECT ?', 1, g, g FROM generate_series(1, 299) g`);
    await owner.query(`UPDATE ops_slow_queries SET last_seen_at = NOW() - INTERVAL '1 day' WHERE fingerprint = $1`, [hex(1001)]);
    expect(await record([{ ...ok, fingerprint: hex(9999) }])).toBe(1);
    const fingerprints = (await rows()).map((r) => r.fingerprint);
    expect(fingerprints).toHaveLength(300);
    expect(fingerprints).toContain(hex(9999));
    expect(fingerprints).not.toContain(hex(1001));
    expect(await record([{ ...ok, fingerprint: hex(2), hits: 3 }])).toBe(1);
    expect((await rows()).length).toBe(300);
    expect((await owner.query('SELECT hits FROM ops_slow_queries WHERE fingerprint = $1', [hex(2)])).rows[0].hits).toBe('4');
  });

  it('two processes flushing the same keys in opposite orders do not deadlock', async () => {
    const batch = Array.from({ length: 50 }, (_, i) => ({ fingerprint: hex(5000 + i), db_role: 'app', shape: 'SELECT ?', hits: 1, total_ms: 1, max_ms: 1 }));
    const reversed = [...batch].reverse();
    for (let round = 0; round < 10; round += 1) {
      const results = await Promise.all([record(batch), record(reversed), record(batch), record(reversed)]);
      for (const stored of results) expect(stored).toBe(50);
    }
    const counted = await owner.query(`SELECT min(hits)::int AS low, max(hits)::int AS high FROM ops_slow_queries WHERE fingerprint LIKE '00000000000013%'`);
    expect(counted.rows[0]).toEqual({ low: 40, high: 40 });
  });

  it('the console reads at most 50 rows, most total time first; roles cannot reach the table directly', async () => {
    const top = await getPlatformPrisma().$queryRaw<{ fingerprint: string; total_ms: bigint }[]>`SELECT * FROM crm_platform_slow_queries()`;
    expect(top).toHaveLength(50);
    const totals = top.map((r) => Number(r.total_ms));
    expect([...totals].sort((a, b) => b - a)).toEqual(totals);
    for (const db of [getPrisma(), getAuthPrisma(), getWorkerPrisma()]) {
      await expect(db.$queryRaw`SELECT * FROM crm_platform_slow_queries()`).rejects.toThrow();
      await expect(db.$queryRaw`SELECT count(*) FROM ops_slow_queries`).rejects.toThrow();
      await expect(db.$executeRaw`INSERT INTO ops_slow_queries(fingerprint,db_role,shape,total_ms,max_ms) VALUES('ffffffffffffffff','app','x',0,0)`).rejects.toThrow();
      await expect(db.$executeRaw`UPDATE ops_slow_queries SET hits = 1`).rejects.toThrow();
      await expect(db.$executeRaw`DELETE FROM ops_slow_queries`).rejects.toThrow();
    }
    await expect(getPlatformPrisma().$queryRaw`SELECT crm_ops_record_slow_queries('[]'::jsonb)`).rejects.toThrow();
    await expect(getPlatformPrisma().$queryRaw`SELECT count(*) FROM ops_slow_queries`).rejects.toThrow();
    await expect(getPrisma().$queryRaw`SELECT crm_ops_record_slow_queries('[]'::jsonb)`).resolves.toBeDefined();
    await expect(getAuthPrisma().$queryRaw`SELECT crm_ops_record_slow_queries('[]'::jsonb)`).resolves.toBeDefined();
  });
});
