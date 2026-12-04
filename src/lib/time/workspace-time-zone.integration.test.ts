// Workspace time zone on a real PostgreSQL: migration 20261216000000 moves an untouched UTC workspace to
// India time and keeps a configured one on UTC (adding a 'UTC' row for one that had none, so the new code
// default cannot move it); workspaceTimezone reads only the current workspace's zone; saving stores the
// current IANA name and refuses a zone PostgreSQL cannot use.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workspaceTimezone } from '@/lib/analytics/range';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { saveInboxSettings } from '@/lib/inbox/inbox-settings';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
const migration = readFileSync('prisma/migrations/20261216000000_workspace_time_zone_default/migration.sql', 'utf8')
  .replace(/^SET LOCAL lock_timeout.*$/m, '');

let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const hours = JSON.stringify({ mon: [{ start: '09:00', end: '17:00' }] });

describe.skipIf(!ownerUrl || !appUrl)('workspace time zone on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
  });
  afterAll(async () => {
    await db?.end();
    await disconnectDatabases();
  });

  it('moves untouched UTC workspaces to India time and keeps configured ones on UTC', async () => {
    const user = randomUUID();
    const ws = { untouchedRow: randomUUID(), untouchedNoRow: randomUUID(), hours: randomUUID(), report: randomUUID(), berlin: randomUUID() };
    const ids = Object.values(ws);
    await q('BEGIN');
    try {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Zone test','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) SELECT x,'Zone test',$2 FROM unnest($1::uuid[]) x", [ids, user]);
      await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours) VALUES
        ($1,'UTC','{}'::jsonb),($2,'UTC',$4::jsonb),($3,'Europe/Berlin','{}'::jsonb)`, [ws.untouchedRow, ws.hours, ws.berlin, hours]);
      // A scheduled report counts as configured even without a settings row.
      await q(`INSERT INTO report_schedules(account_id,kind,cadence,recipients,created_by,next_run_at)
        VALUES($1,'campaign_summary','weekly',ARRAY[$2::uuid],$2,NOW()+interval '1 day')`, [ws.report, user]);
      await q('INSERT INTO analytics_daily(account_id,day,messages_in) VALUES($1,$3,4),($2,$3,5)', [ws.untouchedRow, ws.hours, '2026-12-01']);

      await q(migration);

      const zones = Object.fromEntries((await q('SELECT account_id::text AS id, timezone FROM workspace_inbox_settings WHERE account_id=ANY($1::uuid[])', [ids]))
        .rows.map((r: { id: string; timezone: string }) => [r.id, r.timezone]));
      expect(zones).toEqual({ [ws.untouchedRow]: 'Asia/Kolkata', [ws.hours]: 'UTC', [ws.report]: 'UTC', [ws.berlin]: 'Europe/Berlin' });
      // The no-row untouched workspace moves through the code default, and new rows default to India time.
      expect((await q("SELECT column_default FROM information_schema.columns WHERE table_name='workspace_inbox_settings' AND column_name='timezone'")).rows[0].column_default)
        .toContain('Asia/Kolkata');
      // UTC-day analytics rows are dropped only for the moved workspace.
      expect((await q('SELECT account_id::text AS id FROM analytics_daily WHERE account_id=ANY($1::uuid[])', [ids])).rows.map((r: { id: string }) => r.id))
        .toEqual([ws.hours]);
    } finally {
      await q('ROLLBACK');
    }
  });

  it('reads only the current workspace zone and stores a canonical, PostgreSQL-known zone', async () => {
    const A = randomUUID(), B = randomUUID(), C = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
    const a: TenantContext = { accountId: A, userId: ownerA, role: 'owner' };
    const b: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
    const c: TenantContext = { accountId: C, userId: ownerB, role: 'owner' };
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Zone', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Zone A',$3),($2,'Zone B',$4),($5,'Zone C',$4)", [A, B, ownerA, ownerB, C]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($5,$4,'owner')", [A, ownerA, B, ownerB, C]);
    try {
      await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'America/New_York')", [B]);
      // A has no row: it gets India time, never B's zone, even when asked for B's id from A's transaction.
      expect(await withTenant(a, (tx) => workspaceTimezone(tx, A))).toBe('Asia/Kolkata');
      expect(await withTenant(a, (tx) => workspaceTimezone(tx, B))).toBe('Asia/Kolkata');
      expect(await withTenant(b, (tx) => workspaceTimezone(tx, B))).toBe('America/New_York');
      // An unusable stored zone falls back to India time.
      await q("INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Not/AZone')", [C]);
      expect(await withTenant(c, (tx) => workspaceTimezone(tx, C))).toBe('Asia/Kolkata');

      const input = { timezone: 'Asia/Calcutta', working_hours: {}, away_message_enabled: false, away_message: null,
        auto_resolve_after_hours: null, sla_first_response_minutes: null };
      expect((await saveInboxSettings(a, input)).timezone).toBe('Asia/Kolkata');
      expect((await q('SELECT timezone FROM workspace_inbox_settings WHERE account_id=$1', [A])).rows[0].timezone).toBe('Asia/Kolkata');
      await expect(saveInboxSettings(a, { ...input, timezone: 'Mars/Base' })).rejects.toMatchObject({ code: 'invalid_timezone' });
      expect(await withTenant(b, (tx) => workspaceTimezone(tx, B))).toBe('America/New_York');
    } finally {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B, C]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
    }
  });
});
