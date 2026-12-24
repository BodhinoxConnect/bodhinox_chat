import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';

// P3 row 5: how a run ends at the End step, on a real database. Webhook delivery
// is the only fake; these flows send nothing to Meta.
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

type Node = { node_key: string; node_type: string; config: Record<string, unknown> };
const A = randomUUID(), B = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const member = { accountId: A, userId: user, role: 'owner' as const };
let owner: pg.Client;
let phones = 0;
const q = (sql: string, params: unknown[] = []) => owner.query(sql, params);

async function flowWith(keyword: string, nodes: Node[], accountId = A, status = 'draft') {
  const id = randomUUID();
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
    VALUES($1,$2,$3,'End',$4,'keyword',$5,'start')`, [id, accountId, user, status, JSON.stringify({ keywords: [keyword] })]);
  for (const node of nodes) {
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)',
      [accountId, id, node.node_key, node.node_type, JSON.stringify(node.config)]);
  }
  return id;
}
async function contact(accountId = A) {
  const c = randomUUID(), conversation = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [c, accountId, user, 'C', `1416${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$2,$3,$4,'open')", [conversation, accountId, user, c]);
  return { contact: c, conversation };
}
const publish = (flowId: string) => withTenant(member, (tx) => publishFlow(tx, { accountId: A, flowId, userId: user, caps: ALL_CAPABILITIES }));
const say = (c: { contact: string; conversation: string }, text: string) => withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({
  accountId: A, userId: user, contactId: c.contact, conversationId: c.conversation,
  message: { kind: 'text', text, meta_message_id: `wamid.in.${randomUUID()}` }, isFirstInboundMessage: false,
}));
const runsOf = async (flowId: string) => (await q('SELECT status, end_reason FROM flow_runs WHERE flow_id=$1', [flowId])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('End step on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'End step','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'End A',$3),($2,'End B',$3)", [A, B, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [A, user]);
  });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]).catch(() => undefined);
      await q('DELETE FROM auth_users WHERE id=$1', [user]).catch(() => undefined);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a published flow that reaches its End step completes with end_node', async () => {
    const flow = await flowWith(`end${seed}a`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'note' } },
      { node_key: 'note', node_type: 'set_attribute', config: { target: 'var', key: 'seen', value: 'yes', next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} },
    ]);
    await publish(flow);
    await say(await contact(), `end${seed}a`);
    expect(await runsOf(flow)).toEqual([{ status: 'completed', end_reason: 'end_node' }]);
  });

  it('a published flow whose last step is an Actions step with no next completes with end_node, not missing_next_node', async () => {
    const flow = await flowWith(`end${seed}b`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'act' } },
      { node_key: 'act', node_type: 'actions', config: { actions: [{ type: 'set_workspace_field', key: 'end_orders', mode: 'increment', value: '1' }] } },
    ]);
    await publish(flow);
    await say(await contact(), `end${seed}b`);
    expect(await runsOf(flow)).toEqual([{ status: 'completed', end_reason: 'end_node' }]);
  });

  it('the End step is optional: a step with no next publishes and its run completes with end_node', async () => {
    const flow = await flowWith(`end${seed}c`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'note' } },
      { node_key: 'note', node_type: 'set_attribute', config: { target: 'var', key: 'seen', value: 'yes' } },
    ]);
    await publish(flow);
    await say(await contact(), `end${seed}c`);
    expect(await runsOf(flow)).toEqual([{ status: 'completed', end_reason: 'end_node' }]);
  });

  it('a run on an unvalidated row with an empty next completes too (the End step is optional)', async () => {
    // A row written outside publish (an older live flow, or direct SQL).
    const flow = await flowWith(`end${seed}d`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'note' } },
      { node_key: 'note', node_type: 'set_attribute', config: { target: 'var', key: 'seen', value: 'yes', delay_seconds: 60 } },
    ], A, 'active');
    const c = await contact();
    const run = (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
      VALUES($1,$2,$3,$4,$5,'active','note',1,now()) RETURNING id`, [A, flow, user, c.contact, c.conversation])).rows[0].id as string;
    expect(await withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ accountId: A, runId: run, nodeKey: 'note', seq: 1, kind: 'delay' }))).toBe('fired');
    expect((await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run])).rows[0]).toEqual({ status: 'completed', end_reason: 'end_node' });
  });

  it('a question with no next step waits for the answer, saves it, then ends the run', async () => {
    const flow = await flowWith(`end${seed}f`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'ask' } },
      { node_key: 'ask', node_type: 'collect_input', config: { prompt_text: 'Your name?', var_key: 'name' } },
    ], A, 'active');
    const c = await contact();
    // The run is waiting on the question (its prompt was sent earlier).
    const run = (await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq)
      VALUES($1,$2,$3,$4,$5,'active','ask',1) RETURNING id`, [A, flow, user, c.contact, c.conversation])).rows[0].id as string;
    await say(c, 'Ana');
    const row = (await q('SELECT status, end_reason, current_node_key, vars FROM flow_runs WHERE id=$1', [run])).rows[0];
    expect(row).toMatchObject({ status: 'completed', end_reason: 'end_node', current_node_key: 'ask' });
    expect(row.vars).toMatchObject({ name: 'Ana' });
  });

  it('runs stay in their own workspace', async () => {
    const flow = await flowWith(`end${seed}e`, [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'done' } },
      { node_key: 'done', node_type: 'end', config: {} },
    ], B);
    // Workspace A's customer says B's keyword: B's flow must not start.
    await say(await contact(), `end${seed}e`);
    expect(await runsOf(flow)).toEqual([]);
  });
});
