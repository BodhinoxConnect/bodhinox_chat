// v1.3-i on PostgreSQL: which deals get a closing task, once per deal and close date under two workers, stale ones
// cancelled, the owner notified once through the task reminders, nothing across workspaces and nothing while the switch
// is off. Runs against the disposable test database only.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import type { QuerySpec } from '@/lib/data/types';
import { withTenant } from '@/lib/db/tenant';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { executeQuery } from '@/lib/repositories/crm';
import { listLeadTasks, updateLeadTask } from './core';
import { DEAL_CLOSING_JOB, runDealClosingReminders, scheduleDealClosingReminders } from './deal-closing';
import { runTaskReminders } from './reminders';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const ownerA = randomUUID(), agentA = randomUUID(), goneA = randomUUID(), ownerB = randomUUID();
const users = [ownerA, agentA, goneA, ownerB];
const asOwner = { accountId: A, userId: ownerA, role: 'owner' as const };
const asAgent = { accountId: A, userId: agentA, role: 'agent' as const };
const asB = { accountId: B, userId: ownerB, role: 'owner' as const };
/** 10:00 in India, the default workspace time zone. */
const NOW = new Date('2027-03-02T04:30:00Z');
const TODAY = '2027-03-02';
let owner: pg.Client;
let phone = 0;
const ids = { pipeA: '', stageA: '', pipeB: '', stageB: '', contactA: '', profileAgent: '' };

const one = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
const contact = () => one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'Asha')", [A, ownerA, `9197${String(Date.now()).slice(-7)}${phone++}`]);
const deal = (over: { title?: string; close?: string | null; status?: string; pipeline?: string; stage?: string; contact?: string; assigned?: string | null; by?: string } = {}) =>
  one(`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,expected_close_date,status,assigned_to) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [A, over.by ?? ownerA, over.pipeline ?? ids.pipeA, over.stage ?? ids.stageA, over.contact ?? ids.contactA, over.title ?? 'Villa',
      over.close === undefined ? TODAY : over.close, over.status ?? 'open', over.assigned ?? null]);
const tasks = async (dealId: string) => (await owner.query(`SELECT id::text, kind, title, status, due_at, closing_date::text, remind_at, assigned_to::text, created_by,
  contact_id::text, conversation_id, about_chat FROM tasks WHERE deal_id=$1 ORDER BY created_at, closing_date`, [dealId])).rows;
const days = (value: number | null, pipeline = ids.pipeA) => owner.query('UPDATE pipelines SET closing_reminder_days=$2 WHERE id=$1', [pipeline, value]);
const run = (account = A) => runDealClosingReminders(account, NOW);
const notices = async (taskId: string) => (await owner.query('SELECT user_id::text, type, title, body FROM notifications WHERE link=$1', [`/tasks?task=${taskId}`])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('deal closing reminders on PostgreSQL (v1.3-i)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const role = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (role[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Closing test', 'test-only-hash' FROM unnest($1::uuid[]) x", [users]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Closing A',$2),($3,'Closing B',$4)", [A, ownerA, B, ownerB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')", [A, ownerA, agentA, B, ownerB]);
    // A deal's assignee is a profile id; this agent's home workspace is another one.
    ids.profileAgent = await one("INSERT INTO profiles(user_id,account_id,account_role,full_name,email) VALUES($1,$2,'agent','Agent','a@example.invalid')", [agentA, B]);
    for (const [key, account, user] of [['A', A, ownerA], ['B', B, ownerB]] as const) {
      ids[`pipe${key}`] = await one("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales')", [account, user]);
      ids[`stage${key}`] = await one("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,'Lead',0)", [account, ids[`pipe${key}`]]);
    }
    ids.contactA = await contact();
  });
  beforeEach(async () => {
    vi.stubEnv('TASKS_ON_LEADS_ENABLED', 'true');
    await owner.query('DELETE FROM tasks WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await owner.query('DELETE FROM deals WHERE account_id=ANY($1::uuid[])', [[A, B]]);
    await days(3);
    await days(null, ids.pipeB);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [users]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('makes one task for an open deal closing within the pipeline\'s days, and none for any other', async () => {
    const due = await deal({ close: '2027-03-05', assigned: ids.profileAgent });
    const quiet = await one("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Quiet')", [A, ownerA]);
    const stage = await one("INSERT INTO pipeline_stages(account_id,pipeline_id,name,position) VALUES($1,$2,'Lead',0)", [A, quiet]);
    const others = [await deal({ close: '2027-03-06' }), await deal({ close: '2027-03-01' }), await deal({ close: null }),
      await deal({ status: 'won' }), await deal({ status: 'lost' }), await deal({ pipeline: quiet, stage })];
    expect(await run()).toBe(1);
    const [task] = await tasks(due);
    expect(task).toMatchObject({ kind: 'deal_closing', title: 'Villa', status: 'open', closing_date: '2027-03-05', assigned_to: agentA,
      created_by: null, contact_id: ids.contactA, conversation_id: null, about_chat: false });
    expect(task.due_at.toISOString()).toBe('2027-03-05T00:00:00.000Z');
    expect(task.remind_at).toBeInstanceOf(Date);
    for (const id of others) expect(await tasks(id)).toEqual([]);
  });

  it('0 days means only on the day, and the day is the workspace\'s', async () => {
    await days(0);
    const today = await deal(), tomorrow = await deal({ close: '2027-03-03' });
    expect(await run()).toBe(1);
    expect([await tasks(today), await tasks(tomorrow)].map((t) => t.length)).toEqual([1, 0]);
    // 20:00 UTC is already the next day in India.
    expect(await runDealClosingReminders(A, new Date('2027-03-02T20:00:00Z'))).toBe(1);
    expect(await tasks(tomorrow)).toHaveLength(1);
  });

  it('a number or nothing as the title becomes a neutral one', async () => {
    const number = await deal({ title: '+91 98765 43210' }), blank = await deal({ title: ' ' });
    await run();
    expect([(await tasks(number))[0].title, (await tasks(blank))[0].title]).toEqual(['Deal', 'Deal']);
  });

  it('is made once, under two workers, again later, and after a member moved its due day', async () => {
    const id = await deal();
    const made = await Promise.all([run(), run()]);
    expect(made[0] + made[1]).toBe(1);
    const [task] = await tasks(id);
    await withTenant(asAgent, (tx) => updateLeadTask(tx, A, task.id, { due_at: '2027-03-09T00:00:00.000Z' }));
    expect(await run()).toBe(0);
    expect(await tasks(id)).toMatchObject([{ id: task.id, status: 'open' }]);
    await expect(owner.query("INSERT INTO tasks(account_id,kind,title,deal_id,closing_date) VALUES($1,'deal_closing','x',$2,$3)", [A, id, TODAY]))
      .rejects.toThrow('tasks_deal_closing_key');
  });

  it('a workspace with more deals than one batch gets them all', async () => {
    await owner.query(`INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title,expected_close_date) SELECT $1,$2,$3,$4,'Bulk ' || n,$5 FROM generate_series(1,501) n`,
      [A, ownerA, ids.pipeA, ids.stageA, TODAY]);
    expect(await run()).toBe(501);
    expect(await run()).toBe(0);
  });

  it('cancels the open task of a deal that moved, closed or was deleted, and leaves a done one', async () => {
    const [moved, won, deleted, done, kept] = [await deal(), await deal(), await deal(), await deal(), await deal()];
    await run();
    const [gone] = await tasks(deleted);
    await owner.query("UPDATE tasks SET status='done' WHERE deal_id=$1", [done]);
    await owner.query("UPDATE deals SET expected_close_date='2027-03-04' WHERE id=$1", [moved]);
    await owner.query("UPDATE deals SET status='won' WHERE id=ANY($1::uuid[])", [[won, done]]);
    await owner.query('DELETE FROM deals WHERE id=$1', [deleted]);
    expect(await run()).toBe(1);
    expect((await tasks(moved)).map((t) => [t.closing_date, t.status])).toEqual(expect.arrayContaining([[null, 'cancelled'], ['2027-03-04', 'open']]));
    expect(await tasks(moved)).toHaveLength(2);
    expect((await tasks(won)).map((t) => t.status)).toEqual(['cancelled']);
    expect((await owner.query('SELECT status FROM tasks WHERE id=$1', [gone.id])).rows).toEqual([{ status: 'cancelled' }]);
    expect((await tasks(done)).map((t) => t.status)).toEqual(['done']);
    expect((await tasks(kept)).map((t) => t.status)).toEqual(['open']);
  });

  it('a deal reopened, or moved away and back, gets one open task and one new reminder; not after a member closed it', async () => {
    const [reopened, back, done, dropped] = [await deal(), await deal(), await deal(), await deal()];
    const all = [reopened, back, done, dropped];
    const close = (date: string) => owner.query('UPDATE deals SET expected_close_date=$2 WHERE id=ANY($1::uuid[])', [[back, done, dropped], date]);
    expect(await run()).toBe(4);
    expect(await runTaskReminders(A)).toBe(4);
    await withTenant(asAgent, async (tx) => {
      await updateLeadTask(tx, A, (await tasks(done))[0].id, { status: 'done' });
      await updateLeadTask(tx, A, (await tasks(dropped))[0].id, { status: 'cancelled' });
    });
    await owner.query("UPDATE deals SET status='won' WHERE id=$1", [reopened]);
    await close('2027-04-20');
    expect(await run()).toBe(0);
    for (const id of all) expect((await tasks(id)).filter((t) => t.status === 'open')).toEqual([]);
    await owner.query("UPDATE deals SET status='open' WHERE id=$1", [reopened]);
    await close(TODAY);
    const made = await Promise.all([run(), run()]);
    expect(made[0] + made[1]).toBe(2);
    expect(await runTaskReminders(A)).toBe(2);
    for (const id of [reopened, back]) {
      const open = (await tasks(id)).filter((t) => t.status === 'open');
      expect(open).toMatchObject([{ closing_date: TODAY }]);
      expect(await notices(open[0].id)).toHaveLength(1);
    }
    expect((await tasks(done)).map((t) => t.status)).toEqual(['done']);
    expect((await tasks(dropped)).map((t) => t.status)).toEqual(['cancelled']);
    expect(await run()).toBe(0);
  });

  it('notifies the deal\'s assignee, else its creator, else owners and admins, once and without the title', async () => {
    const assigned = await deal({ title: 'Secret villa', assigned: ids.profileAgent }), made = await deal({ by: agentA }), nobody = await deal({ by: goneA });
    await run();
    const [a, m, n] = [(await tasks(assigned))[0], (await tasks(made))[0], (await tasks(nobody))[0]];
    expect([a, m, n].map((t) => t.assigned_to)).toEqual([agentA, agentA, null]);
    expect(await runTaskReminders(A)).toBe(3);
    expect(await notices(a.id)).toEqual([{ user_id: agentA, type: 'task_due', title: 'Task reminder', body: null }]);
    expect((await notices(m.id)).map((x) => x.user_id)).toEqual([agentA]);
    expect((await notices(n.id)).map((x) => x.user_id)).toEqual([ownerA]);
    expect(await run()).toBe(0);
    expect(await runTaskReminders(A)).toBe(0);
    expect(await notices(a.id)).toHaveLength(1);
  });

  it('stays inside its workspace, and only the worker may list the workspaces', async () => {
    const mine = await deal();
    await days(3, ids.pipeB);
    const theirs = await one("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,title,expected_close_date) VALUES($1,$2,$3,$4,'Theirs',$5)", [B, ownerB, ids.pipeB, ids.stageB, TODAY]);
    expect(await run()).toBe(1);
    expect(await tasks(theirs)).toEqual([]);
    const [task] = await tasks(mine);
    expect(await withTenant(asB, (tx) => listLeadTasks(tx, B, { dealId: mine }))).toEqual([]);
    expect((await withTenant(asAgent, (tx) => listLeadTasks(tx, A, { dealId: mine }))).map((t) => t.id)).toEqual([task.id]);
    const listed = await getWorkerPrisma().$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_deal_closing_reminder_accounts()`;
    expect(listed.map((r) => r.account_id)).toEqual(expect.arrayContaining([A, B]));
    expect(Object.keys(listed[0]).sort()).toEqual(['account_id', 'timezone']);
    await expect(withTenant(asOwner, (tx) => tx.$queryRaw`SELECT * FROM crm_deal_closing_reminder_accounts()`)).rejects.toThrow(/permission denied|42501/i);
  });

  it('queues one job a day for a workspace that asked; with the switch off neither queues nor writes', async () => {
    const jobs = async (account: string) => (await owner.query('SELECT dedupe_key FROM jobs WHERE tenant_id=$1 AND type=$2', [account, DEAL_CLOSING_JOB])).rows.map((r) => r.dedupe_key);
    const id = await deal();
    vi.stubEnv('TASKS_ON_LEADS_ENABLED', '');
    expect(await scheduleDealClosingReminders(NOW.getTime(), true)).toBe(0);
    expect(await run()).toBe(0);
    expect([await jobs(A), await tasks(id)]).toEqual([[], []]);
    vi.stubEnv('TASKS_ON_LEADS_ENABLED', 'true');
    await scheduleDealClosingReminders(NOW.getTime(), true);
    await scheduleDealClosingReminders(NOW.getTime() + 600_000, true);
    expect(await jobs(A)).toEqual([`deal-closing:${A}:${TODAY}`]);
    expect(await jobs(B)).toEqual([]);
  });

  it('still cleans up after the last reminder is turned off, then stops asking for the workspace', async () => {
    const listed = async () => (await withTenant({ accountId: A, role: 'owner' }, (tx) => tx.$queryRaw<{ account_id: string }[]>`
      SELECT account_id::text FROM crm_deal_closing_reminder_accounts()`, getWorkerPrisma())).map((r) => r.account_id);
    const [won, lost, moved, deleted] = [await deal(), await deal(), await deal(), await deal()];
    expect(await run()).toBe(4);
    const taskIds = (await owner.query('SELECT id FROM tasks WHERE account_id=$1', [A])).rows.map((r) => r.id);
    await days(null);
    await owner.query("UPDATE deals SET status='won' WHERE id=$1", [won]);
    await owner.query("UPDATE deals SET status='lost' WHERE id=$1", [lost]);
    await owner.query("UPDATE deals SET expected_close_date='2027-04-04' WHERE id=$1", [moved]);
    await owner.query('DELETE FROM deals WHERE id=$1', [deleted]);
    expect(await listed()).toContain(A);
    expect(await listed()).not.toContain(B);
    expect(await run()).toBe(0);
    expect((await owner.query('SELECT DISTINCT status FROM tasks WHERE id=ANY($1::uuid[])', [taskIds])).rows).toEqual([{ status: 'cancelled' }]);
    expect(await listed()).not.toContain(A);
  });

  it('the open closing tasks have their own index', async () => {
    const { rows } = await owner.query("SELECT indexdef FROM pg_indexes WHERE indexname='tasks_deal_closing_open_idx'");
    expect(rows[0]?.indexdef).toMatch(/\(account_id\) WHERE .*deal_closing.*open/);
  });

  it('only an admin of the workspace sets a pipeline\'s days, within 0 to 30', async () => {
    const save = async (who: typeof asOwner | typeof asAgent, value: number | null) => (await executeQuery(
      { resource: 'pipelines', operation: 'update', values: { closing_reminder_days: value }, filters: [{ field: 'id', op: 'eq', value: ids.pipeA }] } as QuerySpec, who, true)
      .catch((error: unknown) => ({ error }))).error;
    const stored = async () => (await owner.query('SELECT closing_reminder_days AS d FROM pipelines WHERE id=$1', [ids.pipeA])).rows[0].d;
    expect(await save(asOwner, 7)).toBeNull();
    expect(await stored()).toBe(7);
    await save(asAgent, 1);
    await save(asB, 1);
    for (const bad of [-1, 31]) expect(await save(asOwner, bad)).toBeTruthy();
    expect(await stored()).toBe(7);
    expect(await save(asOwner, null)).toBeNull();
    expect(await stored()).toBeNull();
    expect((await owner.query("SELECT convalidated FROM pg_constraint WHERE conname='pipelines_closing_reminder_days_check'")).rows).toEqual([{ convalidated: true }]);
  });

  it('erasing the contact deletes the closing task of their deal', async () => {
    const person = await contact(), id = await deal({ contact: person });
    await run();
    const [task] = await tasks(id);
    await runContactErasure(A, { contactId: person });
    expect((await owner.query('SELECT 1 FROM tasks WHERE id=$1', [task.id])).rows).toEqual([]);
  });
});
