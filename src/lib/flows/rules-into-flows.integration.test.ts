// P3 row 10a (Rules into Flows, engine half) on a real PostgreSQL. Proves: a
// tag removal, a field change and an assignment start the workspace's live
// event flows from a job queued in the writer's own transaction, and never
// another workspace's; a retried job finds the run it started (no second run,
// no repeated step); the start is throttled to once per contact and flow per
// 30 s; an event run runs next to a waiting chat run; a bulk remove-tag on
// 1,000 contacts and a bulk inbox assignment start nothing; a two-flow tag
// add/remove loop stops after one round (the rules' originating-event
// marker); the date sweep records and queues the day's matches once, and its
// start job finds its run on a retry; and with the flag off nothing fires.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseAdmin } from './admin-client';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';

vi.mock('@/lib/webhooks/deliver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import { removeContactTag } from '@/lib/contacts/tag-write';
import { writeContactField } from '@/lib/contacts/field-write';
import { bulkContactAction } from '@/lib/contacts/bulk';
import { FLOW_CONTACT_EVENT_JOB, FLOW_DATE_START_JOB, handleFlowContactEvent, handleFlowDateStart, handleFlowDateSweep } from './contact-event-start';
import { FLOW_SCHEDULE_START_JOB, handleFlowScheduleStart, queueFlowScheduleSlots } from './schedule-start';
import { dispatchInboundToFlows } from './engine';
import { startTagAddedFlows } from './engine/start';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phones = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);

type Node = { node_key: string; node_type: string; config: Record<string, unknown> };
const tagStep = (mode: 'add' | 'remove', tagId: string): Node[] => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'tag' } },
  { node_key: 'tag', node_type: 'set_tag', config: { mode, tag_id: tagId, next_node_key: 'end' } },
  { node_key: 'end', node_type: 'end', config: {} },
];

/** A live WhatsApp flow: the row and its published version, straight in SQL (as the publish writes them). */
async function liveFlow(accountId: string, userId: string, type: string, triggerConfig: Record<string, unknown>, nodes: Node[]): Promise<string> {
  const flow = (await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,'Event flow',$3,$4,'start','whatsapp') RETURNING id`, [accountId, userId, type, triggerConfig])).rows[0].id as string;
  for (const node of nodes) {
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)',
      [accountId, flow, node.node_key, node.node_type, JSON.stringify(node.config)]);
  }
  const version = (await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,
      fallback_policy,channel_scope,nodes,published_by) VALUES($1,$2,1,$3,$4,'start','{}'::jsonb,'whatsapp',$5,$6) RETURNING id`,
  [accountId, flow, type, triggerConfig, JSON.stringify(nodes), userId])).rows[0].id as string;
  await q("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
  return flow;
}
async function contact(accountId = A, userId = ownerA) {
  const id = randomUUID(), conversation = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [id, accountId, userId, 'C', `1415${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status,last_message_at) VALUES($1,$2,$3,$4,'open',now())",
    [conversation, accountId, userId, id]);
  return { id, conversation };
}
async function tag(accountId = A, userId = ownerA) {
  return (await q("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id", [accountId, userId, `t${randomUUID()}`])).rows[0].id as string;
}
const tagContact = (accountId: string, contactId: string, tagId: string) =>
  q('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [accountId, contactId, tagId]);
const eventJobs = async (contactId: string) => (await q(
  'SELECT tenant_id::text AS tenant, payload FROM jobs WHERE type=$1 AND payload->>\'contactId\'=$2 ORDER BY created_at', [FLOW_CONTACT_EVENT_JOB, contactId]))
  .rows as { tenant: string; payload: Record<string, unknown> }[];
const runsOf = async (flowId: string) => (await q(
  'SELECT id, run_kind, start_key, status, transition_seq FROM flow_runs WHERE flow_id=$1 ORDER BY started_at', [flowId])).rows;
const hasTag = async (contactId: string, tagId: string) =>
  (await q('SELECT 1 FROM contact_tags WHERE contact_id=$1 AND tag_id=$2', [contactId, tagId])).rowCount === 1;
const asJob = <T>(accountId: string, fn: () => Promise<T>) => withJobScope({ accountId, role: 'owner' }, fn);
const removeTag = (accountId: string, contactId: string, tagId: string) =>
  asJob(accountId, () => removeContactTag(databaseAdmin({ accountId, role: 'owner' }), { accountId, contactId, tagId }));
const handle = (accountId: string, payload: Record<string, unknown>) => asJob(accountId, () => handleFlowContactEvent(accountId, payload));

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Rules into Flows (P3 row 10a) on PostgreSQL', { timeout: 240_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Row 10', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Row10 A',$2),($3,'Row10 B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
  });
  beforeEach(() => { vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('the database carries the new triggers, the event-run columns, both indexes, and a worker-only, forced-RLS date table', async () => {
    const indexes = (await q("SELECT indexname, indexdef FROM pg_indexes WHERE tablename='flow_runs' AND indexname LIKE ANY($1)",
      [['idx_one_active%', 'flow_runs_event_start_key_idx']])).rows as { indexname: string; indexdef: string }[];
    expect(indexes.map((i) => i.indexname).sort()).toEqual(['flow_runs_event_start_key_idx', 'idx_one_active_chat_run_per_conversation']);
    expect(indexes.find((i) => i.indexname.startsWith('idx_one'))!.indexdef).toContain("run_kind = 'chat'");
    const valid = (await q("SELECT count(*)::int AS n FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname=ANY($1) AND i.indisvalid",
      [['flow_runs_event_start_key_idx', 'idx_one_active_chat_run_per_conversation']])).rows[0].n;
    expect(valid).toBe(2);
    const rls = (await q("SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE relname='flow_date_trigger_fires'")).rows[0];
    expect(rls).toEqual({ on: true, forced: true });
    const grants = (await q(`SELECT grantee, privilege_type FROM information_schema.role_table_grants
      WHERE table_name='flow_date_trigger_fires' AND grantee LIKE 'bodhinox_%' ORDER BY 1, 2`)).rows.map((r) => `${r.grantee}:${r.privilege_type}`);
    expect(grants).toEqual(['bodhinox_worker:DELETE', 'bodhinox_worker:INSERT', 'bodhinox_worker:SELECT']);
    // The browser's role cannot read or write it at all.
    await expect(getPrisma().$queryRaw`SELECT 1 FROM flow_date_trigger_fires LIMIT 1`).rejects.toThrow();
    const constraints = (await q("SELECT convalidated FROM pg_constraint WHERE conname=ANY($1)",
      [['flows_trigger_type_check', 'flow_runs_run_kind_check']])).rows;
    expect(constraints).toEqual([{ convalidated: true }, { convalidated: true }]);
  });

  it("a tag removal starts the workspace's tag_removed flow once; a retried job finds the same run; another workspace never starts", async () => {
    const [t, marker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'tag_removed', { tag_id: t }, tagStep('add', marker));
    // Workspace B listens on its own tag, and also (impossibly) on A's tag id: neither may fire for A's event.
    const tB = await tag(B, ownerB);
    const flowB = await liveFlow(B, ownerB, 'tag_removed', { tag_id: t }, tagStep('add', tB));
    const c = await contact();
    await tagContact(A, c.id, t);

    expect(await removeTag(A, c.id, t)).toBe(true);
    const jobs = await eventJobs(c.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].tenant).toBe(A);
    expect(jobs[0].payload).toMatchObject({ kind: 'tag_removed', contactId: c.id, tagId: t });
    // Ids only: no names, values or customer content.
    expect(Object.keys(jobs[0].payload).sort()).toEqual(['at', 'contactId', 'eventId', 'kind', 'tagId']);

    expect(await handle(A, jobs[0].payload)).toBe(1);
    const [run] = await runsOf(flow);
    expect(run).toMatchObject({ run_kind: 'event', status: 'completed' });
    expect(run.start_key).toMatch(/^event:tag_removed:/);
    expect(await hasTag(c.id, marker)).toBe(true);

    // A retry (the job ran, the ack was lost): the same run, its step not repeated.
    await q('DELETE FROM contact_tags WHERE contact_id=$1 AND tag_id=$2', [c.id, marker]);
    expect(await handle(A, jobs[0].payload)).toBe(0);
    expect(await runsOf(flow)).toHaveLength(1);
    expect(await hasTag(c.id, marker)).toBe(false);

    // The same payload replayed into B finds no such contact there; B's flow never ran.
    expect(await handle(B, jobs[0].payload)).toBe(0);
    expect(await runsOf(flowB)).toHaveLength(0);
    expect((await q('SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND tenant_id=$2', [FLOW_CONTACT_EVENT_JOB, B])).rows[0].n).toBe(0);
  });

  it('starts at most once per contact and flow in 30 seconds, and runs next to a waiting chat run', async () => {
    const [t, marker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'tag_removed', { tag_id: t }, tagStep('add', marker));
    const chatFlow = await liveFlow(A, ownerA, 'keyword', { keywords: ['row10wait'] }, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'end' } }, { node_key: 'end', node_type: 'end', config: {} }]);
    const c = await contact();
    // A chat run waiting for the customer on the same conversation.
    const chatRun = (await q(`INSERT INTO flow_runs(account_id,flow_id,contact_id,conversation_id,current_node_key,status,user_id)
      VALUES($1,$2,$3,$4,'start','active',$5) RETURNING id`, [A, chatFlow, c.id, c.conversation, ownerA])).rows[0].id as string;

    const at = Date.now();
    const first = { kind: 'tag_removed', contactId: c.id, eventId: randomUUID(), tagId: t, at };
    const second = { ...first, eventId: randomUUID(), at: at + 1 };
    expect(await handle(A, first)).toBe(1);
    expect(await handle(A, second)).toBe(0);
    expect(await runsOf(flow)).toHaveLength(1);
    // Past the 30-second bucket it starts again.
    expect(await handle(A, { ...first, eventId: randomUUID(), at: at + 31_000 })).toBe(1);
    expect(await runsOf(flow)).toHaveLength(2);
    expect((await q('SELECT status FROM flow_runs WHERE id=$1', [chatRun])).rows[0].status).toBe('active');
  });

  it('a bulk remove-tag on 1,000 contacts queues no event and starts no flow', async () => {
    const [t, marker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'tag_removed', { tag_id: t }, tagStep('add', marker));
    await q(`WITH c AS (INSERT INTO contacts(account_id,user_id,name,phone)
        SELECT $1, $2, 'Bulk', '1999' || $3 || lpad(g::text, 4, '0') FROM generate_series(1, 1000) g RETURNING id)
      INSERT INTO contact_tags(account_id,contact_id,tag_id) SELECT $1, id, $4 FROM c`, [A, ownerA, seed, t]);
    const before = (await q('SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND tenant_id=$2', [FLOW_CONTACT_EVENT_JOB, A])).rows[0].n;
    const result = await bulkContactAction({ accountId: A, userId: ownerA, role: 'owner' },
      { scope: { tagIds: [t] }, action: { type: 'remove_tag', tagId: t }, expected: 1000 });
    expect(result.changed).toBe(1000);
    expect((await q('SELECT count(*)::int AS n FROM jobs WHERE type=$1 AND tenant_id=$2', [FLOW_CONTACT_EVENT_JOB, A])).rows[0].n).toBe(before);
    expect(await runsOf(flow)).toHaveLength(0);
  });

  it('a tag added in a web request (no job scope) runs its tag_added flow to the end', async () => {
    const [t, marker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'tag_added', { tag_id: t }, tagStep('add', marker));
    const c = await contact();
    await addContactTagAndDispatch({ db: databaseAdmin({ accountId: A, role: 'owner' }), accountId: A, contactId: c.id, tagId: t });
    expect(await runsOf(flow)).toMatchObject([{ status: 'completed' }]);
    expect(await hasTag(c.id, marker)).toBe(true);
  });

  it('a two-flow tag loop (removed: add it back; added: remove it) stops after one round', async () => {
    const t = await tag();
    const onRemoved = await liveFlow(A, ownerA, 'tag_removed', { tag_id: t }, tagStep('add', t));
    const onAdded = await liveFlow(A, ownerA, 'tag_added', { tag_id: t }, tagStep('remove', t));
    const c = await contact();
    await tagContact(A, c.id, t);

    expect(await removeTag(A, c.id, t)).toBe(true);
    const [job] = await eventJobs(c.id);
    expect(await handle(A, job.payload)).toBe(1);
    // onRemoved added the tag back, which started onAdded, which removed it again carrying the same
    // originating event: that removal queues nothing new, so the loop ends here.
    expect(await runsOf(onRemoved)).toHaveLength(1);
    expect(await runsOf(onAdded)).toHaveLength(1);
    expect(await hasTag(c.id, t)).toBe(false);
    const jobs = await eventJobs(c.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload.eventId).toBe(job.payload.eventId);
  });

  it('a field change starts the field_changed flow for that field only', async () => {
    const marker = await tag();
    const flow = await liveFlow(A, ownerA, 'field_changed', { field: 'email' }, tagStep('add', marker));
    const c = await contact();
    const write = (field: string, value: string) => asJob(A, () => writeContactField(databaseAdmin({ accountId: A, role: 'owner' }), A, c.id, field, value));
    expect(await write('company', 'Acme')).toBe(true);
    expect(await eventJobs(c.id)).toHaveLength(1);
    expect(await handle(A, (await eventJobs(c.id))[0].payload)).toBe(0);
    expect(await write('email', `row10-${seed}@example.invalid`)).toBe(true);
    const jobs = await eventJobs(c.id);
    expect(jobs).toHaveLength(2);
    expect(JSON.stringify(jobs[1].payload)).not.toContain('example.invalid');
    expect(await handle(A, jobs[1].payload)).toBe(1);
    expect(await runsOf(flow)).toHaveLength(1);
  });

  it('an assignment queues its event in the same transaction; a bulk inbox assignment queues none', async () => {
    const marker = await tag();
    const flow = await liveFlow(A, ownerA, 'conversation_assigned', { agent_id: ownerA }, tagStep('add', marker));
    const c = await contact();
    // As the browser's role, through RLS: the trigger's insert passes the caller's own jobs policy.
    await withTenant({ accountId: A, userId: ownerA, role: 'owner' },
      (tx) => tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${ownerA}::uuid WHERE id=${c.conversation}::uuid`);
    const jobs = await eventJobs(c.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].payload).toMatchObject({ kind: 'conversation_assigned', conversationId: c.conversation, agentId: ownerA });
    expect(await handle(A, jobs[0].payload)).toBe(1);
    expect(await runsOf(flow)).toHaveLength(1);
    // The same assignment saved again changes nothing and queues nothing.
    await q('UPDATE conversations SET assigned_agent_id=$1, status=$2 WHERE id=$3', [ownerA, 'open', c.conversation]);
    expect(await eventJobs(c.id)).toHaveLength(1);

    const d = await contact();
    await withTenant({ accountId: A, userId: ownerA, role: 'owner' }, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
      await tx.$executeRaw`UPDATE conversations SET assigned_agent_id=${ownerA}::uuid WHERE id=${d.conversation}::uuid`;
    });
    expect(await eventJobs(d.id)).toHaveLength(0);
    // Workspace B has no conversation_assigned flow: its assignments queue nothing.
    const e = await contact(B, ownerB);
    await q('UPDATE conversations SET assigned_agent_id=$1 WHERE id=$2', [ownerB, e.conversation]);
    expect(await eventJobs(e.id)).toHaveLength(0);
  });

  it("the date sweep records and queues today's matches once; the start job's retry finds its run; another workspace is untouched", async () => {
    const marker = await tag();
    const field = (await q("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,'Renewal','date') RETURNING id",
      [A, ownerA])).rows[0].id as string;
    const flow = await liveFlow(A, ownerA, 'contact_date', { field_id: field, hour: 0 }, tagStep('add', marker));
    const now = new Date();
    const today = (await q("SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') AS d")).rows[0].d as string;
    const [due, other] = [await contact(), await contact()];
    await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4),($1,$5,$3,$6)',
      [A, due.id, field, today, other.id, '1999-01-01']);

    expect(await handleFlowDateSweep(A, now)).toBe(1);
    expect(await handleFlowDateSweep(A, now)).toBe(0);
    expect(await handleFlowDateSweep(B, now)).toBe(0);
    const starts = (await q('SELECT payload FROM jobs WHERE type=$1 AND tenant_id=$2', [FLOW_DATE_START_JOB, A])).rows;
    expect(starts.map((r) => r.payload)).toEqual([{ flowId: flow, contactId: due.id, occurrence: today }]);

    const start = () => asJob(A, () => handleFlowDateStart(A, starts[0].payload));
    expect(await start()).toBe('started');
    expect(await start()).toBe('duplicate');
    const runs = await runsOf(flow);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ run_kind: 'event', start_key: `date:${due.id}:${today}`, status: 'completed' });
    // B's job scope cannot start A's flow for A's contact.
    expect(await asJob(B, () => handleFlowDateStart(B, starts[0].payload))).toBe('unavailable');
  });

  it('a tap no run was waiting for starts the button_reply flow (a chat run); never with the flag off', async () => {
    const marker = await tag();
    const flow = await liveFlow(A, ownerA, 'button_reply', { reply_ids: [`row10_more_${seed}`] }, tagStep('add', marker));
    const tap = (c: { id: string; conversation: string }, id: string) => asJob(A, () => dispatchInboundToFlows({
      accountId: A, userId: ownerA, contactId: c.id, conversationId: c.conversation, isFirstInboundMessage: false,
      message: { kind: 'interactive_reply', reply_id: id, reply_title: 'More', meta_message_id: `wamid.row10.${randomUUID()}` } }));
    const c = await contact();
    await tap(c, 'some_other_button');
    expect(await runsOf(flow)).toHaveLength(0);
    await tap(c, `row10_more_${seed}`);
    const runs = await runsOf(flow);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ run_kind: 'chat', status: 'completed' });
    expect(await hasTag(c.id, marker)).toBe(true);
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', '');
    const d = await contact();
    await tap(d, `row10_more_${seed}`);
    expect(await runsOf(flow)).toHaveLength(1);
  });

  it('every inbound message queues one message_received event (a retried dispatch adds none), next to the keyword flow it starts', async () => {
    const [marker, keywordMarker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'message_received', {}, tagStep('add', marker));
    const keywordFlow = await liveFlow(A, ownerA, 'keyword', { keywords: [`row10kw${seed}`] }, tagStep('add', keywordMarker));
    const c = await contact();
    const say = (text: string, id: string) => asJob(A, () => dispatchInboundToFlows({
      accountId: A, userId: ownerA, contactId: c.id, conversationId: c.conversation, isFirstInboundMessage: false,
      message: { kind: 'text', text, meta_message_id: id } }));
    const id = `wamid.row10.${randomUUID()}`;
    await say(`row10kw${seed}`, id);
    await say(`row10kw${seed}`, id);
    const jobs = (await eventJobs(c.id)).filter((j) => j.payload.kind === 'message_received');
    expect(jobs).toHaveLength(1);
    expect(Object.keys(jobs[0].payload).sort()).toEqual(['at', 'contactId', 'conversationId', 'eventId', 'kind']);
    // The keyword flow ran as the chat run; the event flow runs next to it.
    expect((await runsOf(keywordFlow))[0]).toMatchObject({ run_kind: 'chat' });
    expect(await handle(A, jobs[0].payload)).toBe(1);
    expect(await handle(A, jobs[0].payload)).toBe(0);
    expect((await runsOf(flow))).toEqual([expect.objectContaining({ run_kind: 'event', status: 'completed' })]);
    expect(await hasTag(c.id, marker)).toBe(true);
    // Another workspace's job scope cannot start it for A's conversation.
    expect(await handle(B, jobs[0].payload)).toBe(0);
  });

  it("a schedule flow queues each occurrence's audience once, a retried start finds its run, once_per_contact holds, and the plan gate applies", async () => {
    const plan = `row10_${seed}`;
    await q("INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Row 10 schedule',99,$2,$3)",
      [plan, JSON.stringify({ broadcasts: true, campaign_scheduling: true }), JSON.stringify({ campaign_recipients: 1000 })]);
    await q('INSERT INTO account_subscriptions(account_id,plan_id) VALUES($1,$2) ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id', [A, plan]);
    try {
      const [audienceTag, marker] = [await tag(), await tag()];
      const flow = await liveFlow(A, ownerA, 'schedule', { schedule: '* * * * *', timezone: 'UTC',
        audience: { type: 'tags', tagIds: [audienceTag] }, once_per_contact: true }, tagStep('add', marker));
      const [c1, c2, outside] = [await contact(), await contact(), await contact()];
      for (const c of [c1, c2]) await tagContact(A, c.id, audienceTag);
      const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000 + 60_000);
      const starts = async () => (await q('SELECT payload FROM jobs WHERE type=$1 AND tenant_id=$2 AND payload->>\'flowId\'=$3',
        [FLOW_SCHEDULE_START_JOB, A, flow])).rows.map((r) => r.payload as Record<string, unknown>);

      await asJob(A, () => queueFlowScheduleSlots(A, minute, minute));
      await asJob(A, () => queueFlowScheduleSlots(A, minute, minute));
      expect((await starts()).map((p) => p.contactId).sort()).toEqual([c1.id, c2.id].sort());
      expect((await starts()).every((p) => p.slot === minute.toISOString())).toBe(true);
      expect(await asJob(B, () => queueFlowScheduleSlots(B, minute, minute))).toBe(0);

      for (const payload of await starts()) {
        expect(await asJob(A, () => handleFlowScheduleStart(A, payload))).toBe('started');
        expect(await asJob(A, () => handleFlowScheduleStart(A, payload))).toBe('duplicate');
      }
      const runs = await runsOf(flow);
      expect(runs).toHaveLength(2);
      expect(runs.every((r) => r.run_kind === 'event' && String(r.start_key).startsWith('schedule:'))).toBe(true);
      expect(await hasTag(outside.id, marker)).toBe(false);
      // B's job scope cannot start A's flow.
      const first = (await starts())[0];
      expect(await asJob(B, () => handleFlowScheduleStart(B, first))).toBe('unavailable');

      // once_per_contact: the next minute leaves out both contacts; a newly tagged one is queued.
      const later = await contact();
      await tagContact(A, later.id, audienceTag);
      const next = new Date(minute.getTime() + 60_000);
      await asJob(A, () => queueFlowScheduleSlots(A, next, next));
      expect((await starts()).filter((p) => p.slot === next.toISOString()).map((p) => p.contactId)).toEqual([later.id]);

      // A plan without campaign scheduling skips the occurrence.
      await q('UPDATE plans SET features=$2 WHERE id=$1', [plan, JSON.stringify({ broadcasts: true })]);
      const last = await contact();
      await tagContact(A, last.id, audienceTag);
      const third = new Date(next.getTime() + 60_000);
      expect(await asJob(A, () => queueFlowScheduleSlots(A, third, third))).toBe(0);
      expect((await starts()).filter((p) => p.slot === third.toISOString())).toHaveLength(0);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1 AND plan_id=$2', [A, plan]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });

  it("a newer Messenger chat never hides the contact's WhatsApp chat from a flow start, and is never started on itself (v2.3-f)", async () => {
    const [added, removed, marker] = [await tag(), await tag(), await tag()];
    const flows = [await liveFlow(A, ownerA, 'tag_added', { tag_id: added }, tagStep('add', marker)),
      await liveFlow(A, ownerA, 'tag_removed', { tag_id: removed }, tagStep('add', marker)),
      await liveFlow(A, ownerA, 'schedule', { schedule: '* * * * *', timezone: 'UTC' }, tagStep('add', marker)),
      await liveFlow(A, ownerA, 'contact_date', {}, tagStep('add', marker))];
    const c = await contact();
    const page = (await q(`INSERT INTO messenger_pages(account_id,page_id,page_name,page_token_enc,scopes,status)
      VALUES($1,$2,'Shop','enc',ARRAY['pages_messaging'],'active') RETURNING id`, [A, `${Date.now()}`])).rows[0].id;
    const messenger = async (contactId: string) => (await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,messenger_page_id,last_message_at)
      VALUES($1,$2,$3,'messenger',$4,now()+interval '1 minute') RETURNING id`, [A, ownerA, contactId, page])).rows[0].id as string;
    await messenger(c.id);
    const start = (contactId: string) => asJob(A, async () => [
      (await startTagAddedFlows({ accountId: A, contactId, tagId: added, chainDepth: 0 })).outcome,
      await handleFlowContactEvent(A, { kind: 'tag_removed', contactId, eventId: randomUUID(), tagId: removed, at: Date.now() }),
      await handleFlowScheduleStart(A, { flowId: flows[2], contactId, slot: '2027-01-01T10:00:00.000Z' }),
      await handleFlowDateStart(A, { flowId: flows[3], contactId, occurrence: '2027-01-01' }),
    ]);
    expect(await start(c.id)).toEqual(['started', 1, 'started', 'started']);
    const chats = (await q('SELECT DISTINCT conversation_id::text AS id FROM flow_runs WHERE flow_id=ANY($1::uuid[])', [flows])).rows;
    expect(chats).toEqual([{ id: c.conversation }]);
    // Only a Messenger chat: nothing starts.
    const only = await contact();
    await q('DELETE FROM conversations WHERE id=$1', [only.conversation]);
    const chat = await messenger(only.id);
    expect(await start(only.id)).toEqual(['none', 0, 'unavailable', 'unavailable']);
    // Nor when somebody takes the Messenger chat.
    const assigned = await liveFlow(A, ownerA, 'conversation_assigned', { agent_id: ownerA }, tagStep('add', marker));
    await q('UPDATE conversations SET assigned_agent_id=$1 WHERE id=$2', [ownerA, chat]);
    const jobs = await eventJobs(only.id);
    expect([jobs.length, await handle(A, jobs[0].payload), await runsOf(assigned)]).toEqual([1, 0, []]);
  });

  it('with the flag off: no event is queued and a queued one starts nothing', async () => {
    const [t, marker] = [await tag(), await tag()];
    const flow = await liveFlow(A, ownerA, 'tag_removed', { tag_id: t }, tagStep('add', marker));
    const c = await contact();
    await tagContact(A, c.id, t);
    vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'false');
    expect(await removeTag(A, c.id, t)).toBe(true);
    expect(await eventJobs(c.id)).toHaveLength(0);
    expect(await handle(A, { kind: 'tag_removed', contactId: c.id, eventId: randomUUID(), tagId: t, at: Date.now() })).toBe(0);
    expect(await handleFlowDateSweep(A)).toBe(0);
    expect(await runsOf(flow)).toHaveLength(0);
  });
});
