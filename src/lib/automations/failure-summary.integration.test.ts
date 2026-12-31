// v1.3-d on PostgreSQL: what is counted, who is told, once per local day, tenancy, the scheduler and the setting's RLS.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { DEFAULT_INSTANT_EVENTS } from '@/lib/notifications/alert-settings';
import { loadFailureSummary, runFailureSummary, saveFailureSummary, scheduleFailureSummaries } from './failure-summary';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), C = randomUUID();
const ownerA: string = randomUUID(), adminA = randomUUID(), agentA = randomUUID(), viewerA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, adminA, agentA, viewerA, ownerB];
// Monday 09:05 in UTC; both workspaces use UTC unless a test changes it.
const MONDAY = new Date('2027-03-01T09:05:00Z'), TUESDAY = new Date('2027-03-02T09:05:00Z');
const as = (accountId: string, role: TenantContext['role'], userId = ownerA): TenantContext => ({ accountId, userId, role });
let db: pg.Client;
const all = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const id = async (sql: string, params: unknown[]) => (await all(`${sql} RETURNING id`, params))[0].id as string;

const ids: Record<string, { user: string; flow: string; rule: string; sequence: string; message: string; contact: string }> = {};
async function seed(account: string, user: string, label: string) {
  const flow = await id("INSERT INTO flows(account_id,user_id,name,status,trigger_type) VALUES($1,$2,$3,'active','manual')", [account, user, `Flow ${label}`]);
  const rule = await id("INSERT INTO automations(account_id,user_id,name,trigger_type,channel) VALUES($1,$2,$3,'new_message_received','instagram')", [account, user, `Rule ${label}`]);
  const sequence = await id("INSERT INTO sequences(account_id,channel,name) VALUES($1,'whatsapp',$2)", [account, `Sequence ${label}`]);
  const message = await id("INSERT INTO sequence_messages(account_id,sequence_id,position,delay_amount,delay_unit) VALUES($1,$2,1,1,'days')", [account, sequence]);
  const contact = await id("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'14155550100','Private Customer')", [account, user]);
  ids[account] = { user, flow, rule, sequence, message, contact };
}
async function run(account: string, at: string, status = 'failed', handoff = false) {
  const { user, flow } = ids[account];
  const runId = await id('INSERT INTO flow_runs(account_id,flow_id,user_id,status,ended_at) VALUES($1,$2,$3,$4,$5)', [account, flow, user, status, at]);
  if (handoff) await all("INSERT INTO flow_run_events(account_id,flow_run_id,event_type) VALUES($1,$2,'handoff'),($1,$2,'handoff')", [account, runId]);
}
const log = (account: string, at: string, status = 'failed') => all(`INSERT INTO automation_logs(account_id,automation_id,user_id,trigger_event,status,created_at,error_message)
  VALUES($1,$2,$3,'new_message_received',$4,$5,'No address for +14155550100')`, [account, ids[account].rule, ids[account].user, status, at]);
async function step(account: string, at: string, status = 'failed', firstTried = at) {
  const { sequence, message, contact } = ids[account];
  const [existing] = await all('SELECT id FROM sequence_subscriptions WHERE account_id=$1', [account]);
  const subscription = existing?.id ?? await id('INSERT INTO sequence_subscriptions(account_id,sequence_id,contact_id) VALUES($1,$2,$3)', [account, sequence, contact]);
  await all(`INSERT INTO sequence_message_sends(account_id,subscription_id,round_started_at,sequence_id,sequence_message_id,contact_id,status,reason,created_at,updated_at)
    VALUES($1,$2,$8,$4,$5,$6,$7,'provider_rejected',$8,$3)`, [account, subscription, at, sequence, message, contact, status, firstTried]);
}
const replay = (account: string, at: string) => all("INSERT INTO audit_logs(account_id,user_id,action,resource_id,created_at) VALUES($1,$2,'flows.run_replayed','x',$3)", [account, ids[account].user, at]);
const cadence = (account: string, value: string) => all(`INSERT INTO workspace_alert_settings(account_id,failure_summary) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET failure_summary=EXCLUDED.failure_summary`, [account, value]);
const zone = (account: string, value: string) => all(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET timezone=EXCLUDED.timezone`, [account, value]);
const alerts = (account: string) => all("SELECT user_id,title,body,link,dedupe_key FROM notifications WHERE account_id=$1 AND type='automation_summary' ORDER BY user_id", [account]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('failed automations summary on PostgreSQL (v1.3-d)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await all('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await all("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Summary', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await all("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Summary A',$2),($3,'Summary B',$4),($5,'Summary C',$4)", [A, ownerA, B, ownerB, C]);
    await all(`INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($1,$5,'viewer'),($6,$7,'owner')
      ON CONFLICT DO NOTHING`, [A, ownerA, adminA, agentA, viewerA, B, ownerB]);
    await seed(A, ownerA, 'A');
    await seed(B, ownerB, 'B');
  });

  beforeEach(async () => {
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', 'true');
    for (const table of ['notifications', 'notification_email_queue', 'notification_push_queue', 'notification_preferences', 'flow_runs', 'automation_logs',
      'sequence_message_sends', 'workspace_alert_settings', 'audit_logs'])
      await all(`DELETE FROM ${table} WHERE account_id=ANY($1::uuid[])`, [[A, B, C]]);
    await all("DELETE FROM jobs WHERE type='automations.failure_summary'");
    for (const account of [A, B, C]) await zone(account, 'UTC');
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (db) {
      await all('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B, C]]);
      await all('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('tells each owner and admin the period’s counts of their own workspace only', async () => {
    await cadence(A, 'daily');
    await cadence(B, 'daily');
    // In the period (Sunday 09:00 to Monday 09:00).
    await run(A, '2027-03-01T08:00:00Z', 'failed', true);
    await run(A, '2027-02-28T10:00:00Z');
    for (let i = 0; i < 3; i += 1) await log(A, '2027-03-01T07:00:00Z');
    await step(A, '2027-03-01T06:00:00Z');
    await replay(A, '2027-03-01T08:30:00Z');
    // Outside it, or not failed.
    await run(A, '2027-02-28T08:00:00Z');
    await run(A, '2027-03-01T09:01:00Z');
    await run(A, '2027-03-01T08:00:00Z', 'completed');
    await log(A, '2027-02-27T07:00:00Z');
    await log(A, '2027-03-01T07:00:00Z', 'success');
    await step(A, '2027-03-01T05:00:00Z', 'skipped');
    await replay(A, '2027-02-27T08:30:00Z');
    // Another workspace.
    for (let i = 0; i < 5; i += 1) await run(B, '2027-03-01T08:00:00Z', 'failed', true);

    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: true });
    const sent = await alerts(A);
    expect(sent.map((row) => row.user_id)).toEqual([ownerA, adminA].sort());
    for (const row of sent) expect(row).toMatchObject({
      title: '6 automation failures in the last day',
      body: 'Flows: 2 failed runs (1 chat handed to your team). Automations: 3 failed runs. Sequences: 1 failed step. 1 flow run was retried. '
        + 'Most failures: "Rule A" (3), "Flow A" (2), "Sequence A" (1).',
      link: `/instagram/automations/${ids[A].rule}/logs?status=failed`,
      dedupe_key: 'automation-summary:2027-03-01',
    });
    expect(JSON.stringify(sent)).not.toMatch(/4155550100|Private Customer/);
    expect(await alerts(B)).toEqual([]);
  });

  it('sends once per local day, also from two workers at once', async () => {
    await cadence(A, 'daily');
    await run(A, '2027-03-01T08:00:00Z');
    await Promise.all([runFailureSummary(A, MONDAY), runFailureSummary(A, MONDAY)]);
    expect(await runFailureSummary(A, new Date('2027-03-01T20:00:00Z'))).toEqual({ sent: false });
    expect(await alerts(A)).toHaveLength(2);
    await run(A, '2027-03-02T08:00:00Z');
    expect(await runFailureSummary(A, TUESDAY)).toEqual({ sent: true });
    expect(await alerts(A)).toHaveLength(4);
  });

  it('writes nothing without failures, without a cadence, off the weekly day or before 09:00', async () => {
    await cadence(A, 'daily');
    await replay(A, '2027-03-01T08:30:00Z');
    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: false });
    await run(A, '2027-03-01T08:00:00Z');
    await run(B, '2027-03-01T08:00:00Z');
    expect(await runFailureSummary(A, new Date('2027-03-01T08:59:00Z'))).toEqual({ sent: false });
    expect(await runFailureSummary(B, MONDAY)).toEqual({ sent: false }); // never saved
    await cadence(A, 'off');
    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: false });
    await cadence(A, 'weekly');
    expect(await runFailureSummary(A, TUESDAY)).toEqual({ sent: false });
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', '');
    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: false });
    expect([...await alerts(A), ...await alerts(B)]).toEqual([]);
  });

  it('covers seven days on a weekly Monday', async () => {
    await cadence(A, 'weekly');
    await run(A, '2027-02-22T10:00:00Z');
    await run(A, '2027-02-22T08:00:00Z');
    await runFailureSummary(A, MONDAY);
    expect((await alerts(A))[0].title).toBe('1 automation failure in the last week');
  });

  it('leaves a rule run of the last two minutes to the next summary instead of losing it', async () => {
    await cadence(A, 'daily');
    await log(A, '2027-03-01T08:59:00Z');
    expect(await runFailureSummary(A, new Date('2027-03-01T09:00:00Z'))).toEqual({ sent: false });
    expect(await runFailureSummary(A, TUESDAY)).toEqual({ sent: true });
    expect((await alerts(A))[0].title).toBe('1 automation failure in the last day');
  });

  it('does not count an old failed step again when a contact merge touches it', async () => {
    await cadence(A, 'daily');
    await step(A, '2027-03-01T08:00:00Z', 'failed', '2027-02-20T08:00:00Z');
    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: false });
    // First tried before the period, failed in it.
    await step(A, '2027-03-01T08:00:00Z', 'failed', '2027-02-28T08:50:00Z');
    expect(await runFailureSummary(A, MONDAY)).toEqual({ sent: true });
    expect((await alerts(A))[0].title).toBe('1 automation failure in the last day');
  });

  it('runs a queued job through the worker handler for its own workspace', async () => {
    await cadence(A, 'daily');
    await run(A, '2027-03-01T08:00:00Z');
    await run(B, '2027-03-01T08:00:00Z');
    await scheduleFailureSummaries(MONDAY.getTime(), true);
    const [job] = await all("SELECT * FROM jobs WHERE type='automations.failure_summary'");
    vi.useFakeTimers({ toFake: ['Date'], now: MONDAY });
    try { await handleJob(job as Job); } finally { vi.useRealTimers(); }
    expect(await alerts(A)).toHaveLength(2);
    expect(await alerts(B)).toEqual([]);
  });

  it('emails through the digest for a member who chose email', async () => {
    await cadence(A, 'daily');
    await all("INSERT INTO notification_preferences(account_id,user_id,event,in_app,email,push) VALUES($1,$2,'automation_summary',false,true,false)", [A, adminA]);
    await run(A, '2027-03-01T08:00:00Z');
    await runFailureSummary(A, MONDAY);
    expect((await alerts(A)).map((row) => row.user_id)).toEqual([ownerA]);
    expect(await all("SELECT user_id, instant FROM notification_email_queue WHERE account_id=$1 AND event='automation_summary'", [A])).toEqual([{ user_id: adminA, instant: false }]);
  });

  it('queues one job per due workspace and local day', async () => {
    await cadence(A, 'daily');
    await cadence(B, 'off');
    await cadence(C, 'weekly');
    await zone(C, 'America/New_York'); // 04:05 there
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', '');
    expect(await scheduleFailureSummaries(MONDAY.getTime(), true)).toBe(0);
    vi.stubEnv('AUTOMATION_FAILURE_SUMMARY_ENABLED', 'true');
    expect(await scheduleFailureSummaries(MONDAY.getTime(), true)).toBe(1);
    expect(await scheduleFailureSummaries(MONDAY.getTime() + 600_000, true)).toBe(0);
    const queued = () => all("SELECT tenant_id, dedupe_key, payload FROM jobs WHERE type='automations.failure_summary' ORDER BY created_at, dedupe_key");
    expect(await queued()).toEqual([{ tenant_id: A, dedupe_key: `failure-summary:${A}:2027-03-01`, payload: {} }]);
    // 09:05 in New York; the hour changed for C only.
    expect(await scheduleFailureSummaries(new Date('2027-03-01T14:05:00Z').getTime(), true)).toBe(1);
    expect((await queued()).map((job) => job.tenant_id).sort()).toEqual([A, C].sort());
  });

  it('lists workspaces for the worker only', async () => {
    await cadence(A, 'daily');
    await cadence(B, 'off');
    const listed = await getWorkerPrisma().$queryRaw<{ account_id: string; cadence: string; timezone: string }[]>`SELECT * FROM crm_accounts_for_failure_summary()`;
    expect(listed.filter((row) => [A, B, C].some((account) => account === row.account_id))).toEqual([{ account_id: A, cadence: 'daily', timezone: 'UTC' }]);
    await expect(getPrisma().$queryRaw`SELECT * FROM crm_accounts_for_failure_summary()`).rejects.toThrow(/permission denied/);
  });

  it('is set by admins, read by members, and kept apart per workspace', async () => {
    expect(await loadFailureSummary(as(A, 'viewer', viewerA))).toBe('off');
    expect(await saveFailureSummary(as(A, 'admin', adminA), 'weekly')).toBe('weekly');
    expect(await all('SELECT failure_summary, updated_by, instant_events FROM workspace_alert_settings WHERE account_id=$1', [A]))
      .toEqual([{ failure_summary: 'weekly', updated_by: adminA, instant_events: [...DEFAULT_INSTANT_EVENTS] }]);
    await all("UPDATE workspace_alert_settings SET instant_events=ARRAY['flow_failed'] WHERE account_id=$1", [A]);
    await saveFailureSummary(as(A, 'owner'), 'daily');
    expect(await all('SELECT failure_summary, instant_events FROM workspace_alert_settings WHERE account_id=$1', [A])).toEqual([{ failure_summary: 'daily', instant_events: ['flow_failed'] }]);
    expect(await loadFailureSummary(as(A, 'viewer', viewerA))).toBe('daily');
    expect(await all("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='failure_summary.updated' ORDER BY created_at", [A]))
      .toEqual([{ user_id: adminA, metadata: { cadence: 'weekly' } }, { user_id: ownerA, metadata: { cadence: 'daily' } }]);

    for (const role of ['agent', 'viewer'] as const) await expect(saveFailureSummary(as(A, role, agentA), 'off')).rejects.toThrow();
    const other = as(B, 'owner', ownerB);
    expect(await loadFailureSummary(other)).toBe('off');
    expect(await withTenant(other, (tx) => tx.$executeRaw`UPDATE workspace_alert_settings SET failure_summary='off' WHERE account_id=${A}::uuid`)).toBe(0);
    expect(await loadFailureSummary(as(A, 'owner'))).toBe('daily');
  });

  it('has its three indexes, valid', async () => {
    const rows = await all(`SELECT c.relname AS name, i.indisvalid AS valid, pg_get_expr(i.indpred, i.indrelid) AS predicate FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
      WHERE c.relname=ANY($1) ORDER BY 1`, [['flow_runs_account_failed_ended_idx', 'automation_logs_account_created_idx', 'sequence_message_sends_account_failed_idx']]);
    expect(rows).toEqual([
      { name: 'automation_logs_account_created_idx', valid: true, predicate: null },
      { name: 'flow_runs_account_failed_ended_idx', valid: true, predicate: "(status = 'failed'::text)" },
      { name: 'sequence_message_sends_account_failed_idx', valid: true, predicate: "(status = 'failed'::text)" },
    ]);
  });
});
