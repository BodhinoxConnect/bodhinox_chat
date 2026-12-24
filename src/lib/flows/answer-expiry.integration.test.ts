// Answer expiry (P3 row 7) on a real PostgreSQL: an Ask Question step with
// expire_after_hours queues a durable flow.timer before the inbound job
// returns; when it fires the wait ends and the run follows exhausted_next
// once. An answer in time wins and the timer goes stale. A step saved before
// (no expiry) queues no timer and runs as before. Another workspace's timer
// job cannot touch the run. The WhatsApp sender is a fake; Meta is never called.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';

const h = vi.hoisted(() => {
  let n = 0;
  const waSend = vi.fn<(args: { conversationId: string; text?: string; bodyText?: string }) => Promise<{ whatsapp_message_id: string }>>(
    async () => ({ whatsapp_message_id: `wamid.expiry.${++n}` }));
  return { waSend };
});
vi.mock('./meta-send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./meta-send')>()),
  engineSendText: h.waSend,
  engineSendMedia: h.waSend,
  engineSendInteractiveButtons: h.waSend,
  engineSendInteractiveList: h.waSend,
}));
vi.mock('@/lib/webhooks/deliver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/webhooks/deliver')>()),
  dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { dispatchInboundToFlows, handleFlowTimer } from './engine';
import { publishFlow } from './versions';
import { ALL_CAPABILITIES } from './node-registry';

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
const nodes = (ask: Record<string, unknown>): Node[] => [
  { node_key: 'start', node_type: 'start', config: { next_node_key: 'ask' } },
  { node_key: 'ask', node_type: 'collect_input', config: { prompt_text: 'Your email?', var_key: 'email', validation: 'email', next_node_key: 'thanks', ...ask } },
  { node_key: 'thanks', node_type: 'send_message', config: { text: 'Thanks {{vars.email}}', next_node_key: 'done' } },
  { node_key: 'late', node_type: 'send_message', config: { text: 'We missed you', next_node_key: 'done' } },
  { node_key: 'done', node_type: 'end', config: {} },
];

async function liveFlow(keyword: string, ask: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
    VALUES($1,$2,$3,'Expiry','draft','keyword',$4,'start')`, [id, A, ownerA, JSON.stringify({ keywords: [keyword] })]);
  for (const node of nodes(ask)) {
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, node.node_key, node.node_type, JSON.stringify(node.config)]);
  }
  // Publishing runs the validator: an expiry with its port passes.
  await withTenant({ accountId: A, userId: ownerA, role: 'owner' }, (tx) => publishFlow(tx, { accountId: A, flowId: id, userId: ownerA, caps: ALL_CAPABILITIES }));
  return id;
}
async function contact() {
  const c = randomUUID(), conversation = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [c, A, ownerA, 'C', `1415${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$2,$3,$4,'open')", [conversation, A, ownerA, c]);
  return { contact: c, conversation };
}
const say = (c: { contact: string; conversation: string }, text: string) => withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({
  accountId: A, userId: ownerA, contactId: c.contact, conversationId: c.conversation,
  message: { kind: 'text', text, meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false,
}));
const runOf = async (flow: string) => (await q('SELECT id, status, end_reason, current_node_key, vars FROM flow_runs WHERE flow_id=$1', [flow])).rows[0];
const timersOf = async (runId: string) => (await q("SELECT payload, run_at FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [runId])).rows;
const sent = () => h.waSend.mock.calls.map((call) => call[0].text ?? call[0].bodyText);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('answer expiry on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ role: string }[]>`SELECT current_user AS role`;
    if (app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Expiry', 'test-only-hash' FROM unnest($1::uuid[]) x", [[ownerA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Expiry A',$2),($3,'Expiry B',$4)", [A, ownerA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [A, ownerA, B, ownerB]);
  });
  beforeEach(() => h.waSend.mockClear());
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

  it('queues the expiry before the job returns; when it fires the wait ends and the run follows exhausted_next once', async () => {
    const flow = await liveFlow('expire1', { expire_after_hours: 2, exhausted_next: 'late' });
    const c = await contact();
    const before = Date.now();
    await say(c, 'expire1');
    const run = await runOf(flow);
    expect(run).toMatchObject({ status: 'active', current_node_key: 'ask' });
    const [timer, ...extra] = await timersOf(run.id);
    expect(extra).toEqual([]);
    expect(timer.payload).toMatchObject({ nodeKey: 'ask', kind: 'timeout' });
    const due = new Date(timer.run_at).getTime() - before;
    expect(due).toBeGreaterThanOrEqual(2 * 3_600_000 - 1_000);
    expect(due).toBeLessThanOrEqual(2 * 3_600_000 + 60_000);

    // B's worker cannot fire A's timer.
    expect(await withJobScope({ accountId: B, role: 'owner' }, () => handleFlowTimer({ ...timer.payload, accountId: B }))).toBe('stale');
    expect(await runOf(flow)).toMatchObject({ status: 'active', current_node_key: 'ask' });

    const fire = () => withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ ...timer.payload, accountId: A }));
    expect(await fire()).toBe('fired');
    expect(sent()).toEqual(['Your email?', 'We missed you']);
    expect(await runOf(flow)).toMatchObject({ status: 'completed', end_reason: 'end_node' });
    const events = (await q("SELECT payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='timeout'", [run.id])).rows;
    expect(events).toEqual([{ payload: { reason: 'answer_expired', hours: 2 } }]);

    // A redelivered job and a late answer change nothing.
    expect(await fire()).toBe('stale');
    await say(c, 'late@example.com');
    expect(sent()).toEqual(['Your email?', 'We missed you']);
  });

  it('an answer in time wins: the run moves on and the expiry goes stale', async () => {
    const flow = await liveFlow('expire2', { expire_after_hours: 1, exhausted_next: 'late' });
    const c = await contact();
    await say(c, 'expire2');
    const run = await runOf(flow);
    const [timer] = await timersOf(run.id);
    await say(c, 'asha@example.com');
    expect(await runOf(flow)).toMatchObject({ status: 'completed', end_reason: 'end_node', vars: { email: 'asha@example.com' } });
    expect(await withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ ...timer.payload, accountId: A }))).toBe('stale');
    expect(sent()).toEqual(['Your email?', 'Thanks asha@example.com']);
  });

  it('a wrong answer re-asks; the expiry still counts from the first prompt and then follows exhausted_next', async () => {
    const flow = await liveFlow('expire3', { expire_after_hours: 1, exhausted_next: 'late', max_attempts: 3, error_text: 'An email please' });
    const c = await contact();
    await say(c, 'expire3');
    await say(c, 'not an email');
    const run = await runOf(flow);
    expect(run).toMatchObject({ status: 'active', current_node_key: 'ask' });
    const timers = await timersOf(run.id);
    expect(timers).toHaveLength(1);
    expect(await withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ ...timers[0].payload, accountId: A }))).toBe('fired');
    expect(sent()).toEqual(['Your email?', 'An email please', 'We missed you']);
    expect(await runOf(flow)).toMatchObject({ status: 'completed', end_reason: 'end_node' });
  });

  it('a step saved before (no expiry) queues no timer and runs as before', async () => {
    const flow = await liveFlow('expire4', { max_attempts: 2, exhausted_next: 'late' });
    const c = await contact();
    await say(c, 'expire4');
    const run = await runOf(flow);
    expect(await timersOf(run.id)).toEqual([]);
    await say(c, 'asha@example.com');
    expect(sent()).toEqual(['Your email?', 'Thanks asha@example.com']);
    expect(await runOf(flow)).toMatchObject({ status: 'completed', end_reason: 'end_node' });
  });
});
