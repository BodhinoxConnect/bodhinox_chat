// Backlog 316 on PostgreSQL, as the app role: the versions of a flow add up to flowStats, steps and goals per version, a run that
// was moved, a run without a version, and nothing of another workspace. The figures are made by hand.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { FLOW_OUTCOMES } from '@/components/analytics/flow-versions';
import { RUN_STATUSES } from '@/lib/flows/run-inspection';
import { flowReport, NO_VERSION, type FlowReportChoice } from './flow-report';
import { AnalyticsInputError, flowStats, runAnalytics } from './queries';
import { parseRange } from './range';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const [A, B, owner, ownerB, contact, contactB, flow, other, single, flowB] = Array.from({ length: 10 }, () => randomUUID());
const [v1, v2, v3, vOther, vSingle, vB] = Array.from({ length: 6 }, () => randomUUID());
const [bought, oldEvent, boughtB] = Array.from({ length: 3 }, () => randomUUID());
const viewer: TenantContext = { accountId: A, userId: owner, role: 'viewer' };
// Midnight in Kolkata is 18:30 UTC the day before.
const range = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
const SECRET = 'my answer 4711';
let db: pg.Client;
const q = (sql: string, params: unknown[] = []) => db.query(sql, params);
const report = (choice: Partial<FlowReportChoice> = {}, context = viewer) =>
  runAnalytics(context, (tx) => flowReport(tx, context.accountId, range, { flowId: flow, ...choice }));
const node = (node_key: string, node_type: string) => ({ node_key, node_type, config: { text: SECRET }, position_x: 0, position_y: 0 });

/** A run started at `at` that entered the steps after the given seconds. */
async function run(at: string, version: string | null, status: string, steps: [string, number][] = [], of = flow, account = A) {
  const id = randomUUID();
  await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,status,flow_version_id,started_at,vars) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, account, of, account === A ? owner : ownerB, account === A ? contact : contactB, status, version, at, JSON.stringify({ name: SECRET })]);
  for (const [key, after] of steps)
    await q(`INSERT INTO flow_run_events(account_id,flow_run_id,event_type,node_key,payload,created_at) VALUES($1,$2,'node_entered',$3,$4,$5::timestamptz + $6 * interval '1 second')`,
      [account, id, key, JSON.stringify({ reply: SECRET }), at, after]);
  return id;
}
const convert = (runId: string, type: string, at: string, nodeKey = 'pay', account = A) =>
  q(`INSERT INTO conversion_event_log(account_id,event_type_id,flow_run_id,node_key,channel,occurred_at) VALUES($1,$2,$3,$4,'whatsapp',$5)`, [account, type, runId, nodeKey, at]);

describe.skipIf(!ownerUrl || !appUrl)('flow report on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Flow report', 'test-only-hash' FROM unnest($1::uuid[]) x", [[owner, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Flow report A',$2),($3,'Flow report B',$4)", [A, owner, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, owner, B, ownerB]);
    await q("INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,'A','919800000001'),($4,$5,$6,'B','919800000002')", [contact, A, owner, contactB, B, ownerB]);
    await q(`INSERT INTO flows(id,account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'Shop','keyword','active'),($4,$2,$3,'Other','keyword','active'),
      ($5,$2,$3,'Single','keyword','paused'),($6,$7,$8,'B','keyword','active')`, [flow, A, owner, other, single, flowB, B, ownerB]);
    const version = (id: string, of: string, n: number, nodes: unknown[], account = A) =>
      q(`INSERT INTO flow_versions(id,account_id,flow_id,version,trigger_type,trigger_config,fallback_policy,channel_scope,nodes) VALUES($1,$2,$3,$4,'keyword','{}','{}','whatsapp',$5)`,
        [id, account, of, n, JSON.stringify(nodes)]);
    await version(v1, flow, 1, [node('start', 'start'), node('ask', 'send_buttons')]);
    await version(v2, flow, 2, [node('start', 'start'), node('ask', 'send_buttons'), node('old', 'send_message')]);
    await version(v3, flow, 3, [node('start', 'start'), node('ask', 'send_buttons'), node('pay', 'send_message')]);
    await version(vOther, other, 1, [node('start', 'start')]);
    await version(vSingle, single, 1, [node('start', 'start')]);
    await version(vB, flowB, 1, [node('start', 'start')], B);
    for (const [f, v] of [[flow, v3], [other, vOther], [single, vSingle], [flowB, vB]]) await q('UPDATE flows SET published_version_id=$1 WHERE id=$2', [v, f]);
    await q("INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type) VALUES($1,$2,'start','start'),($1,$2,'draft','send_message'),($1,$3,'draft','send_message')", [A, flow, single]);
    await q(`INSERT INTO conversion_event_types(id,account_id,name,archived_at) VALUES($1,$2,'=Bought',NULL),($3,$2,'Older',now()),($4,$5,'B bought',NULL)`, [bought, A, oldEvent, boughtB, B]);

    // Version 3, five runs. `pay` after 60, 120 and 600 seconds; a step that came back counts once, with its first time.
    const paid = await run('2026-10-02T10:00:00Z', v3, 'completed', [['start', 0], ['ask', 1], ['pay', 60], ['pay', 900]]);
    const late = await run('2026-10-03T10:00:00Z', v3, 'handed_off', [['start', 0], ['ask', 1], ['pay', 120]]);
    await run('2026-10-04T10:00:00Z', v3, 'timed_out', [['start', 0], ['ask', 1]]);
    await run('2026-10-05T10:00:00Z', v3, 'cancelled', [['start', 0]]);
    // Started on version 2 and moved while it waited: it counts under 3 with the step only 2 has.
    await run('2026-10-06T10:00:00Z', v3, 'active', [['start', 0], ['old', 5], ['ask', 10], ['pay', 600]]);
    // Version 2, two runs.
    await run('2026-10-02T11:00:00Z', v2, 'completed', [['start', 0], ['ask', 1], ['old', 30]]);
    await run('2026-10-02T12:00:00Z', v2, 'failed', [['start', 0]]);
    // A person replied while it waited: a status of its own, not a hand-over.
    await run('2026-10-02T12:30:00Z', v2, 'paused_by_agent', [['start', 0]]);
    // Version 1 and without a version, one run each.
    await run('2026-10-02T13:00:00Z', v1, 'completed', [['start', 0]]);
    await run('2026-10-02T14:00:00Z', null, 'failed', [['start', 0], ['removed', 3]]);
    // The first moment of the range in Kolkata counts; the moment before and the first one after do not.
    await run('2026-09-30T18:30:00Z', v1, 'completed');
    await run('2026-09-30T18:29:59Z', v1, 'completed');
    await run('2026-10-07T18:30:00Z', v3, 'completed', [['pay', 5]]);
    // Two steps of one run logged the event: one run, the first time. The second run logged it after the range.
    await convert(paid, bought, '2026-10-02T10:10:00Z');
    await convert(paid, bought, '2026-10-02T10:05:00Z', 'ask');
    await convert(late, bought, '2026-10-20T10:00:00Z');
    await convert(late, oldEvent, '2026-10-03T10:01:00Z');
    const foreign = await run('2026-10-02T10:00:00Z', vOther, 'completed', [['start', 0]], other);
    await convert(foreign, bought, '2026-10-02T10:01:00Z');
    await run('2026-10-02T10:00:00Z', vSingle, 'completed', [['start', 0]], single);
    const inB = await run('2026-10-02T10:00:00Z', vB, 'completed', [['start', 0]], flowB, B);
    await convert(inB, boughtB, '2026-10-02T10:01:00Z', 'pay', B);
  });

  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[owner, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('has a figure for every status the database allows', async () => {
    const [{ rule }] = (await q("SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conname='flow_runs_status_check'")).rows;
    // A new status needs a figure in flowReport, flowStats and FLOW_OUTCOMES.
    expect([...rule.matchAll(/'([a-z_]+)'/g)].map((m: string[]) => m[1]).sort()).toEqual([...RUN_STATUSES].sort());
    expect(RUN_STATUSES).toHaveLength(FLOW_OUTCOMES.length - 1);
  });

  it('compares the live version with the one before, and all versions together are the present figures', async () => {
    const { versions, compared } = await report();
    expect(compared).toEqual([v3, v2]);
    const zero = { started: 0, completed: 0, handedOff: 0, timedOut: 0, pausedByAgent: 0, failed: 0, cancelled: 0, active: 0 };
    expect(versions).toEqual([
      { ...zero, id: v3, version: 3, live: true, started: 5, completed: 1, handedOff: 1, timedOut: 1, cancelled: 1, active: 1 },
      { ...zero, id: v2, version: 2, live: false, started: 3, completed: 1, pausedByAgent: 1, failed: 1 },
      { ...zero, id: v1, version: 1, live: false, started: 2, completed: 2 },
      { ...zero, id: NO_VERSION, version: null, live: false, started: 1, failed: 1 },
    ]);
    for (const v of versions) expect(FLOW_OUTCOMES.slice(1).reduce((n, key) => n + v[key], 0)).toBe(v.started);
    const present = await runAnalytics(viewer, (tx) => flowStats(tx, A, range, flow));
    const sum = Object.fromEntries(Object.keys(zero).map((key) => [key, versions.reduce((n, v) => n + v[key as keyof typeof zero], 0)]));
    expect({ ...sum, dropOff: present.dropOff }).toMatchObject(present);
  });

  it('counts the runs that got to each step once, and says which version has the step', async () => {
    const { steps } = await report();
    expect(steps).toEqual([
      { nodeKey: 'start', nodeType: 'start', has: [true, true], runs: [5, 3] },
      { nodeKey: 'ask', nodeType: 'send_buttons', has: [true, true], runs: [4, 1] },
      { nodeKey: 'pay', nodeType: 'send_message', has: [true, false], runs: [3, 0] },
      // The moved run got here on version 2.
      { nodeKey: 'old', nodeType: 'send_message', has: [false, true], runs: [1, 1] },
    ]);
  });

  it('shows runs without a version beside the draft they were made from', async () => {
    const { compared, steps } = await report({ first: NO_VERSION, second: v1 });
    expect(compared).toEqual([NO_VERSION, v1]);
    expect(steps).toEqual([
      { nodeKey: 'start', nodeType: 'start', has: [true, true], runs: [1, 1] },
      { nodeKey: 'removed', nodeType: null, has: [false, false], runs: [1, 0] },
      { nodeKey: 'draft', nodeType: 'send_message', has: [true, false], runs: [0, 0] },
      { nodeKey: 'ask', nodeType: 'send_buttons', has: [false, true], runs: [0, 0] },
    ]);
  });

  it('shows one version alone, and calls no version of a paused flow live', async () => {
    const { compared, versions, steps } = await report({ flowId: single });
    expect(compared).toEqual([vSingle]);
    // The draft has a step more, which is no part of what is shown.
    expect(steps.map((s) => s.nodeKey)).toEqual(['start']);
    expect(versions.map((v) => [v.id, v.live, v.started])).toEqual([[vSingle, false, 1]]);
  });

  it('measures a goal: a step, or a conversion event this flow logged', async () => {
    expect((await report()).goal).toBeNull();
    expect((await report({ goal: 'step:pay' })).goal).toEqual({ key: 'step:pay', reached: [3, 0], medianSeconds: [120, null] });
    // 300 seconds, and 17 days: the middle of both.
    expect((await report({ goal: `event:${bought.toUpperCase()}` })).goal).toEqual({ key: `event:${bought}`, reached: [2, 0], medianSeconds: [(300 + 17 * 86_400) / 2, null] });
    expect((await report({ goal: `event:${oldEvent}` })).goal).toEqual({ key: `event:${oldEvent}`, reached: [1, 0], medianSeconds: [60, null] });
    expect((await report()).events).toEqual([{ id: bought, name: '=Bought', archived: false }, { id: oldEvent, name: 'Older', archived: true }]);
  });

  it('holds no answer of a customer and no text of a step', async () => {
    expect(JSON.stringify(await report({ goal: 'step:pay' }))).not.toContain(SECRET);
  });

  it('refuses what is not in this flow, this workspace or the form expected', async () => {
    for (const choice of [{ flowId: null }, { flowId: 'x' }, { flowId: flowB }, { first: vOther }, { first: vB }, { first: v3, second: vB }, { first: v3, second: v3 },
      { first: 'x' }, { goal: `event:${boughtB}` }, { goal: 'event:x' }, { goal: 'step:' }, { goal: 'step:pay\0' }, { goal: `step:${'x'.repeat(201)}` }, { goal: 'other' }])
      await expect(report(choice), JSON.stringify(choice)).rejects.toThrow(AnalyticsInputError);
  });

  it('gives another workspace nothing, also when its code asks for this one', async () => {
    const contextB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
    const text = JSON.stringify(await report({ flowId: flowB, goal: `event:${boughtB}` }, contextB));
    for (const id of [flow, v1, v2, v3, bought, oldEvent]) expect(text).not.toContain(id);
    await expect(runAnalytics(contextB, (tx) => flowReport(tx, A, range, { flowId: flow }))).rejects.toThrow(AnalyticsInputError);
  });
});
