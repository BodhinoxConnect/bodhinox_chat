import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withJobScope } from '@/lib/jobs/scope';
import { BotRepliesPausedError, ConsentSuppressedError } from '@/lib/whatsapp/bot-pause-error';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

// v1.3-f on PostgreSQL: a message step's Failed path never adds a send after an unclear outcome.
// Meta and webhook delivery are the only fakes: runs, intents, retries, events and messages are real.
const h = vi.hoisted(() => {
  let n = 0;
  const sent = async () => ({ whatsapp_message_id: `wamid.f${++n}` });
  return { sent, text: vi.fn<(args: { text: string }) => Promise<{ whatsapp_message_id: string }>>(), template: vi.fn<() => Promise<{ whatsapp_message_id: string }>>() };
});
vi.mock('@/lib/automations/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: () => h.template(),
}));
vi.mock('@/lib/flows/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/flows/meta-send')>()), engineSendText: (args: { text: string }) => h.text(args),
}));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { handleFlowTimer } from './engine';
import { readNodeStops } from './node-metrics';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const userOf = (account: string) => (account === A ? userA : userB);
const seed = String(Date.now()).slice(-8);
const HOUR = 3_600_000;
let owner: pg.Client;
let phones = 0;
let igAccount = '';
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;

/** first (text, waits for its delay) -> done; its Failed path -> backup (text or template) -> done. */
async function flow(o: { failure?: string; backup?: 'send_message' | 'send_template'; scope?: string; account?: string } = {}): Promise<string> {
  const account = o.account ?? A;
  const id = randomUUID();
  await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,entry_node_id,channel_scope) VALUES($1,$2,$3,'Failed path','active','manual','start',$4)",
    [id, account, userOf(account), o.scope ?? 'whatsapp']);
  const backup = o.backup === 'send_template' ? { template_name: 'come_back', language: 'en', next_node_key: 'done' } : { text: 'Backup', next_node_key: 'done' };
  for (const [key, type, cfg] of [
    ['start', 'start', { next_node_key: 'first' }],
    ['first', 'send_message', { text: 'First', next_node_key: 'done', delay_seconds: 60, ...(o.failure === undefined ? { failure_next: 'backup' } : { failure_next: o.failure }) }],
    ['backup', o.backup ?? 'send_message', backup],
    ['done', 'end', {}],
  ] as const) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [account, id, key, type, JSON.stringify(cfg)]);
  return id;
}
async function addRun(flowId: string, o: { lastCustomerAgo?: number; channel?: 'whatsapp' | 'instagram'; account?: string } = {}) {
  const account = o.account ?? A, user = userOf(account);
  const contact = randomUUID(), conversation = randomUUID(), run = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, account, user, 'C', `1416${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status,channel,instagram_account_id) VALUES($1,$2,$3,$4,'open',$5,$6)",
    [conversation, account, user, contact, o.channel ?? 'whatsapp', o.channel === 'instagram' ? igAccount : null]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,$4)",
    [account, conversation, `in.${randomUUID()}`, new Date(Date.now() - (o.lastCustomerAgo ?? 60_000))]);
  await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
    VALUES($1,$2,$3,$4,$5,$6,'active','first',1,now())`, [run, account, flowId, user, contact, conversation]);
  return run;
}
const fire = (run: string, account = A) => withJobScope({ accountId: account, role: 'owner' }, () =>
  handleFlowTimer({ accountId: account, runId: run, nodeKey: 'first', seq: 1, kind: 'delay' }));
/** The state a worker that died mid-advance leaves: claimed by the timer, not ended, nothing else stored. */
const died = (run: string) => q("UPDATE flow_runs SET status='active',current_node_key='first',transition_seq=2,reprompt_count=0,delay_until=NULL,ended_at=NULL,end_reason=NULL,vars='{}' WHERE id=$1", [run]);
const runRow = async (id: string) => (await q('SELECT status,end_reason,vars FROM flow_runs WHERE id=$1', [id]))[0];
/** The run's customer sends, as [step, status]. */
const intents = async (run: string) => (await q("SELECT idempotency_key AS k,status FROM outbound_intents WHERE idempotency_key LIKE $1 ORDER BY created_at,k", [`%:flow:${run}:%`]))
  .map((i) => [(i.k as string).split(':')[3], i.status]);
const paths = async (run: string) => (await q("SELECT node_key,payload FROM flow_run_events WHERE flow_run_id=$1 AND payload->>'reason'='send_failed_path_taken'", [run]));
const entered = async (run: string) => (await q("SELECT node_key FROM flow_run_events WHERE flow_run_id=$1 AND event_type='node_entered' ORDER BY created_at", [run])).map((e) => e.node_key);
const texts = () => h.text.mock.calls.map((c) => c[0].text);
const refuse = (code: number, httpStatus = 400) => new MetaApiError('Refused', { httpStatus, code });

describe.skipIf(!ownerUrl || !workerUrl)('Failed path of a message step (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    for (const [account, user] of [[A, userA], [B, userB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Failed path','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Failed path',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [account, user]);
    }
    igAccount = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop','unused',$3,$4) RETURNING id`, [A, `86${seed}`, ['instagram_business_manage_messages'], userA]))[0].id;
  });
  beforeEach(() => {
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', 'true');
    h.text.mockReset().mockImplementation(h.sent);
    h.template.mockReset().mockImplementation(h.sent);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('a closed window sends exactly one template and never claims the free-form message', async () => {
    const run = await addRun(await flow({ backup: 'send_template' }), { lastCustomerAgo: 25 * HOUR });
    expect(await fire(run)).toBe('fired');
    expect(await intents(run)).toEqual([['backup', 'accepted']]);
    expect(h.template).toHaveBeenCalledOnce();
    expect(h.text).not.toHaveBeenCalled();
    expect(await runRow(run)).toMatchObject({ status: 'completed', vars: { last_error_code: 'window_closed' } });
    expect(await paths(run)).toEqual([{ node_key: 'first', payload: { reason: 'send_failed_path_taken', code: 'window_closed', node_type: 'send_message', to: 'backup', transition_seq: 2, reprompt_count: 0 } }]);
    // The timer again (a re-run job) changes nothing.
    expect(await fire(run)).toBe('stale');
    expect(h.template).toHaveBeenCalledOnce();
  });

  it('a definite refusal sends the backup once, under its own intent', async () => {
    h.text.mockRejectedValueOnce(refuse(131026));
    const run = await addRun(await flow());
    await fire(run);
    expect(await intents(run)).toEqual([['first', 'failed'], ['backup', 'accepted']]);
    expect(texts()).toEqual(['First', 'Backup']);
    expect(await runRow(run)).toMatchObject({ status: 'completed', vars: { last_error_code: 'meta_131026' } });
  });

  it('a worker that dies after the backup went out: the re-run neither sends again nor fails the run', async () => {
    h.text.mockRejectedValueOnce(refuse(131026));
    const run = await addRun(await flow());
    await fire(run);
    await died(run);
    expect(await fire(run)).toBe('fired');
    expect(texts()).toEqual(['First', 'Backup']);
    expect(await intents(run)).toEqual([['first', 'failed'], ['backup', 'accepted']]);
    expect(await paths(run)).toHaveLength(1);
    expect(await runRow(run)).toMatchObject({ status: 'completed', vars: { last_error_code: 'meta_131026' } });
    expect(await q("SELECT 1 FROM flow_run_events WHERE flow_run_id=$1 AND event_type='handoff'", [run])).toEqual([]);
  });

  describe('a message with the recommended product (backlog 357)', () => {
    const PICK = 'You may like {{contact.productpick}}: {{contact.productlink}}';
    let bestSeller = '';
    /** first shows the pick (a text, or the template's values) -> second; `extra` is merged into first. */
    async function pickFlow(type: 'send_message' | 'send_template', extra: Record<string, unknown> = {}): Promise<string> {
      const id = await flow({ failure: '' });
      const cfg = type === 'send_message' ? { text: PICK } : { template_name: 'come_back', language: 'en', body_params: ['{{contact.productpick}}', '{{contact.productlink}}'] };
      await q("UPDATE flow_nodes SET node_type=$2, config=$3 WHERE flow_id=$1 AND node_key='first'", [id, type, JSON.stringify({ ...cfg, next_node_key: 'second', delay_seconds: 60, ...extra })]);
      await q("INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,'second','send_message',$3)", [A, id, JSON.stringify({ text: 'Second', next_node_key: 'done' })]);
      return id;
    }
    const leftOut = async (run: string) => q("SELECT node_key FROM flow_run_events WHERE flow_run_id=$1 AND event_type='error' AND payload->>'reason'='no_recommended_product'", [run]);
    beforeAll(async () => {
      await q("INSERT INTO shop_storefronts(account_id,handle,published,template) VALUES($1,$2,true,'wellness')", [A, `fp-${A.slice(0, 8)}`]);
      bestSeller = (await q("INSERT INTO shop_products(account_id,name,status,content_reviewed_at) VALUES($1,'Blue mug','published',now()) RETURNING id", [A]))[0].id;
      await q("INSERT INTO shop_variants(account_id,product_id,sku,price_minor,track_inventory) VALUES($1,$2,'FP-1',1000,false)", [A, bestSeller]);
    });
    beforeEach(() => vi.stubEnv('PRODUCT_PICKS_ENABLED', 'true'));
    const fits = (on: boolean) => (on ? q('INSERT INTO shop_product_pairs(account_id,product_id,suggested_id,orders) VALUES($1,$2,$2,5)', [A, bestSeller]) : q('DELETE FROM shop_product_pairs WHERE account_id=$1', [A]));

    it.each(['send_message', 'send_template'] as const)('%s is left out when no product fits, and the flow goes on', async (type) => {
      const run = await addRun(await pickFlow(type));
      await fire(run);
      expect([h.template.mock.calls.length, texts(), await intents(run)]).toEqual([0, ['Second'], [['second', 'accepted']]]);
      expect(await leftOut(run)).toEqual([{ node_key: 'first' }]);
      expect(await runRow(run)).toMatchObject({ status: 'completed' });
    });

    it('goes along the connected Failed path, and ends without a next step; nobody is handed over', async () => {
      const failed = await addRun(await pickFlow('send_template', { failure_next: 'backup' })), last = await addRun(await pickFlow('send_template', { next_node_key: '' }));
      await fire(failed);
      expect([texts(), h.template.mock.calls.length]).toEqual([['Backup'], 0]);
      expect(await runRow(failed)).toMatchObject({ status: 'completed', vars: { last_error_code: 'no_recommended_product' } });
      await fire(last);
      expect(await runRow(last)).toMatchObject({ status: 'completed', end_reason: 'no_recommended_product' });
      expect(await q("SELECT 1 FROM flow_run_events WHERE flow_run_id=ANY($1::uuid[]) AND event_type='handoff'", [[failed, last]])).toEqual([]);
      expect(texts()).toEqual(['Backup']);
    });

    const QUESTION = { prompt_text: PICK, var_key: 'answer' }, TAP = { buttons: [{ index: 0, title: 'Yes', reply_id: 'yes', next_node_key: 'second' }] };
    it.each([['collect_input', QUESTION], ['send_template', TAP]] as const)('%s waits for an answer: left out it ends the flow, or takes the connected Failed path', async (type, extra) => {
      const waiting = async (more: Record<string, unknown> = {}) => {
        const id = await pickFlow('send_template', { ...extra, ...more });
        await q("UPDATE flow_nodes SET node_type=$2 WHERE flow_id=$1 AND node_key='first'", [id, type]);
        return addRun(id);
      };
      const run = await waiting();
      await fire(run);
      expect([h.template.mock.calls.length, texts(), await intents(run), await leftOut(run)]).toEqual([0, [], [], [{ node_key: 'first' }]]);
      expect(await runRow(run)).toEqual({ status: 'completed', end_reason: 'no_recommended_product', vars: {} });
      const failed = await waiting({ failure_next: 'backup' });
      await fire(failed);
      expect([h.template.mock.calls.length, texts()]).toEqual([0, ['Backup']]);
      expect(await runRow(failed)).toMatchObject({ status: 'completed', vars: { last_error_code: 'no_recommended_product' } });
      // The Failed path switched off: ends, not the next step.
      vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', '');
      const off = await waiting({ failure_next: 'backup' });
      await fire(off);
      expect([texts(), (await runRow(off)).end_reason]).toEqual([['Backup'], 'no_recommended_product']);
    });

    it('the backup SMS of a template: a value that needs the product is empty (so the SMS is refused), the others stay', async () => {
      vi.stubEnv('SMS_ENABLED', 'true');
      vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'true');
      h.template.mockRejectedValue(refuse(131026));
      const values = { a: { type: 'static', value: 'See {{contact.productpick}}' }, b: { type: 'static', value: 'See {{contact.productpick|our shop}}' } };
      const backup = () => pickFlow('send_template', { body_params: ['Hi'], fallback_rule: { steps: [{ channel: 'sms', template_id: randomUUID(), values }], on_marketing_limit: false } });
      const stored = async (run: string) => (await q('SELECT values FROM message_fallbacks WHERE source_id=$1', [run])).map((row) => row.values.values);
      const none = await addRun(await backup());
      await fire(none);
      expect(await stored(none)).toEqual([{ a: '', b: 'See our shop' }]);
      await fits(true);
      const some = await addRun(await backup());
      await fire(some);
      expect(await stored(some)).toEqual([{ a: 'See Blue mug', b: 'See Blue mug' }]);
      await fits(false);
    });

    it('goes out with a fallback, with a product, and not with the switch off', async () => {
      const text = 'Try {{contact.productpick|our shop}}';
      await fire(await addRun(await pickFlow('send_message', { text })));
      expect(texts()).toEqual(['Try our shop', 'Second']);
      await fits(true);
      await fire(await addRun(await pickFlow('send_message')));
      expect(texts()[2]).toMatch(new RegExp(`^You may like Blue mug: https?://.+/p/${bestSeller}$`));
      vi.stubEnv('PRODUCT_PICKS_ENABLED', '');
      const off = await addRun(await pickFlow('send_message'));
      await fire(off);
      expect(await leftOut(off)).toHaveLength(1);
      expect(texts().slice(4)).toEqual(['Second']);
      await fits(false);
    });

    it('a step that was sent before the worker died is not called left out when nothing fits any more', async () => {
      const run = await addRun(await pickFlow('send_message'));
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted','{\"whatsapp_message_id\":\"wamid.before\"}')", [A, `${A}:flow:${run}:first:2:0`]);
      await fire(run);
      expect([await leftOut(run), texts()]).toEqual([[], ['Second']]);
    });
  });

  it('the same after a closed window, even when the customer has written since', async () => {
    const run = await addRun(await flow({ backup: 'send_template' }), { lastCustomerAgo: 25 * HOUR });
    await fire(run);
    await died(run);
    await q("UPDATE messages SET created_at=now() WHERE sender_type='customer' AND conversation_id=(SELECT conversation_id FROM flow_runs WHERE id=$1)", [run]);
    expect(await fire(run)).toBe('fired');
    expect(h.template).toHaveBeenCalledOnce();
    expect(h.text).not.toHaveBeenCalled();
    expect(await paths(run)).toHaveLength(1);
    expect(await runRow(run)).toMatchObject({ status: 'completed', vars: { last_error_code: 'window_closed' } });
  });

  it.each([['a network error', () => new Error('socket hang up')], ['a Meta 500', () => refuse(131026, 500)], ['a paused bot', () => new BotRepliesPausedError()]])(
    '%s is unclear: no backup, the run fails as before and the intent is left for review', async (_name, error) => {
      h.text.mockRejectedValueOnce(error());
      const run = await addRun(await flow());
      await fire(run);
      expect(await intents(run)).toEqual([['first', 'unknown']]);
      expect(texts()).toEqual(['First']);
      expect(await entered(run)).not.toContain('backup');
      expect(await runRow(run)).toMatchObject({ status: 'failed', end_reason: 'send_text_failed', vars: {} });
    });

  it('a person who takes the chat over while the send is retried gets no backup on top', async () => {
    const run = await addRun(await flow());
    h.text.mockImplementationOnce(async () => {
      await q('UPDATE conversations SET bot_paused=true WHERE id=(SELECT conversation_id FROM flow_runs WHERE id=$1)', [run]);
      throw refuse(131026);
    });
    await fire(run);
    expect(await entered(run)).not.toContain('backup');
    expect(await paths(run)).toEqual([]);
    expect(await intents(run)).toEqual([['first', 'failed']]);
    expect(await runRow(run)).toMatchObject({ status: 'failed', end_reason: 'send_text_failed', vars: {} });
  });

  it('an opted-out contact gets no backup either', async () => {
    h.text.mockRejectedValueOnce(new ConsentSuppressedError());
    const run = await addRun(await flow());
    await fire(run);
    expect(await entered(run)).not.toContain('backup');
    expect(await intents(run)).toEqual([['first', 'failed']]);
    expect(await runRow(run)).toMatchObject({ status: 'failed', end_reason: 'send_text_failed' });
  });

  it('a 4xx is not enough when an earlier send of the step is unclear, and another workspace\'s intent never counts', async () => {
    const blocked = await addRun(await flow());
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [A, `${A}:flow:${blocked}:first:0:0`]);
    h.text.mockRejectedValueOnce(refuse(131026));
    await fire(blocked);
    expect(await entered(blocked)).not.toContain('backup');
    expect(await runRow(blocked)).toMatchObject({ status: 'failed' });

    const free = await addRun(await flow());
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'unknown')", [B, `${B}:flow:${free}:first:0:0`]);
    h.text.mockReset().mockImplementation(h.sent).mockRejectedValueOnce(refuse(131026));
    await fire(free);
    expect(await runRow(free)).toMatchObject({ status: 'completed' });
  });

  it('a message already accepted before a crash is not followed by a backup when the window has closed since', async () => {
    const run = await addRun(await flow({ backup: 'send_template' }), { lastCustomerAgo: 25 * HOUR });
    // The key this timer's send uses (run-failure.integration.test.ts).
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3)",
      [A, `${A}:flow:${run}:first:2:0`, JSON.stringify({ whatsapp_message_id: 'wamid.before' })]);
    await fire(run);
    expect(h.text).not.toHaveBeenCalled();
    expect(h.template).not.toHaveBeenCalled();
    expect(await runRow(run)).toMatchObject({ status: 'completed', vars: {} });
  });

  it('a throughput limit takes the path only after the automatic retries are used up', async () => {
    for (let i = 0; i < 3; i += 1) h.text.mockRejectedValueOnce(refuse(130429, 429));
    const run = await addRun(await flow({ backup: 'send_template' }));
    await fire(run);
    expect(h.text).toHaveBeenCalledTimes(3);
    expect(h.template).toHaveBeenCalledOnce();
    expect((await q('SELECT outcome FROM send_retry_log WHERE conversation_id=(SELECT conversation_id FROM flow_runs WHERE id=$1) ORDER BY created_at', [run])).map((r) => r.outcome))
      .toEqual(['retrying', 'retrying', 'gave_up']);
    expect((await paths(run)).map((p) => p.payload.code)).toEqual(['meta_130429']);
  });

  it('an Instagram run with a closed window continues when the path is connected, and is cancelled when not', async () => {
    const connected = await addRun(await flow({ scope: 'instagram', failure: 'done' }), { channel: 'instagram', lastCustomerAgo: 25 * HOUR });
    await fire(connected);
    expect(await runRow(connected)).toMatchObject({ status: 'completed', vars: { last_error_code: 'window_closed' } });
    const unconnected = await addRun(await flow({ scope: 'instagram', failure: '' }), { channel: 'instagram', lastCustomerAgo: 25 * HOUR });
    await fire(unconnected);
    expect(await runRow(unconnected)).toMatchObject({ status: 'cancelled', end_reason: 'window_closed' });
    expect(await intents(connected)).toEqual([]);
  });

  it('switched off, a connected path changes nothing', async () => {
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', '');
    const late = await addRun(await flow(), { lastCustomerAgo: 25 * HOUR });
    await fire(late);
    expect(texts()).toEqual(['First']);
    expect(await runRow(late)).toMatchObject({ status: 'completed', vars: {} });

    h.text.mockReset().mockImplementation(h.sent).mockRejectedValueOnce(refuse(131026));
    const failing = await addRun(await flow());
    await fire(failing);
    expect(await entered(failing)).not.toContain('backup');
    expect(await runRow(failing)).toMatchObject({ status: 'failed', end_reason: 'send_text_failed', vars: {} });
    expect((await q("SELECT payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='handoff'", [failing]))).toEqual([{ payload: { reason: 'run_failed', holding_message: 'sent' } }]);
  });

  it('step stats count the path by code, inside the workspace only', async () => {
    const flowId = await flow();
    h.text.mockRejectedValueOnce(refuse(131026));
    await fire(await addRun(flowId));
    const other = await flow({ account: B });
    h.text.mockRejectedValueOnce(refuse(131026));
    await fire(await addRun(other, { account: B }), B);
    const range = { from: new Date(Date.now() - HOUR), to: new Date(Date.now() + HOUR) };
    const read = (account: string, id: string) => withTenant({ accountId: account, role: 'owner' }, (tx) => readNodeStops(tx, account, id, 'first', range), getWorkerPrisma());
    expect(await read(A, flowId)).toMatchObject({ stopped: 0, failure_path: [{ code: 'meta_131026', count: 1 }] });
    expect(await read(B, flowId)).toBeNull();
    vi.stubEnv('FLOW_SEND_FAILURE_PATH_ENABLED', '');
    expect(await read(A, flowId)).not.toHaveProperty('failure_path');
  });
});
