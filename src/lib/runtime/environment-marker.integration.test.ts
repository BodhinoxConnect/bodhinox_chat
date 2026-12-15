import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// v1.1-a: ops_environment is stamped only through crm_claim_environment. Production stamps itself;
// staging may stamp only an unmarked database with no workspaces (never a copy of production).

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;

const accountId = randomUUID(), userId = randomUUID();
let owner: pg.Client, worker: pg.Client, app: pg.Client;
const claim = async (env: string) => (await worker.query('SELECT crm_claim_environment($1) AS env', [env])).rows[0].env as string | null;
const marker = async () => (await owner.query('SELECT env FROM ops_environment')).rows.map((r) => r.env);

describe.skipIf(!ownerUrl || !workerUrl || !appUrl)('environment marker on PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    worker = new pg.Client({ connectionString: workerUrl }); await worker.connect();
    app = new pg.Client({ connectionString: appUrl }); await app.connect();
    // At least one workspace exists, as in any database that has served customers.
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Marker test','test-only-hash')", [userId, `${userId}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Marker',$2)", [accountId, userId]);
  });
  beforeEach(async () => { await owner.query('DELETE FROM ops_environment'); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM ops_environment');
      await owner.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [userId]);
      await owner.end();
    }
    await worker?.end();
    await app?.end();
  });

  it('staging cannot claim a database that already has workspaces', async () => {
    expect(await claim('staging')).toBeNull();
    expect(await marker()).toEqual([]);
  });

  it('production stamps itself, and staging then sees production', async () => {
    expect(await claim('production')).toBe('production');
    expect(await claim('staging')).toBe('production');
    expect(await claim('production')).toBe('production');
    expect(await marker()).toEqual(['production']);
  });

  it('rejects any other value', async () => {
    await expect(claim('prod')).rejects.toThrow(/invalid environment/);
  });

  it('only the definer function reaches the marker', async () => {
    await expect(app.query("SELECT crm_claim_environment('production')")).rejects.toThrow(/permission denied/);
    await expect(app.query('SELECT * FROM ops_environment')).rejects.toThrow(/permission denied/);
    await expect(worker.query('SELECT * FROM ops_environment')).rejects.toThrow(/permission denied/);
    await expect(worker.query("UPDATE ops_environment SET env='staging'")).rejects.toThrow(/permission denied/);
    await expect(worker.query('DELETE FROM ops_environment')).rejects.toThrow(/permission denied/);
  });

  it('an empty database can be claimed by staging', async (context) => {
    const superuser = (await owner.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0]?.rolsuper;
    if (!superuser) context.skip();
    await owner.query('BEGIN');
    try {
      await owner.query("SET LOCAL session_replication_role = 'replica'");
      await owner.query('DELETE FROM accounts');
      expect((await owner.query("SELECT crm_claim_environment('staging') AS env")).rows[0].env).toBe('staging');
    } finally { await owner.query('ROLLBACK'); }
    expect(await marker()).toEqual([]);
  });
});
