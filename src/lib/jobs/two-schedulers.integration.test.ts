import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encrypt } from '@/lib/whatsapp/encryption';

// v1.1-a: two worker replicas schedule at the same time. Every sweep queues with a time-bucketed
// dedupe key (ON CONFLICT(dedupe_key)), so a second scheduler adds nothing in the same bucket and two
// concurrent schedulers never queue the same job twice. What is separate per replica: handlers.ts and
// the modules it imports statically are re-imported (vi.resetModules), so the in-process throttle
// clocks (lastSchedule) differ. Modules scheduleWork loads by dynamic import are shared between the two,
// as is the database. This proves the dedupe keys hold for the sweeps this seed triggers (the automation
// scheduler and the per-workspace sweeps), not for every possible sweep.

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountId = randomUUID(), userId = randomUUID();
const seed = String(Date.now()).slice(-9);
let owner: pg.Client;
let dbStart: Date;
let savedState: { last_minute: Date } | undefined;
type Scheduler = { scheduleWork: () => Promise<void> };

async function replica(): Promise<Scheduler> {
  vi.resetModules();
  return import('./handlers');
}
const jobsSince = async (since: Date) => (await owner.query(
  'SELECT id, type, tenant_id, payload::text AS payload, dedupe_key FROM jobs WHERE created_at >= $1 ORDER BY id', [since])).rows as
  { id: string; type: string; tenant_id: string | null; payload: string; dedupe_key: string | null }[];

describe.skipIf(!ownerUrl || !workerUrl)('two schedulers at once on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    dbStart = (await owner.query('SELECT clock_timestamp() AS t')).rows[0].t;
    savedState = (await owner.query("SELECT last_minute FROM worker_schedule_state WHERE name='automation.schedule'")).rows[0];
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Two schedulers','test-only-hash')", [userId, `${userId}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Two schedulers',$2)", [accountId, userId]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
    await owner.query(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
      VALUES($1,$2,'Scheduled','new_message_received','{}',true)`, [accountId, userId]);
    await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id)
      VALUES($1,$2,$3,$4,'connected','Sales line',$5)`, [accountId, userId, `86${seed}`, encrypt('test-only-token'), `waba-two-${seed}`]);
  });
  afterAll(async () => {
    vi.useRealTimers();
    if (owner) {
      // Leave nothing behind for suites that run the worker loop afterwards.
      await owner.query('DELETE FROM jobs WHERE created_at >= $1', [dbStart]);
      if (savedState) await owner.query("UPDATE worker_schedule_state SET last_minute=$1 WHERE name='automation.schedule'", [savedState.last_minute]);
      else await owner.query("DELETE FROM worker_schedule_state WHERE name='automation.schedule'");
      await owner.query('DELETE FROM accounts WHERE id=$1', [accountId]);
      await owner.query('DELETE FROM auth_users WHERE id=$1', [userId]);
      await owner.end();
    }
    const { disconnectDatabases } = await import('@/lib/db/prisma');
    await disconnectDatabases();
  });

  it('a second scheduler in the same bucket queues nothing new, and two at once never queue a job twice', async () => {
    // Mid-way through a 30-second bucket, ahead of any minute another suite recorded.
    const base = Math.max(Date.now(), savedState ? new Date(savedState.last_minute).getTime() : 0);
    const start = Math.ceil(base / 60_000) * 60_000 + 60_000 + 15_000;
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const a = await replica();
      await a.scheduleWork();
      const afterA = await jobsSince(dbStart);
      expect(afterA.some((j) => j.type === 'automation.schedule' && j.tenant_id === accountId)).toBe(true);
      const b = await replica();
      await b.scheduleWork();
      expect((await jobsSince(dbStart)).map((j) => j.id)).toEqual(afterA.map((j) => j.id));

      // 25 hours later both replicas schedule at once.
      const round2 = (await owner.query('SELECT clock_timestamp() AS t')).rows[0].t as Date;
      vi.setSystemTime(start + 25 * 3_600_000);
      await Promise.all([a.scheduleWork(), b.scheduleWork()]);
      const created = await jobsSince(round2);
      expect(created.some((j) => j.type === 'automation.schedule' && j.tenant_id === accountId)).toBe(true);
      // Every sweep job carries a dedupe key, so a racing replica's insert hits ON CONFLICT.
      expect(created.filter((j) => !j.dedupe_key).map((j) => j.type)).toEqual([]);
      // No (type, workspace) was queued twice, whatever the payload (a differing timestamp field
      // must not hide a double queue). The automation scheduler's catch-up is the one sweep that
      // queues several minutes per workspace (its payload is the minute), and the health sync queues
      // one job per number (its payload is the number); for those, each payload once.
      const perItem = new Set(['automation.schedule', 'whatsapp.health_sync']);
      const seen = new Map<string, number>();
      for (const j of created) {
        const k = perItem.has(j.type) ? `${j.type}|${j.tenant_id}|${j.payload}` : `${j.type}|${j.tenant_id}`;
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      expect([...seen].filter(([, n]) => n > 1).map(([k]) => k)).toEqual([]);
      const [state] = (await owner.query("SELECT last_minute FROM worker_schedule_state WHERE name='automation.schedule'")).rows;
      expect(new Date(state.last_minute).getTime()).toBe(Math.floor((start + 25 * 3_600_000) / 60_000) * 60_000);
    } finally {
      errors.mockRestore();
      vi.useRealTimers();
    }
  });
});
