import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

// V1 batch A: a failed flow run hands the chat to the team with one holding message and alerts admins.
// Meta and webhook delivery are the only fakes: runs, intents, conversations and notifications are real.
const h = vi.hoisted(() => {
  let n = 0;
  return {
    template: vi.fn<() => Promise<{ whatsapp_message_id: string }>>(),
    text: vi.fn<(args: { text: string; conversationId: string }) => Promise<{ whatsapp_message_id: string }>>(async () => ({ whatsapp_message_id: `wamid.h${++n}` })),
  };
});
vi.mock('@/lib/automations/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/automations/meta-send')>()),
  engineSendTemplate: () => h.template(),
}));
vi.mock('@/lib/flows/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/flows/meta-send')>()),
  engineSendText: (args: { text: string; conversationId: string }) => h.text(args),
}));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { handleFlowTimer } from './engine';
import { endRun } from './engine/control';
import { databaseAdmin } from './admin-client';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const account = randomUUID(), otherAccount = randomUUID();
const user = randomUUID(), admin = randomUUID(), agent = randomUUID(), otherUser = randomUUID();
const seed = String(Date.now()).slice(-8);
const scope = { accountId: account, role: 'owner' as const };
const CUSTOM = 'Thanks for your patience, our team will take it from here.';
let owner: pg.Client;
let phones = 0;

const rejected = () => new MetaApiError('Template rejected', { httpStatus: 400, code: 132001 });

async function failingFlow(): Promise<string> {
  const flow = randomUUID();
  await owner.query("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,entry_node_id) VALUES($1,$2,$3,'Promo','active','manual','start')", [flow, account, user]);
  await owner.query(`INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES
    ($1,$2,'start','start','{"next_node_key":"wait"}'),
    ($1,$2,'wait','send_template','{"template_name":"spring_sale","language":"en","next_node_key":"done","delay_seconds":60}'),
    ($1,$2,'done','end','{}')`, [account, flow]);
  return flow;
}
async function chat(lastCustomerAgoMs = 60_000) {
  const contact = randomUUID(), conversation = randomUUID();
  await owner.query('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, account, user, 'C', `1415${seed}${++phones}`]);
  await owner.query("INSERT INTO conversations(id,account_id,user_id,contact_id,status) VALUES($1,$2,$3,$4,'open')", [conversation, account, user, contact]);
  await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,$4)",
    [account, conversation, `wamid.in.${randomUUID()}`, new Date(Date.now() - lastCustomerAgoMs)]);
  return { contact, conversation };
}
async function addRun(flow: string, c: { contact: string; conversation: string } | null, kind: 'chat' | 'event' = 'chat') {
  const run = randomUUID();
  await owner.query(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until,run_kind)
    VALUES($1,$2,$3,$4,$5,$6,'active','wait',1,now(),$7)`, [run, account, flow, user, c?.contact ?? null, c?.conversation ?? null, kind]);
  return run;
}
const fire = (run: string) => withJobScope(scope, () => handleFlowTimer({ accountId: account, runId: run, nodeKey: 'wait', seq: 1, kind: 'delay' }));
const runRow = async (id: string) => (await owner.query('SELECT status,end_reason FROM flow_runs WHERE id=$1', [id])).rows[0];
const conversationRow = async (id: string) => (await owner.query('SELECT status,bot_paused FROM conversations WHERE id=$1', [id])).rows[0];
const intents = async (run: string) => (await owner.query(
  "SELECT idempotency_key,status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2 ORDER BY idempotency_key", [account, `%${run}%`])).rows;
const handoffs = async (run: string) => (await owner.query("SELECT payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='handoff'", [run])).rows;
const alerts = async (flow: string) => (await owner.query(
  "SELECT user_id::text,title,body,link FROM notifications WHERE account_id=$1 AND type='flow_failed' AND link=$2 ORDER BY user_id", [account, `/flows/${flow}/runs`])).rows;
const counter = async (flow: string) => (await owner.query(
  "SELECT failures FROM automation_failure_alerts WHERE account_id=$1 AND source_kind='flow' AND source_id=$2", [account, flow])).rows;

describe.skipIf(!ownerUrl || !workerUrl)('failed flow runs hand off and alert (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    for (const id of [user, admin, agent, otherUser])
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Run failure test','test-only-hash')", [id, `${id}@example.invalid`]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Run failure A',$2),($3,'Run failure B',$4)", [account, user, otherAccount, otherUser]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'agent'),($5,$6,'owner') ON CONFLICT DO NOTHING",
      [account, user, admin, agent, otherAccount, otherUser]);
    await owner.query('INSERT INTO ai_workspace_settings(account_id,holding_message) VALUES($1,$2)', [account, CUSTOM]);
  });
  beforeEach(() => { h.template.mockReset(); h.text.mockClear(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[account, otherAccount]]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[account, otherAccount]]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[user, admin, agent, otherUser]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a rejected send ends the run failed, sends the custom holding message once, hands over and alerts admins', async () => {
    h.template.mockRejectedValue(rejected());
    const flow = await failingFlow();
    const c = await chat();
    const run = await addRun(flow, c);
    expect(await fire(run)).toBe('fired');
    expect(await runRow(run)).toEqual({ status: 'failed', end_reason: 'send_template_failed' });
    expect(await conversationRow(c.conversation)).toEqual({ status: 'pending', bot_paused: true });
    expect(await handoffs(run)).toEqual([{ payload: { reason: 'run_failed', holding_message: 'sent' } }]);
    expect(h.text).toHaveBeenCalledOnce();
    expect(h.text.mock.calls[0][0]).toMatchObject({ text: CUSTOM, conversationId: c.conversation });
    expect((await intents(run)).filter((i) => i.idempotency_key === `${account}:flow-failed:${run}`)).toEqual([
      { idempotency_key: `${account}:flow-failed:${run}`, status: 'accepted' }]);
    // Owner and admin, never the agent; the body names the reason code only.
    const rows = await alerts(flow);
    expect(rows.map((r) => r.user_id).sort()).toEqual([user, admin].sort());
    expect(rows[0]).toMatchObject({ title: 'Flow "Promo" failed', link: `/flows/${flow}/runs` });
    expect(rows[0].body).toContain('send_template_failed');

    // Once only: ending it again or replaying the timer sends nothing more and adds no alert.
    expect(await withJobScope(scope, () => endRun(databaseAdmin(), run, 'failed', 'send_template_failed'))).toBe(false);
    expect(await fire(run)).toBe('stale');
    expect(h.text).toHaveBeenCalledOnce();
    expect(await handoffs(run)).toHaveLength(1);
    expect(await alerts(flow)).toHaveLength(2);
    expect(await counter(flow)).toEqual([{ failures: 1 }]);
  });

  it('a window older than 24 hours alerts admins but sends nothing and leaves the chat and bot as they were', async () => {
    h.template.mockRejectedValue(rejected());
    const flow = await failingFlow();
    const c = await chat(25 * 3600_000);
    const run = await addRun(flow, c);
    await fire(run);
    expect(await runRow(run)).toMatchObject({ status: 'failed' });
    // Nobody is waiting: a mass template failure must not flood Pending or pause the bot on every chat.
    expect(await conversationRow(c.conversation)).toEqual({ status: 'open', bot_paused: false });
    expect(await handoffs(run)).toEqual([]);
    expect(h.text).not.toHaveBeenCalled();
    expect((await intents(run)).some((i) => i.idempotency_key.includes('flow-failed'))).toBe(false);
    const rows = await alerts(flow);
    expect(rows).toHaveLength(2);
    expect(rows[0].body).toContain('no chat was handed over');
  });

  it('a goal-driven AI send with an unknown outcome blocks the holding message too', async () => {
    const flow = await failingFlow();
    const c = await chat();
    const run = await addRun(flow, c);
    const key = `${account}:flow-ai-goal:${run}:n1:entry:0`;
    await owner.query("INSERT INTO outbound_intents(account_id,idempotency_key,status,last_error) VALUES($1,$2,'unknown','Provider outcome uncertain')", [account, key]);
    expect(await withJobScope(scope, () => endRun(databaseAdmin(), run, 'failed', 'missing_next_node'))).toBe(true);
    expect(h.text).not.toHaveBeenCalled();
    expect(await handoffs(run)).toEqual([{ payload: { reason: 'run_failed', holding_message: 'send_uncertain' } }]);
    // Left for reconciliation, never cleared.
    expect(await intents(run)).toEqual([{ idempotency_key: key, status: 'unknown' }]);
  });

  it('a paused bot gets no holding message and no intent row, and the chat is still handed over', async () => {
    const flow = await failingFlow();
    const c = await chat();
    await owner.query('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.conversation]);
    const run = await addRun(flow, c);
    expect(await withJobScope(scope, () => endRun(databaseAdmin(), run, 'failed', 'api_request_failed'))).toBe(true);
    expect(h.text).not.toHaveBeenCalled();
    expect((await intents(run)).some((i) => i.idempotency_key.includes('flow-failed'))).toBe(false);
    expect(await handoffs(run)).toEqual([{ payload: { reason: 'run_failed', holding_message: 'bot_paused' } }]);
    expect(await conversationRow(c.conversation)).toEqual({ status: 'pending', bot_paused: true });
  });

  it('never sends on top of a send whose outcome is unknown, and leaves that intent for reconciliation', async () => {
    h.template.mockRejectedValue(new Error('socket hang up'));
    const flow = await failingFlow();
    const c = await chat();
    const run = await addRun(flow, c);
    await fire(run);
    expect(await runRow(run)).toMatchObject({ status: 'failed' });
    const rows = await intents(run);
    expect(rows).toEqual([{ idempotency_key: `${account}:flow:${run}:wait:2:0`, status: 'unknown' }]);
    expect(h.text).not.toHaveBeenCalled();
    expect(await handoffs(run)).toEqual([{ payload: { reason: 'run_failed', holding_message: 'send_uncertain' } }]);
    expect(await conversationRow(c.conversation)).toEqual({ status: 'pending', bot_paused: true });
  });

  it('a holding message the provider rejects is not retried and the run handling completes', async () => {
    h.template.mockRejectedValue(rejected());
    h.text.mockRejectedValueOnce(new MetaApiError('Outside window', { httpStatus: 400, code: 131047 }));
    const flow = await failingFlow();
    const c = await chat();
    const run = await addRun(flow, c);
    await fire(run);
    expect(h.text).toHaveBeenCalledOnce();
    expect((await intents(run)).find((i) => i.idempotency_key.includes('flow-failed'))).toMatchObject({ status: 'failed' });
    expect(await handoffs(run)).toEqual([{ payload: { reason: 'run_failed', holding_message: 'send_failed' } }]);
    expect(await alerts(flow)).toHaveLength(2);
  });

  it('an event run without a conversation only alerts', async () => {
    const flow = await failingFlow();
    const run = await addRun(flow, null, 'event');
    expect(await withJobScope(scope, () => endRun(databaseAdmin(), run, 'failed', 'api_request_failed'))).toBe(true);
    expect(h.text).not.toHaveBeenCalled();
    expect(await handoffs(run)).toEqual([]);
    const rows = await alerts(flow);
    expect(rows).toHaveLength(2);
    expect(rows[0].body).toContain('No customer was waiting on a reply, so no chat was handed over.');
  });

  it("leaves the other workspace's notifications, counters and conversations alone", async () => {
    const other = await owner.query("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1", [otherAccount]);
    const counters = await owner.query("SELECT count(*)::int AS n FROM automation_failure_alerts WHERE account_id=$1", [otherAccount]);
    expect(other.rows[0].n).toBe(0);
    expect(counters.rows[0].n).toBe(0);
  });
});
