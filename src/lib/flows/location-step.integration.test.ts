import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// A05 on PostgreSQL: a live flow sends a map pin exactly once. Meta's HTTP call and webhook delivery are the only
// fakes: the published version, run, outbound intent, message and conversation are real.
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { dispatchInboundToFlows, handleFlowTimer } from './engine';
import { ALL_CAPABILITIES } from './node-registry';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

type Node = [key: string, type: string, config: Record<string, unknown>];
const A = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const graph = vi.fn<(url: string, body: Record<string, unknown>) => Response | Promise<Response>>();
let owner: pg.Client;
let phones = 0;
let words = 0;
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const accepted = () => Response.json({ messages: [{ id: `wamid.pin.${randomUUID()}` }] });
const refused = () => Response.json({ error: { message: 'Refused', code: 131026 } }, { status: 400 });

const START: Node = ['start', 'start', { next_node_key: 'pin' }];
const pin = (extra: Record<string, unknown> = {}): Node =>
  ['pin', 'send_location', { latitude: 12.9716, longitude: '77.5946', name: 'Shop for {{contact.name}}', address: '1 MG Road', next_node_key: '', ...extra }];

async function flow(nodes: Node[], o: { status?: string; scope?: string } = {}) {
  const id = randomUUID(), keyword = `pin${seed}n${++words}`;
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,$3,'Pin',$4,'keyword',$5,'start',$6)`, [id, A, user, o.status ?? 'draft', JSON.stringify({ keywords: [keyword] }), o.scope ?? 'whatsapp']);
  for (const [key, type, cfg] of nodes)
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(cfg)]);
  return { id, keyword };
}
async function customer() {
  const contact = randomUUID(), conversation = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, A, user, 'Asha', `1416${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$2,$3,$4,'open')", [conversation, A, user, contact]);
  return { contact, conversation };
}
type Customer = Awaited<ReturnType<typeof customer>>;
const publish = (flowId: string) => withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) =>
  publishFlow(tx, { accountId: A, flowId, userId: user, caps: ALL_CAPABILITIES }));
const say = async (c: Customer, text: string) => {
  const id = `wamid.in.${randomUUID()}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)",
    [A, c.conversation, text, id]);
  return withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact,
    conversationId: c.conversation, message: { kind: 'text', text, meta_message_id: id }, isFirstInboundMessage: false }));
};
/** A run about to send its pin when the step's delay ends. */
async function waitingRun(flowId: string) {
  const c = await customer(), run = randomUUID();
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text','hi',$3)",
    [A, c.conversation, `in.${randomUUID()}`]);
  await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
    VALUES($1,$2,$3,$4,$5,$6,'active','pin',1,now())`, [run, A, flowId, user, c.contact, c.conversation]);
  return { ...c, run };
}
const fire = (run: string) => withJobScope({ accountId: A, role: 'owner' }, () =>
  handleFlowTimer({ accountId: A, runId: run, nodeKey: 'pin', seq: 1, kind: 'delay' }));
/** What a worker that died right after the send leaves: the run still at the pin, its timer still due. */
const died = (run: string) => q("UPDATE flow_runs SET status='active',current_node_key='pin',transition_seq=1,reprompt_count=0,delay_until=now(),ended_at=NULL,end_reason=NULL WHERE id=$1", [run]);
const runOf = async (flowId: string) => (await q('SELECT status,end_reason FROM flow_runs WHERE flow_id=$1', [flowId]));
const intents = async (flowId: string) => (await q(`SELECT i.status,split_part(i.idempotency_key,':',4) AS step FROM outbound_intents i JOIN flow_runs r
  ON r.flow_id=$1 AND i.idempotency_key LIKE '%:flow:'||r.id||':%' ORDER BY i.created_at`, [flowId])).map((i) => [i.step, i.status]);

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('A map pin from a flow (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Pin','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Pin',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [A, user]);
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'waba-pin',$4,'connected',true)`, [A, user, `pn-${A.slice(0, 8)}`, encrypt('token-test')]);
  });
  beforeEach(() => {
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', 'true');
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    graph.mockReset().mockImplementation(accepted);
    vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => graph(String(url), JSON.parse(String(init?.body))));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a live flow sends the pin once to each customer who starts it, and stores it as the composer does', async () => {
    const { id, keyword } = await flow([START, pin()]);
    await publish(id);
    // Turned off again after publishing: a live flow keeps its step, nobody is left in the middle.
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', '');
    const c = await customer();
    await say(c, keyword);
    expect(graph).toHaveBeenCalledOnce();
    expect(graph.mock.calls[0][1]).toMatchObject({ messaging_product: 'whatsapp', type: 'location',
      location: { latitude: 12.9716, longitude: 77.5946, name: 'Shop for Asha', address: '1 MG Road' } });
    expect(await runOf(id)).toEqual([{ status: 'completed', end_reason: 'end_node' }]);
    expect(await intents(id)).toEqual([['pin', 'accepted']]);
    expect(await q("SELECT content_type,content_text,interactive_payload,status FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [c.conversation])).toEqual([
      { content_type: 'location', content_text: 'Shop for Asha · 1 MG Road', status: 'sent',
        interactive_payload: { location: { latitude: 12.9716, longitude: 77.5946, name: 'Shop for Asha', address: '1 MG Road' } } }]);
    expect((await q('SELECT last_message_text AS t FROM conversations WHERE id=$1', [c.conversation]))[0].t).toBe('Shop for Asha · 1 MG Road');
    // The run log names the step, never the place.
    expect(JSON.stringify(await q('SELECT payload FROM flow_run_events WHERE flow_run_id IN (SELECT id FROM flow_runs WHERE flow_id=$1)', [id]))).not.toMatch(/MG Road|Asha|12\.97/);
    await say(await customer(), keyword);
    expect(graph).toHaveBeenCalledTimes(2);
  });

  it('a job run again after the worker died does not send a second pin', async () => {
    const { id } = await flow([START, pin({ delay_seconds: 60 })], { status: 'active' });
    const { run } = await waitingRun(id);
    expect(await fire(run)).toBe('fired');
    await died(run);
    await fire(run);
    expect(graph).toHaveBeenCalledOnce();
    expect(await intents(id)).toEqual([['pin', 'accepted']]);
  });

  it('an unclear answer is never sent again and never takes the Failed path', async () => {
    graph.mockRejectedValue(new TypeError('fetch failed'));
    const { id } = await flow([START, pin({ delay_seconds: 60, failure_next: 'backup' }), ['backup', 'send_message', { text: 'Backup' }]], { status: 'active' });
    const { run } = await waitingRun(id);
    await fire(run);
    expect(await intents(id)).toEqual([['pin', 'unknown']]);
    expect(await runOf(id)).toEqual([{ status: 'failed', end_reason: 'send_location_failed' }]);
    graph.mockImplementation(accepted);
    await died(run);
    await fire(run);
    expect(graph).toHaveBeenCalledOnce();
    expect(await intents(id)).toEqual([['pin', 'unknown']]);
  });

  it('a clear refusal goes on at the Failed path', async () => {
    graph.mockImplementationOnce(refused);
    const { id } = await flow([START, pin({ delay_seconds: 60, failure_next: 'backup' }), ['backup', 'send_message', { text: 'Backup' }]], { status: 'active' });
    await fire((await waitingRun(id)).run);
    expect(graph.mock.calls.map((c) => c[1].type)).toEqual(['location', 'text']);
    expect(await intents(id)).toEqual([['pin', 'failed'], ['backup', 'accepted']]);
    expect((await runOf(id))[0].status).toBe('completed');
  });

  it('a paused bot sends nothing', async () => {
    const { id } = await flow([START, pin({ delay_seconds: 60 })], { status: 'active' });
    const r = await waitingRun(id);
    await q('UPDATE conversations SET bot_paused=true WHERE id=$1', [r.conversation]);
    await fire(r.run);
    expect(graph).not.toHaveBeenCalled();
  });

  it('cannot be published while the switch is off, on Instagram, or without a place', async () => {
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', '');
    await expect(publish((await flow([START, pin()])).id)).rejects.toMatchObject({ code: 'invalid' });
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', 'true');
    await expect(publish((await flow([START, pin()], { scope: 'instagram' })).id)).rejects.toMatchObject({ code: 'invalid' });
    await expect(publish((await flow([START, pin({ latitude: '' })])).id)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('the database takes both new step types and still refuses an unknown one', async () => {
    await expect(flow([['card', 'send_contact', {}]])).resolves.toBeTruthy();
    await expect(flow([['x', 'send_sticker', {}]])).rejects.toMatchObject({ constraint: 'flow_nodes_node_type_check' });
    expect(await q("SELECT convalidated FROM pg_constraint WHERE conname='flow_nodes_node_type_check'")).toEqual([{ convalidated: true }]);
  });
});
