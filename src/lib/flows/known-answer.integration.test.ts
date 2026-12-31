import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { encrypt } from '@/lib/whatsapp/encryption';

// A05 on PostgreSQL: "Skip if we already know the answer" (126) and "returning customer" (120). Meta's HTTP call and
// webhook delivery are the only fakes.
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { databaseAdmin } from './admin-client';
import { todayIn } from './date-answer';
import { dispatchInboundToFlows, handleFlowTimer } from './engine';
import { conditionSubject } from './engine/crm';
import { knownVisitVar, skipKnownAnswer } from './engine/known-answer';
import { ALL_CAPABILITIES } from './node-registry';
import type { FlowNodeRow, FlowRunRow } from './types';
import { publishFlow } from './versions';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

type Node = [key: string, type: string, config: Record<string, unknown>];
type Channel = 'whatsapp' | 'instagram' | 'webchat';
const A = randomUUID(), B = randomUUID(), user = randomUUID();
const seed = String(Date.now()).slice(-8);
const HOUR = 3_600_000;
const sent: string[] = [];
let owner: pg.Client;
let counter = 0;
let cityField = '', igAccount = '', widget = '';
const q = async (sql: string, params: unknown[] = []) => (await owner.query(sql, params)).rows;
const inA = <T>(fn: () => Promise<T>) => withJobScope({ accountId: A, role: 'owner' }, fn);

const START: Node = ['start', 'start', { next_node_key: 'ask' }];
const ask = (extra: Record<string, unknown> = {}): Node => ['ask', 'collect_input', { prompt_text: 'Which city?', var_key: 'city',
  save_to: { target: 'custom_field', key: cityField }, skip_if_known: true, next_node_key: 'thanks', ...extra }];
const thanks = (extra: Record<string, unknown> = {}): Node => ['thanks', 'send_message', { text: 'So {{vars.city}}', next_node_key: '', ...extra }];

async function flow(nodes: Node[]) {
  const id = randomUUID(), keyword = `known${seed}n${++counter}x`;
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,$3,'Known','draft','keyword',$4,'start','whatsapp')`, [id, A, user, JSON.stringify({ keywords: [keyword] })]);
  for (const [key, type, cfg] of nodes)
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, id, key, type, JSON.stringify(cfg)]);
  return { id, keyword };
}
const publish = (flowId: string) => withTenant({ accountId: A, userId: user, role: 'owner' }, (tx) =>
  publishFlow(tx, { accountId: A, flowId, userId: user, caps: ALL_CAPABILITIES }));
const live = async (nodes: Node[]) => { const f = await flow(nodes); await publish(f.id); return f; };

async function chat(contact: string, channel: Channel, account = A) {
  const id = randomUUID();
  await q('INSERT INTO conversations(id,account_id,user_id,contact_id,status,channel,instagram_account_id,web_widget_id) VALUES($1,$2,$3,$4,\'open\',$5,$6,$7)',
    [id, account, user, contact, channel, channel === 'instagram' ? igAccount : null, channel === 'webchat' ? widget : null]);
  return id;
}
async function customer(city?: string, account = A) {
  const contact = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, account, user, 'Asha', `1417${seed}${++counter}`]);
  if (city !== undefined) await know(contact, city);
  return { contact, conversation: await chat(contact, 'whatsapp', account) };
}
const know = (contact: string, value: string) => q(`INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)
  ON CONFLICT (contact_id,custom_field_id) DO UPDATE SET value=excluded.value`, [A, contact, cityField, value]);
type Customer = Awaited<ReturnType<typeof customer>>;
const wrote = async (conversation: string, ageHours: number, o: { sender?: string; account?: string; flag?: 'hidden_at' | 'deleted_by_customer_at' } = {}) => {
  const [row] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
    VALUES($1,$2,$3,'text','old',$4,$5) RETURNING id`, [o.account ?? A, conversation, o.sender ?? 'customer', `old.${randomUUID()}`, new Date(Date.now() - ageHours * HOUR)]);
  if (o.flag) await q(`UPDATE messages SET ${o.flag}=now()${o.flag === 'hidden_at' ? `,hidden_by='${user}'` : ''} WHERE id=$1`, [row.id]);
};
const say = async (c: Customer, text: string) => {
  const id = `wamid.in.${randomUUID()}`;
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id) VALUES($1,$2,'customer','text',$3,$4)",
    [A, c.conversation, text, id]);
  return inA(() => dispatchInboundToFlows({ accountId: A, userId: user, contactId: c.contact,
    conversationId: c.conversation, message: { kind: 'text', text, meta_message_id: id }, isFirstInboundMessage: false }));
};
const runsOf = (flowId: string) => q('SELECT id,status,current_node_key,vars FROM flow_runs WHERE flow_id=$1 ORDER BY started_at', [flowId]);
const eventsOf = (runId: string) => q('SELECT event_type,node_key,payload FROM flow_run_events WHERE flow_run_id=$1 ORDER BY created_at,id', [runId]);

/** A run row on `conversation`, and the question tried on it directly: for the formats and for channels without a flow here. */
async function tryStep(c: { contact: string; conversation: string }, config: Record<string, unknown>) {
  const { id: flowId } = await flow([START]);
  const [run] = await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key)
    VALUES($1,$2,$3,$4,$5,'active','start') RETURNING *`, [A, flowId, user, c.contact, c.conversation]) as FlowRunRow[];
  const node = { node_key: 'ask', node_type: 'collect_input', config } as unknown as FlowNodeRow;
  const skipped = await inA(() => skipKnownAnswer(databaseAdmin(), run, node));
  const vars = { ...(await runsOf(flowId))[0].vars };
  const visited = vars[knownVisitVar('ask')] === run.id;
  delete vars[knownVisitVar('ask')];
  await q("UPDATE flow_runs SET status='completed',ended_at=now() WHERE id=$1", [run.id]);
  return { skipped, vars, visited };
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Known answers and returning customers (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getPrisma().$queryRaw`SELECT 1`;
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Known','test-only-hash')", [user, `${user}@example.invalid`]);
    for (const id of [A, B]) {
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Known',$2)", [id, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [id, user]);
    }
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,'waba-known',$4,'connected',true)`, [A, user, `pn-${A.slice(0, 8)}`, encrypt('token-test')]);
    igAccount = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`, [A, `84${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic'], user]))[0].id;
    widget = (await q('INSERT INTO web_widgets(account_id,name,public_key) VALUES($1,$2,$3) RETURNING id', [A, 'Site', `wk_${randomUUID().replace(/-/g, '').slice(0, 24)}`]))[0].id;
    cityField = (await q("INSERT INTO custom_fields(account_id,user_id,field_name) VALUES($1,$2,'City') RETURNING id", [A, user]))[0].id;
  });
  beforeEach(() => {
    vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', 'true');
    sent.length = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { text?: { body: string }; interactive?: { body?: { text: string } } };
      sent.push(body.text?.body ?? body.interactive?.body?.text ?? '');
      return Response.json({ messages: [{ id: `wamid.known.${randomUUID()}` }] });
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1)', [[A, B]]);
      await q('DELETE FROM accounts WHERE id=ANY($1)', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  describe('skip if we already know the answer', () => {
    it('uses the stored answer, asks nothing, runs no action after the answer, and never logs the value', async () => {
      const tag = randomUUID();
      await q("INSERT INTO tags(id,account_id,user_id,name) VALUES($1,$2,$3,'answered')", [tag, A, user]);
      const { id, keyword } = await live([START, ask({ on_success_actions: [{ type: 'add_tag', tag_id: tag }] }), thanks()]);
      const c = await customer('Pune');
      await say(c, keyword);
      expect(sent).toEqual(['So Pune']);
      const [run] = await runsOf(id);
      expect(run).toMatchObject({ status: 'completed', vars: { city: 'Pune' } });
      expect(await q('SELECT 1 FROM contact_tags WHERE contact_id=$1', [c.contact])).toEqual([]);
      const events = await eventsOf(run.id);
      expect(events.filter((e) => e.payload.skipped)).toEqual([{ event_type: 'node_entered', node_key: 'ask', payload: { skipped: true, reason: 'already_known' } }]);
      expect(JSON.stringify(events)).not.toContain('Pune');
      expect(events.some((e) => e.event_type === 'attribute_set')).toBe(false);
    });

    it('asks when nothing is stored, saves the answer, and skips in the next run', async () => {
      const { id, keyword } = await live([START, ask(), thanks()]);
      const c = await customer();
      await say(c, keyword);
      expect(sent).toEqual(['Which city?']);
      await say(c, 'Goa');
      expect(sent).toEqual(['Which city?', 'So Goa']);
      await say(c, keyword);
      expect(sent).toEqual(['Which city?', 'So Goa', 'So Goa']);
      expect((await runsOf(id)).map((r) => r.status)).toEqual(['completed', 'completed']);
    });

    it('asks at the second visit in a run: "Is this right?" "No"', async () => {
      const { keyword } = await live([START, ask({ next_node_key: 'right' }),
        ['right', 'collect_input', { prompt_text: '{{vars.city}}?', var_key: 'right', validation: 'boolean', next_node_key: 'check' }],
        ['check', 'condition', { subject: 'var', subject_key: 'right', operator: 'equals', value: 'true', true_next: 'thanks', false_next: 'ask' }], thanks()]);
      const c = await customer('Pune');
      await say(c, keyword);
      await say(c, 'no');
      expect(sent).toEqual(['Pune?', 'Which city?']);
      await say(c, 'Goa');
      await say(c, 'no');
      expect(sent.slice(2)).toEqual(['Goa?', 'Which city?']);
    });

    it('a loop of questions without a customer in between ends in a question', async () => {
      const { keyword } = await live([START, ask({ next_node_key: 'ask' })]);
      await say(await customer('Pune'), keyword);
      expect(sent).toEqual(['Which city?']);
    });

    it('asks while the switch is off, also for a flow that is already live', async () => {
      const { keyword } = await live([START, ask(), thanks()]);
      vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', '');
      const c = await customer('Pune');
      await say(c, keyword);
      expect(sent).toEqual(['Which city?']);
      await say(c, 'Goa');
      expect(sent).toEqual(['Which city?', 'So Goa']);
      await expect(publish((await flow([START, ask(), thanks()])).id)).rejects.toMatchObject({ code: 'invalid' });
    });

    it('checks the stored value like a typed answer, in every format', async () => {
      const c = await customer('');
      const step = (extra: Record<string, unknown>) => ({ prompt_text: 'x', var_key: 'v', save_to: { target: 'custom_field', key: cityField }, skip_if_known: true, next_node_key: '', ...extra });
      const soon = new Date(Date.now() + 5 * 24 * HOUR).toISOString().slice(0, 10);
      const cases: Array<[Record<string, unknown>, stored: string, vars: Record<string, string> | null]> = [
        [{}, ' Pune ', { v: 'Pune' }], [{}, '', null], [{}, '   ', null],
        [{ validation: 'email' }, 'a@b.co', { v: 'a@b.co' }], [{ validation: 'email' }, 'a@b', null],
        [{ validation: 'phone' }, '+919876543210', { v: '+919876543210' }], [{ validation: 'phone' }, '12', null],
        [{ validation: 'number', min: 1, max: 10 }, '5', { v: '5' }], [{ validation: 'number', min: 1, max: 10 }, '50', null],
        [{ validation: 'boolean' }, 'Yes', { v: 'true' }], [{ validation: 'boolean' }, 'maybe', null],
        [{ validation: 'regex', regex: '[A-Z]{3}' }, 'ABC', { v: 'ABC' }], [{ validation: 'regex', regex: '[A-Z]{3}' }, 'ABCD', null],
        [{ validation: 'date' }, '24/12/2026', { v: '2026-12-24' }], [{ validation: 'date' }, 'soon', null],
        [{ validation: 'date', date_window: 'any' }, '2026-12-24', { v: '2026-12-24', v_text: 'Thu, 24 Dec' }],
        [{ validation: 'date', date_window: 'future', date_max_days: 60 }, '2020-01-01', null],
        // A word meant the day after it was written; it is not a known date.
        [{ validation: 'date', date_window: 'any' }, 'tomorrow', null],
      ];
      for (const [extra, stored, vars] of cases) {
        await know(c.contact, stored);
        expect(await tryStep(c, step(extra)), JSON.stringify([extra, stored])).toEqual({ skipped: vars !== null, vars: vars ?? {}, visited: true });
      }
      await know(c.contact, soon);
      expect(await tryStep(c, step({ validation: 'date', date_window: 'future', date_max_days: 60 }))).toMatchObject({ skipped: true, vars: { v: soon } });
      expect(todayIn('Asia/Kolkata') < soon).toBe(true);
    });

    it('reads contact fields too, and asks when there is nowhere to look', async () => {
      const c = await customer('Pune');
      const step = (extra: Record<string, unknown>) => ({ prompt_text: 'x', var_key: 'v', skip_if_known: true, next_node_key: '', ...extra });
      expect(await tryStep(c, step({ save_to: { target: 'contact_field', key: 'name' } }))).toMatchObject({ skipped: true, vars: { v: 'Asha' } });
      expect(await tryStep(c, step({ save_to: { target: 'contact_field', key: 'email' } }))).toMatchObject({ skipped: false, vars: {} });
      expect(await tryStep(c, step({ save_to: { target: 'contact_field', key: 'password' } }))).toMatchObject({ skipped: false, vars: {} });
      expect(await tryStep(c, step({}))).toMatchObject({ skipped: false, vars: {} });
      expect(await tryStep(c, step({ save_to: { target: 'custom_field', key: cityField }, skip_if_known: undefined }))).toEqual({ skipped: false, vars: {}, visited: false });
    });

    it('works on Instagram and never on website chat', async () => {
      const { contact } = await customer('Pune');
      const config = ask()[2];
      expect(await tryStep({ contact, conversation: await chat(contact, 'instagram') }, config)).toMatchObject({ skipped: true, vars: { city: 'Pune' } });
      expect(await tryStep({ contact, conversation: await chat(contact, 'webchat') }, config)).toMatchObject({ skipped: false, vars: {} });
    });

    it('a run in another flow with the same step key is a first visit again', async () => {
      const c = await customer('Pune');
      const { id: flowId } = await flow([START]);
      const [run] = await q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,vars)
        VALUES($1,$2,$3,$4,$5,'active','start',$6) RETURNING *`, [A, flowId, user, c.contact, c.conversation, { [knownVisitVar('ask')]: randomUUID() }]) as FlowRunRow[];
      const node = { node_key: 'ask', node_type: 'collect_input', config: ask()[2] } as unknown as FlowNodeRow;
      expect(await inA(() => skipKnownAnswer(databaseAdmin(), run, node))).toBe(true);
      expect(await inA(() => skipKnownAnswer(databaseAdmin(), run, node))).toBe(false);
    });
  });

  describe('returning customer', () => {
    const fact = async (c: { contact: string; conversation: string }, startedAt = new Date()) => inA(() => conditionSubject(databaseAdmin(),
      { id: randomUUID(), account_id: A, contact_id: c.contact, conversation_id: c.conversation, started_at: startedAt.toISOString(), vars: {} } as unknown as FlowRunRow,
      { subject: 'system', subject_key: 'returning', operator: 'equals', value: 'true' }));

    it('a first message, and a second in the same hour, are new; a message from last week is returning', async () => {
      const c = await customer();
      expect(await fact(c)).toBe('false');
      await wrote(c.conversation, 0);
      expect(await fact(c)).toBe('false');
      await wrote(c.conversation, 0.5);
      await wrote(c.conversation, 23.9);
      expect(await fact(c)).toBe('false');
      await wrote(c.conversation, 24 * 7);
      expect(await fact(c)).toBe('true');
    });

    it('counts any chat of the contact, only messages the customer wrote, and none that is hidden or deleted', async () => {
      const c = await customer();
      await wrote(c.conversation, 100, { sender: 'agent' });
      await wrote(c.conversation, 100, { sender: 'bot' });
      for (const flag of ['hidden_at', 'deleted_by_customer_at'] as const) await wrote(c.conversation, 100, { flag });
      expect(await fact(c)).toBe('false');
      await wrote(await chat(c.contact, 'instagram'), 100);
      expect(await fact(c)).toBe('true');
      const other = await customer();
      await wrote(await chat(other.contact, 'webchat'), 100);
      expect(await fact(other)).toBe('true');
    });

    it('never reads another contact or another workspace', async () => {
      const c = await customer(), neighbour = await customer(), foreign = await customer(undefined, B);
      await wrote(neighbour.conversation, 100);
      await wrote(foreign.conversation, 100, { account: B });
      expect(await fact(c)).toBe('false');
      expect(await fact({ contact: foreign.contact, conversation: c.conversation })).toBe('false');
    });

    it('is not answered on website chat', async () => {
      const c = await customer();
      await wrote(c.conversation, 100);
      expect(await fact({ contact: c.contact, conversation: await chat(c.contact, 'webchat') })).toBeUndefined();
    });

    it('steers a live flow, and a run that waited two days still sees a new customer', async () => {
      const branch: Node[] = [['start', 'start', { next_node_key: 'who' }],
        ['who', 'condition', { rules: [{ subject: 'system', subject_key: 'returning', operator: 'equals', value: 'true' }], true_next: 'back', false_next: 'hello' }],
        ['back', 'send_message', { text: 'Welcome back', next_node_key: '' }], ['hello', 'send_message', { text: 'Hello', next_node_key: '' }]];
      const { id, keyword } = await live(branch);
      vi.stubEnv('FLOW_EXTRA_STEPS_ENABLED', '');
      const fresh = await customer(), old = await customer();
      await wrote(old.conversation, 48);
      await say(fresh, keyword);
      await say(old, keyword);
      expect(sent).toEqual(['Hello', 'Welcome back']);
      await expect(publish((await flow(branch)).id)).rejects.toMatchObject({ code: 'invalid' });

      // Started two days ago by the customer's first message; the condition is only reached now.
      const waiting = await customer();
      await wrote(waiting.conversation, 48);
      await wrote(waiting.conversation, 1);
      const [run] = await q(`INSERT INTO flow_runs(account_id,flow_id,flow_version_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,started_at,delay_until)
        SELECT $1,id,published_version_id,$2,$3,$4,'active','who',1,now()-interval '48 hours',now() FROM flows WHERE id=$5 RETURNING id`,
        [A, user, waiting.contact, waiting.conversation, id]);
      await inA(() => handleFlowTimer({ accountId: A, runId: run.id, nodeKey: 'who', seq: 1, kind: 'delay' }));
      expect(sent.at(-1)).toBe('Hello');
      expect(sent).toHaveLength(3);
    });

  });

  it('nothing changed: a question without the setting is asked although the answer is known, and a waiting run goes on', async () => {
    const plain = ask();
    delete plain[2].skip_if_known;
    const { id, keyword } = await live([START, plain, thanks()]);
    const c = await customer('Pune');
    await say(c, keyword);
    expect(sent).toEqual(['Which city?']);
    expect((await runsOf(id))[0]).toMatchObject({ status: 'active', current_node_key: 'ask', vars: {} });
    await say(c, 'Goa');
    expect(sent).toEqual(['Which city?', 'So Goa']);
    expect((await runsOf(id))[0].vars).toEqual({ city: 'Goa' });
  });
});
