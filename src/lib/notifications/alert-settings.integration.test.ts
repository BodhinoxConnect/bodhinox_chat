// v1.3-a on PostgreSQL: who may read and write workspace_alert_settings, and what a save stores.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { loadAlertSettings, DEFAULT_INSTANT_EVENTS, readInstantEvents, saveAlertSettings, URGENT_ALERT_EVENTS } from './alert-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), user = randomUUID(), userB = randomUUID();
const selectable = URGENT_ALERT_EVENTS.filter((event) => event !== 'ai_key_failing');
const as = (accountId: string, role: 'owner' | 'admin' | 'agent' | 'viewer', userId = user): TenantContext => ({ accountId, userId, role });
let db: pg.Client;
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('alert settings on PostgreSQL (v1.3-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Alerts', 'test-only-hash' FROM unnest($1::uuid[]) x", [[user, userB]]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Alerts A',$2),($3,'Alerts B',$4)", [A, user, B, userB]);
  });
  afterAll(async () => {
    if (db) {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[user, userB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('reads as every urgent event until saved', async () => {
    expect(await loadAlertSettings(as(A, 'viewer'))).toEqual([...DEFAULT_INSTANT_EVENTS]);
  });

  it('lets an admin and an owner save, keeps the event that cannot be chosen yet, and audits names only', async () => {
    expect(await saveAlertSettings(as(A, 'admin'), ['flow_failed'], selectable)).toEqual(['flow_failed', 'ai_key_failing']);
    expect(await saveAlertSettings(as(A, 'owner'), [], selectable)).toEqual(['ai_key_failing']);
    expect(await loadAlertSettings(as(A, 'viewer'))).toEqual(['ai_key_failing']);
    // Once it can be chosen, it can be taken off too.
    expect(await saveAlertSettings(as(A, 'owner'), [], URGENT_ALERT_EVENTS)).toEqual([]);
    expect(await loadAlertSettings(as(A, 'viewer'))).toEqual([]);
    const audit = await all("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='alert_settings.updated' ORDER BY created_at", [A]);
    expect(audit).toHaveLength(3);
    expect(audit[0]).toEqual({ user_id: user, metadata: { instant_events: ['flow_failed', 'ai_key_failing'] } });
    expect(await all('SELECT updated_by, failure_summary FROM workspace_alert_settings WHERE account_id=$1', [A])).toEqual([{ updated_by: user, failure_summary: 'off' }]);
  });

  it('refuses agents and viewers', async () => {
    for (const role of ['agent', 'viewer'] as const) {
      await expect(saveAlertSettings(as(A, role), ['flow_failed'], selectable)).rejects.toThrow();
      expect(await withTenant(as(A, role), (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET instant_events='{}'`)).toBe(0);
    }
  });

  it('keeps workspaces apart', async () => {
    await saveAlertSettings(as(A, 'owner'), ['usage_limit'], selectable);
    const asB = as(B, 'owner', userB);
    expect(await withTenant(asB, (tx) => tx.$queryRaw<unknown[]>`SELECT 1 FROM workspace_alert_settings`)).toEqual([]);
    expect(await withTenant(asB, (tx) => readInstantEvents(tx, A))).toEqual([...DEFAULT_INSTANT_EVENTS]);
    expect(await withTenant(asB, (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET instant_events='{}'`)).toBe(0);
    await expect(withTenant(asB, (tx) => tx.$executeRaw`INSERT INTO workspace_alert_settings(account_id) VALUES(${A}::uuid)`)).rejects.toThrow();
  });

  it('the worker reads and cannot write', async () => {
    const worker = { accountId: A, role: 'owner' as const };
    expect(await withTenant(worker, (tx) => readInstantEvents(tx, A), getWorkerPrisma())).toEqual(['usage_limit']);
    await expect(withTenant(worker, (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET instant_events='{}'`, getWorkerPrisma())).rejects.toThrow();
  });

  it('stores only known shapes', async () => {
    for (const sql of ["instant_events=ARRAY['Bad value']", "failure_summary='hourly'"])
      await expect(all(`UPDATE workspace_alert_settings SET ${sql} WHERE account_id=$1`, [A])).rejects.toMatchObject({ code: '23514' });
    expect((await all("SELECT relrowsecurity AS r, relforcerowsecurity AS f FROM pg_class WHERE oid='workspace_alert_settings'::regclass"))[0]).toEqual({ r: true, f: true });
  });
});
