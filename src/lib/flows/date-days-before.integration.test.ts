// Backlog 73 on a real PostgreSQL: a contact_date flow that starts days before the date. Proves the
// right day (yearly and one-time, 29 February, the turn of the year, 1 and 365 days, workspace time
// zones and clock changes), once per date (hourly sweeps, two workers, a late sweep, 7 days changed
// to 3 or to the day itself), that the switch off starts nothing and never falls back to the day,
// that "on the day" flows keep their records, keys and jobs, consent and blocks, and two workspaces.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';

vi.mock('@/lib/webhooks/deliver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { startEventRun } from './engine';
import { FLOW_DATE_START_JOB, handleFlowDateStart, handleFlowDateSweep } from './contact-event-start';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phones = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);

type Workspace = { id: string; userId: string; field: string };
const created: { account: string; user: string }[] = [];

/** A fresh workspace per test, so no sweep sees another test's flows. */
async function workspace(timezone: string): Promise<Workspace> {
  const id = randomUUID(), userId = randomUUID();
  await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid, $1::text || '@example.invalid', 'B73', 'test-only-hash')", [userId]);
  await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'B73',$2)", [id, userId]);
  created.push({ account: id, user: userId });
  await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, userId]);
  await q('INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET timezone=EXCLUDED.timezone', [id, timezone]);
  const field = (await q("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,'Birthday','date') RETURNING id", [id, userId])).rows[0].id as string;
  return { id, userId, field };
}

const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'end' } }, { node_key: 'end', node_type: 'end', config: {} }];

/** A live date flow, straight in SQL (as the publish writes it). */
async function dateFlow(w: Workspace, settings: Record<string, unknown>): Promise<string> {
  const cfg = { field_id: w.field, ...settings };
  const flow = (await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,'Date flow','contact_date',$3,'start','whatsapp') RETURNING id`, [w.id, w.userId, cfg])).rows[0].id as string;
  await publish(w, flow, cfg, 1);
  return flow;
}
async function publish(w: Workspace, flow: string, cfg: Record<string, unknown>, number: number) {
  const version = (await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by) VALUES($1,$2,$3,'contact_date',$4,'start','{}'::jsonb,'whatsapp',$5,$6) RETURNING id`,
  [w.id, flow, number, cfg, JSON.stringify(nodes), w.userId])).rows[0].id as string;
  await q("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
}
async function person(w: Workspace, date: string): Promise<string> {
  const id = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [id, w.id, w.userId, 'C', `1416${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status,last_message_at) VALUES($1,$2,$3,$4,'open',now())", [randomUUID(), w.id, w.userId, id]);
  await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [w.id, id, w.field, date]);
  return id;
}
const sweep = (w: Workspace, at: string) => handleFlowDateSweep(w.id, new Date(at));
const jobsOf = async (flow: string) => (await q("SELECT payload, dedupe_key FROM jobs WHERE type=$1 AND payload->>'flowId'=$2 ORDER BY payload->>'occurrence'",
  [FLOW_DATE_START_JOB, flow])).rows as { payload: Record<string, unknown>; dedupe_key: string }[];
const datesOf = async (flow: string) => (await jobsOf(flow)).map((job) => job.payload.occurrence);
const records = async (flow: string) => (await q('SELECT occurrence_key FROM flow_date_trigger_fires WHERE flow_id=$1 ORDER BY 1', [flow])).rows.map((r) => r.occurrence_key);
const start = (w: Workspace, payload: Record<string, unknown>) => withJobScope({ accountId: w.id, role: 'owner' }, () => handleFlowDateStart(w.id, payload));
const startKeys = async (flow: string) => (await q('SELECT start_key FROM flow_runs WHERE flow_id=$1', [flow])).rows.map((r) => r.start_key);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Date flows that start days before the date (backlog 73) on PostgreSQL', { timeout: 240_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
  });
  beforeEach(() => {
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
    vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', 'true');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      const accounts = created.map((c) => c.account);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]).catch(() => undefined);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [accounts]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [accounts]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [created.map((c) => c.user)]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a yearly date over the turn of the year: a week before, from the hour, once a year, never on the day', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true, days_before: 7 });
    const contact = await person(w, '1990-01-03');
    expect(await sweep(w, '2026-12-26T12:00:00Z')).toBe(0); // 8 days before
    expect(await sweep(w, '2026-12-27T03:29:00Z')).toBe(0); // 08:59 in India
    expect(await sweep(w, '2026-12-27T03:30:00Z')).toBe(1); // 09:00
    for (const later of ['2026-12-27T04:30:00Z', '2026-12-28T06:00:00Z', '2027-01-02T06:00:00Z', '2027-01-03T06:00:00Z', '2027-01-04T06:00:00Z']) {
      expect(await sweep(w, later)).toBe(0);
    }
    const [job] = await jobsOf(flow);
    expect(job.payload).toEqual({ flowId: flow, contactId: contact, occurrence: '2027-01-03', daysBefore: 7 });
    expect(await start(w, job.payload)).toBe('started');
    expect(await start(w, job.payload)).toBe('duplicate');
    expect(await startKeys(flow)).toEqual([`date:${contact}:2027-01-03`]);
    expect(await sweep(w, '2027-12-27T06:00:00Z')).toBe(1);
    expect(await records(flow)).toEqual(['2027-01-03', '2028-01-03']);
  });

  it('a one-time date: 1 and 365 days before 29 February, and no other year', async () => {
    const w = await workspace('Asia/Kolkata');
    const [one, year] = [await dateFlow(w, { days_before: 1 }), await dateFlow(w, { days_before: 365 })];
    await person(w, '2028-02-29');
    expect(await sweep(w, '2027-02-28T06:00:00Z')).toBe(0);
    expect(await sweep(w, '2027-03-01T06:00:00Z')).toBe(1);
    expect(await sweep(w, '2028-02-27T06:00:00Z')).toBe(0);
    expect(await sweep(w, '2028-02-28T06:00:00Z')).toBe(1);
    expect(await sweep(w, '2028-02-29T06:00:00Z')).toBe(0);
    expect(await sweep(w, '2032-02-28T06:00:00Z')).toBe(0);
    expect([await datesOf(one), await datesOf(year)]).toEqual([['2028-02-29'], ['2028-02-29']]);
  });

  it('a yearly 29 February counts back from 28 February in other years, once in each year', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true, days_before: 7 });
    await person(w, '1992-02-29');
    const counts = [];
    for (const day of ['2027-02-20', '2027-02-21', '2027-02-22', '2028-02-21', '2028-02-22', '2028-02-23']) counts.push(await sweep(w, `${day}T06:00:00Z`));
    expect(counts).toEqual([0, 1, 0, 0, 1, 0]);
    expect(await records(flow)).toEqual(['2027-02-28', '2028-02-29']);
  });

  it('a changed number of days never starts the flow twice for the same date', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true, days_before: 7 });
    const early = await person(w, '1990-06-10');
    const late = await person(w, '1990-06-20');
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    await publish(w, flow, { field_id: w.field, yearly: true, days_before: 3 }, 2);
    expect(await sweep(w, '2027-06-07T06:00:00Z')).toBe(0); // 3 days before the same birthday
    await publish(w, flow, { field_id: w.field, yearly: true }, 3);
    expect(await sweep(w, '2027-06-10T06:00:00Z')).toBe(0); // the birthday itself
    await publish(w, flow, { field_id: w.field, yearly: true, days_before: 3 }, 4);
    expect(await sweep(w, '2027-06-17T06:00:00Z')).toBe(1); // someone who had none yet
    expect((await jobsOf(flow)).map((j) => [j.payload.contactId, j.payload.occurrence])).toEqual([[early, '2027-06-10'], [late, '2027-06-20']]);
  });

  it('two workers at once queue one start; a sweep hours late still does; a missed day is not made up', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { days_before: 7 });
    await person(w, '2027-06-10');
    const both = await Promise.all([sweep(w, '2027-06-03T06:00:00Z'), sweep(w, '2027-06-03T06:00:00Z')]);
    expect(both.sort()).toEqual([0, 1]);
    await person(w, '2027-06-20');
    expect(await sweep(w, '2027-06-13T18:29:00Z')).toBe(1); // 23:59 in India, the worker was down since morning
    await person(w, '2027-06-30');
    expect(await sweep(w, '2027-06-23T18:30:00Z')).toBe(0); // 00:00 the next day
    expect(await sweep(w, '2027-06-24T06:00:00Z')).toBe(0);
    expect(await datesOf(flow)).toEqual(['2027-06-10', '2027-06-20']);
  });

  it("each workspace counts in its own time zone, sees only its own people, and clock changes do not move or repeat the day", async () => {
    const [india, york] = [await workspace('Asia/Kolkata'), await workspace('America/New_York')];
    const [a, b] = [await dateFlow(india, { days_before: 7, hour: 0 }), await dateFlow(york, { days_before: 7, hour: 0 })];
    await person(india, '2027-06-10');
    await person(york, '2027-06-10');
    // One moment, two dates: already 3 June in India, still 2 June in New York.
    expect([await sweep(india, '2027-06-02T20:00:00Z'), await sweep(york, '2027-06-02T20:00:00Z')]).toEqual([1, 0]);
    expect([await sweep(india, '2027-06-03T04:00:00Z'), await sweep(york, '2027-06-03T04:00:00Z')]).toEqual([0, 1]);
    expect([await datesOf(a), await datesOf(b)]).toEqual([['2027-06-10'], ['2027-06-10']]);
    // India's job starts nothing in New York's scope.
    expect(await start(york, (await jobsOf(a))[0].payload)).toBe('unavailable');

    // 14 March 2027: 02:00 does not exist in New York. 7 November 2027: 01:00 comes twice.
    const [spring, autumn] = [await workspace('America/New_York'), await workspace('America/New_York')];
    await dateFlow(spring, { days_before: 7, hour: 2 });
    await person(spring, '2027-03-21');
    expect([await sweep(spring, '2027-03-14T06:59:00Z'), await sweep(spring, '2027-03-14T07:00:00Z'), await sweep(spring, '2027-03-15T07:00:00Z')]).toEqual([0, 1, 0]);
    await dateFlow(autumn, { days_before: 1, hour: 1 });
    await person(autumn, '2027-11-08');
    expect([await sweep(autumn, '2027-11-07T04:59:00Z'), await sweep(autumn, '2027-11-07T05:30:00Z'), await sweep(autumn, '2027-11-07T06:30:00Z')]).toEqual([0, 1, 0]);
  });

  it('switch off: days before starts nothing, also not on the day itself, and a start already queued ends; "on the day" goes on', async () => {
    const w = await workspace('Asia/Kolkata');
    const [before, day] = [await dateFlow(w, { yearly: true, days_before: 7 }), await dateFlow(w, { yearly: true })];
    await person(w, '1990-06-10');
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    const [queued] = await jobsOf(before);
    const next = await person(w, '1990-06-20');
    for (const off of ['', 'false', 'TRUE']) {
      vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', off);
      expect(await start(w, queued.payload)).toBe('unavailable');
      expect(await sweep(w, '2027-06-13T06:00:00Z')).toBe(0);
    }
    expect(await startKeys(before)).toEqual([]);
    expect(await sweep(w, '2027-06-20T06:00:00Z')).toBe(1); // only the "on the day" flow
    expect(await datesOf(before)).toEqual(['2027-06-10']);
    expect((await jobsOf(day))[0].payload.contactId).toBe(next);
    // A stored number that is no whole number from 1 to 365 never starts, and never means the day itself.
    vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', 'true');
    const other = await workspace('Asia/Kolkata');
    for (const days_before of [0, 366, 1.5, '7', null]) await dateFlow(other, { days_before });
    await person(other, '2027-06-10');
    expect([await sweep(other, '2027-06-03T06:00:00Z'), await sweep(other, '2027-06-10T06:00:00Z')]).toEqual([0, 0]);
  });

  it('a start queued for 7 days is refused once "on the day" is live, and the person is started on the day itself, once', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true, days_before: 7 });
    const contact = await person(w, '1990-06-10');
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    const old = (await jobsOf(flow))[0].payload;
    await publish(w, flow, { field_id: w.field, yearly: true }, 2);
    // Two workers at once, and a later retry: no run, and the date is free again.
    expect(await Promise.all([start(w, old), start(w, old)])).toEqual(['unavailable', 'unavailable']);
    expect(await start(w, old)).toBe('unavailable');
    expect([await startKeys(flow), await records(flow)]).toEqual([[], []]);
    expect(await sweep(w, '2027-06-03T07:00:00Z')).toBe(0);
    const both = await Promise.all([sweep(w, '2027-06-10T06:00:00Z'), sweep(w, '2027-06-10T06:00:00Z')]);
    expect(both.sort()).toEqual([0, 1]);
    const fresh = (await jobsOf(flow)).map((j) => j.payload).filter((p) => p.daysBefore === undefined);
    expect(fresh).toEqual([{ flowId: flow, contactId: contact, occurrence: '2027-06-10' }]);
    // The old job once more while the new one waits: it does not touch the new one's record or key.
    expect(await start(w, old)).toBe('unavailable');
    expect(await records(flow)).toEqual(['2027-06-10']);
    expect((await jobsOf(flow)).map((j) => j.dedupe_key)).toContain(`flow-date-start:${flow}:${contact}:2027-06-10`);
    // At once, the second finds the run at its first step and carries it on, or finds it done: one run either way.
    expect(await Promise.all([start(w, fresh[0]), start(w, fresh[0])])).toContain('started');
    expect(await startKeys(flow)).toHaveLength(1);
    // And after it ran: the record stays, so nobody is started twice.
    expect(await start(w, old)).toBe('duplicate');
    expect(await sweep(w, '2027-06-10T07:00:00Z')).toBe(0);
    expect(await startKeys(flow)).toEqual([`date:${contact}:2027-06-10`]);
  });

  it('a start queued for the day is refused once 7 days before is live, switch off or on', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true });
    const contact = await person(w, '1990-06-10');
    expect(await sweep(w, '2027-06-10T06:00:00Z')).toBe(1);
    const old = (await jobsOf(flow))[0].payload;
    await publish(w, flow, { field_id: w.field, yearly: true, days_before: 7 }, 2);
    for (const value of ['', 'true']) {
      vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', value);
      expect(await start(w, old)).toBe('unavailable');
    }
    expect([await startKeys(flow), await records(flow)]).toEqual([[], []]);
    // Its own right day is next year's; and going back to "on the day" the same day still works.
    expect(await sweep(w, '2027-06-10T07:00:00Z')).toBe(0);
    await publish(w, flow, { field_id: w.field, yearly: true }, 3);
    expect(await sweep(w, '2027-06-10T08:00:00Z')).toBe(1);
    expect(await start(w, old)).toBe('started');
    await publish(w, flow, { field_id: w.field, yearly: true, days_before: 7 }, 4);
    expect(await sweep(w, '2028-06-03T06:00:00Z')).toBe(1);
    expect(await start(w, { flowId: flow, contactId: contact, occurrence: '2028-06-10', daysBefore: 7 })).toBe('started');
    expect((await startKeys(flow)).sort()).toEqual([`date:${contact}:2027-06-10`, `date:${contact}:2028-06-10`]);
  });

  it('a refused start is given back also for a blocked person, after the switch was off, and when 7 becomes 3 and 7 again', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { days_before: 7 });
    const contact = await person(w, '2027-06-10');
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    const old = (await jobsOf(flow))[0].payload;
    vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', '');
    expect(await start(w, old)).toBe('unavailable');
    vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', 'true');
    expect(await sweep(w, '2027-06-03T07:00:00Z')).toBe(1);
    await publish(w, flow, { field_id: w.field, days_before: 3 }, 2);
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [contact]);
    expect(await start(w, old)).toBe('unavailable');
    await q('UPDATE contacts SET blocked_at=NULL WHERE id=$1', [contact]);
    await publish(w, flow, { field_id: w.field, days_before: 7 }, 3);
    expect(await sweep(w, '2027-06-03T08:00:00Z')).toBe(1);
    await publish(w, flow, { field_id: w.field, days_before: 3 }, 4);
    expect(await start(w, old)).toBe('unavailable');
    expect(await sweep(w, '2027-06-07T06:00:00Z')).toBe(1);
    expect(await start(w, { ...old, daysBefore: 3 })).toBe('started');
    expect(await startKeys(flow)).toEqual([`date:${contact}:2027-06-10`]);
  });

  it('a version published between the look and the start is not started either', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { days_before: 7 });
    const contact = await person(w, '2027-06-10');
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    const old = (await jobsOf(flow))[0].payload;
    // Holds the start after it looked at the flow and before it reads the contact; the new version goes live meanwhile.
    await q('BEGIN');
    let running: ReturnType<typeof start> | undefined;
    try {
      await q('LOCK TABLE contacts IN ACCESS EXCLUSIVE MODE');
      running = start(w, old);
      for (let i = 0; ; i++) {
        if ((await q("SELECT 1 FROM pg_locks WHERE relation='contacts'::regclass AND NOT granted")).rowCount) break;
        if (i > 200) throw new Error('The start never reached the contact');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await publish(w, flow, { field_id: w.field }, 2);
    } finally {
      await q('COMMIT');
    }
    expect(await running).toBe('unavailable');
    expect([await startKeys(flow), await records(flow)]).toEqual([[], []]);
    // The version that was looked at is the one that runs.
    const conversationId = (await q('SELECT id FROM conversations WHERE contact_id=$1', [contact])).rows[0].id as string;
    const seen: unknown[] = [];
    const run = (accepts: boolean) => withJobScope({ accountId: w.id, role: 'owner' }, () => startEventRun({ accountId: w.id, flowId: flow, contactId: contact,
      conversationId, startKey: 'date:probe', accepts: (cfg) => { seen.push(cfg.days_before); return accepts; } }));
    expect([await run(false), await run(true), await run(false)]).toEqual(['unavailable', 'started', 'duplicate']);
    expect(seen).toEqual([undefined, undefined, undefined]);
    const pinned = (await q('SELECT v.version FROM flow_runs r JOIN flow_versions v ON v.id=r.flow_version_id WHERE r.flow_id=$1', [flow])).rows;
    expect(pinned).toEqual([{ version: 2 }]);
  });

  it('"on the day" flows keep the job, its key and the record of the release before', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { yearly: true });
    const [contact, had] = [await person(w, '1990-06-10'), await person(w, '1991-06-10')];
    // Recorded by the release before, earlier the same day.
    await q("INSERT INTO flow_date_trigger_fires(account_id,flow_id,contact_id,occurrence_key) VALUES($1,$2,$3,'2027-06-10')", [w.id, flow, had]);
    for (const value of ['true', '']) {
      vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', value);
      expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(0);
    }
    expect(await sweep(w, '2027-06-10T06:00:00Z')).toBe(1);
    expect(await jobsOf(flow)).toEqual([{ payload: { flowId: flow, contactId: contact, occurrence: '2027-06-10' },
      dedupe_key: `flow-date-start:${flow}:${contact}:2027-06-10` }]);
    expect(await start(w, (await jobsOf(flow))[0].payload)).toBe('started');
    expect(await startKeys(flow)).toEqual([`date:${contact}:2027-06-10`]);
  });

  it('blocked and archived people and people who sent STOP get no start, also when it came after the start was queued', async () => {
    const w = await workspace('Asia/Kolkata');
    const flow = await dateFlow(w, { days_before: 7 });
    const [blocked, stopped, later] = [await person(w, '2027-06-10'), await person(w, '2027-06-10'), await person(w, '2027-06-10')];
    await q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [blocked]);
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [stopped]);
    await q('UPDATE contacts SET archived_at=now() WHERE id=$1', [await person(w, '2027-06-10')]);
    expect(await sweep(w, '2027-06-03T06:00:00Z')).toBe(1);
    const [job] = await jobsOf(flow);
    expect(job.payload.contactId).toBe(later);
    await q('UPDATE contacts SET opted_out_at=now() WHERE id=$1', [later]);
    expect(await start(w, job.payload)).toBe('unavailable');
    expect(await startKeys(flow)).toEqual([]);
  });
});
