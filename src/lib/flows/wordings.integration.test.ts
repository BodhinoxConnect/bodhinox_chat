import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

// v2.4-i on PostgreSQL: several wordings of one DM. Round robin per step, the chosen wording stored on the
// outbound intent so a retry and a needs-review "send again" send the same text, an unclear send never
// re-sent, nothing changed with the switch off, and the rotation table inside its workspace.
// Meta and webhook delivery are the only fakes.
const h = vi.hoisted(() => {
  let n = 0;
  const sent = async () => ({ whatsapp_message_id: `wamid.w${++n}` });
  return { sent, text: vi.fn<(args: { text: string }) => Promise<{ whatsapp_message_id: string }>>() };
});
vi.mock('@/lib/flows/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/flows/meta-send')>()), engineSendText: (args: { text: string }) => h.text(args),
}));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { dispatchInboundToFlows, handleFlowTimer } from './engine';
import { pickWording, readWordingStats, recordWordingReply, recordWordingSend } from './wordings';
import { withTenant } from '@/lib/db/tenant';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { withIntentVariant } from '@/lib/jobs/intent-variant';
import { resolveNeedsReview } from '@/lib/needs-review/review';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID(), userA = randomUUID(), userB = randomUUID();
const userOf = (account: string) => (account === A ? userA : userB);
const seed = String(Date.now()).slice(-8);
let owner: pg.Client;
let phones = 0;
const q = async (sql: string, values: unknown[] = []) => (await owner.query(sql, values)).rows;

const W1 = ['Hello one', 'Hello two', 'Hello three'];
const W2 = ['Bye one', 'Bye two'];
/** start -> first (waits for its delay) -> second -> done, each step with its wordings. */
async function flow(o: { first?: string[]; second?: string[]; firstKey?: string; account?: string } = {}): Promise<string> {
  const account = o.account ?? A;
  const id = randomUUID();
  const firstKey = o.firstKey ?? 'first';
  const first = o.first ?? W1, second = o.second ?? W2;
  await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,entry_node_id,channel_scope) VALUES($1,$2,$3,'Wordings','active','manual','start','whatsapp')",
    [id, account, userOf(account)]);
  for (const [key, type, cfg] of [
    ['start', 'start', { next_node_key: firstKey }],
    [firstKey, 'send_message', { text: first[0], alt_texts: first.slice(1), next_node_key: 'second', delay_seconds: 60 }],
    ['second', 'send_message', { text: second[0], alt_texts: second.slice(1), next_node_key: 'done' }],
    ['done', 'end', {}],
  ] as const) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [account, id, key, type, JSON.stringify(cfg)]);
  return id;
}
async function addRun(flowId: string, o: { account?: string; firstKey?: string } = {}) {
  const account = o.account ?? A, user = userOf(account);
  const contact = randomUUID(), conversation = randomUUID(), run = randomUUID();
  await q('INSERT INTO contacts(id,account_id,user_id,name,phone) VALUES($1,$2,$3,$4,$5)', [contact, account, user, 'C', `1417${seed}${++phones}`]);
  await q("INSERT INTO conversations(id,account_id,user_id,contact_id,status,channel) VALUES($1,$2,$3,$4,'open','whatsapp')", [conversation, account, user, contact]);
  await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,now() - interval '1 minute')",
    [account, conversation, `in.${randomUUID()}`]);
  await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
    VALUES($1,$2,$3,$4,$5,$6,'active',$7,1,now())`, [run, account, flowId, user, contact, conversation, o.firstKey ?? 'first']);
  return run;
}
const fire = (run: string, account = A, nodeKey = 'first') => withJobScope({ accountId: account, role: 'owner' }, () =>
  handleFlowTimer({ accountId: account, runId: run, nodeKey, seq: 1, kind: 'delay' }));
/** The state a worker that died mid-advance leaves, with the conversation back with the bot (an unclear send hands it to the team). */
const died = async (run: string, nodeKey = 'first') => {
  await q("UPDATE conversations SET bot_paused=false,bot_paused_until=NULL,status='open' WHERE id=(SELECT conversation_id FROM flow_runs WHERE id=$1)", [run]);
  await q("UPDATE flow_runs SET status='active',current_node_key=$2,transition_seq=2,reprompt_count=0,delay_until=NULL,ended_at=NULL,end_reason=NULL,vars='{}' WHERE id=$1", [run, nodeKey]);
};
/** The run's sends as [step, status, variant_index], oldest first. */
const intents = async (run: string) => (await q("SELECT idempotency_key AS k,status,variant_index AS v FROM outbound_intents WHERE idempotency_key LIKE $1 ORDER BY created_at,k", [`%:flow:${run}:%`]))
  .map((i) => [(i.k as string).split(':')[3], i.status, i.v]);
const texts = () => h.text.mock.calls.map((c) => c[0].text);
const cursor = async (flowId: string, nodeKey: string) =>
  (await q('SELECT next_index FROM flow_wording_cursors WHERE flow_id=$1 AND node_key=$2', [flowId, nodeKey]))[0]?.next_index ?? null;
const sentEvents = async (run: string) => q("SELECT node_key,payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='message_sent' ORDER BY created_at", [run]);

describe.skipIf(!ownerUrl || !workerUrl)('DM wordings (PostgreSQL)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await getWorkerPrisma().$queryRaw`SELECT 1`;
    for (const [account, user] of [[A, userA], [B, userB]]) {
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Wordings','test-only-hash')", [user, `${user}@example.invalid`]);
      await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Wordings',$2)", [account, user]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [account, user]);
    }
  });
  beforeEach(() => {
    vi.stubEnv('DM_VARIATIONS_ENABLED', 'true');
    h.text.mockReset().mockImplementation(h.sent);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (owner) {
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM outbound_intents WHERE account_id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('sends the wordings in turn per step, stores each choice on its intent, and logs only the index', async () => {
    const id = await flow();
    const runs: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const run = await addRun(id);
      runs.push(run);
      expect(await fire(run)).toBe('fired');
    }
    expect(texts()).toEqual(['Hello one', 'Bye one', 'Hello two', 'Bye two', 'Hello three', 'Bye one', 'Hello one', 'Bye two']);
    const stored = await Promise.all(runs.map(intents));
    expect(stored).toEqual([
      [['first', 'accepted', 0], ['second', 'accepted', 0]],
      [['first', 'accepted', 1], ['second', 'accepted', 1]],
      [['first', 'accepted', 2], ['second', 'accepted', 0]],
      [['first', 'accepted', 0], ['second', 'accepted', 1]],
    ]);
    const events = await sentEvents(runs[2]);
    expect(events.map((e) => [e.node_key, e.payload.wording])).toEqual([['first', 2], ['second', 0]]);
    const json = JSON.stringify(await Promise.all(runs.map(sentEvents)));
    for (const text of [...W1, ...W2]) expect(json).not.toContain(text);
  });

  it('a rate-limited send is retried with the same wording, and the counter moves once', async () => {
    const id = await flow();
    await fire(await addRun(id)); // takes wording 0 of each step
    h.text.mockRejectedValueOnce(new MetaApiError('Throttled', { httpStatus: 400, code: 130429 }));
    const run = await addRun(id);
    expect(await fire(run)).toBe('fired');
    expect(texts().slice(2)).toEqual(['Hello two', 'Hello two', 'Bye two']);
    expect(await intents(run)).toEqual([['first', 'accepted', 1], ['second', 'accepted', 1]]);
    expect(await cursor(id, 'first')).toBe(2);
  });

  it('a rejected send keeps its wording on the failed intent: the next attempt reuses it without moving the counter', async () => {
    const id = await flow();
    await fire(await addRun(id));
    h.text.mockRejectedValueOnce(new MetaApiError('Refused', { httpStatus: 400, code: 131026 }));
    const run = await addRun(id);
    await fire(run);
    expect(await intents(run)).toEqual([['first', 'failed', 1]]);
    expect(await cursor(id, 'first')).toBe(2);
    const key = (await q("SELECT substr(idempotency_key, 38) AS k FROM outbound_intents WHERE idempotency_key LIKE $1", [`%:flow:${run}:first:%`]))[0].k as string;
    const pick = await pickWording({ accountId: A, flowId: id, nodeKey: 'first', intentKey: key, wordings: W1 });
    expect(pick).toEqual({ text: 'Hello two', index: 1 });
    await withIntentVariant(key, pick.index, () => dispatchOnce(A, key, async () => h.text({ text: pick.text }), { retryRejected: true }));
    expect(texts().at(-1)).toBe('Hello two');
    expect(await intents(run)).toEqual([['first', 'accepted', 1]]);
    expect(await cursor(id, 'first')).toBe(2);
  });

  it('an unclear send is never sent again; after a needs-review "send again" the same wording goes out (a node key with "_")', async () => {
    const id = await flow({ firstKey: 'say_hi' });
    const run = await addRun(id, { firstKey: 'say_hi' });
    await q('INSERT INTO flow_wording_cursors(account_id,flow_id,node_key,next_index) VALUES($1,$2,$3,2)', [A, id, 'say_hi']);
    h.text.mockRejectedValueOnce(new Error('socket hang up'));
    await fire(run, A, 'say_hi');
    expect(await intents(run)).toEqual([['say_hi', 'unknown', 2]]);
    // The same step key again: refused as uncertain, nothing sent.
    await died(run, 'say_hi');
    await fire(run, A, 'say_hi');
    expect(h.text).toHaveBeenCalledTimes(1);
    const intent = (await q("SELECT id, substr(idempotency_key, 38) AS k FROM outbound_intents WHERE idempotency_key LIKE $1", [`%:flow:${run}:say_hi:%`]))[0];
    // A newer reviewed send of another step whose key differs only where "_" stands: an unescaped LIKE would take its wording.
    await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,variant_index,created_at) VALUES($1,$2,'accepted',0,now() + interval '1 minute')",
      [A, `${A}:${(intent.k as string).replaceAll('say_hi', 'sayXhi')}#reviewed:${randomUUID()}`]);
    await resolveNeedsReview({ accountId: A, role: 'owner', userId: userA }, intent.id, 'send_again');
    await died(run, 'say_hi');
    expect(await fire(run, A, 'say_hi')).toBe('fired');
    expect(texts()).toEqual(['Hello three', 'Hello three', 'Bye one']);
    expect(await cursor(id, 'say_hi')).toBe(3);
  });

  it('with the switch off sends the first text, stores no wording, writes no counter and logs no index', async () => {
    vi.stubEnv('DM_VARIATIONS_ENABLED', '');
    const id = await flow();
    const runs = [await addRun(id), await addRun(id)];
    for (const run of runs) await fire(run);
    expect(texts()).toEqual(['Hello one', 'Bye one', 'Hello one', 'Bye one']);
    for (const run of runs) {
      expect(await intents(run)).toEqual([['first', 'accepted', null], ['second', 'accepted', null]]);
      for (const e of await sentEvents(run)) expect(e.payload).not.toHaveProperty('wording');
    }
    expect(await q('SELECT 1 FROM flow_wording_cursors WHERE flow_id=$1', [id])).toEqual([]);
  });

  describe('which wording works best (left-c)', () => {
    const stats = (flowId: string, account = A) => withTenant({ accountId: account, role: 'viewer', userId: userOf(account) }, (tx) => readWordingStats(tx, account, flowId));
    const people = async (run: string) => (await q('SELECT contact_id, conversation_id FROM flow_runs WHERE id=$1', [run]))[0] as { contact_id: string; conversation_id: string };
    /** The run's customer writes now; the inbound job's own call follows. */
    const answer = async (run: string, o: { account?: string; at?: string } = {}) => {
      const account = o.account ?? A, who = await people(run), id = `in.${randomUUID()}`;
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','ok',$3,clock_timestamp() + $4::interval)",
        [account, who.conversation_id, id, o.at ?? '0 seconds']);
      const count = () => recordWordingReply({ accountId: account, contactId: who.contact_id, conversationId: who.conversation_id, messageId: id });
      await count();
      return { id, count };
    };

    it('counts each send, and the first reply only, for the newest wording the customer got', async () => {
      const id = await flow();
      const one = await addRun(id), two = await addRun(id);
      await fire(one);
      await fire(two);
      expect(await stats(id)).toEqual({ first: [{ index: 0, sends: 1, replies: 0 }, { index: 1, sends: 1, replies: 0 }],
        second: [{ index: 0, sends: 1, replies: 0 }, { index: 1, sends: 1, replies: 0 }] });
      await answer(one);
      await answer(one, { at: '1 second' });
      expect((await stats(id))?.second).toEqual([{ index: 0, sends: 1, replies: 1 }, { index: 1, sends: 1, replies: 0 }]);
      expect((await stats(id))?.first.map((s) => s.replies)).toEqual([0, 0]);
    });

    it('counts through the inbound path, before the bots decide', async () => {
      const id = await flow(), run = await addRun(id);
      await fire(run);
      const who = await people(run), message = `in.${randomUUID()}`;
      await q("UPDATE conversations SET bot_paused=true WHERE id=$1", [who.conversation_id]);
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','ok',$3,clock_timestamp())", [A, who.conversation_id, message]);
      await withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({ accountId: A, userId: userA, contactId: who.contact_id, conversationId: who.conversation_id,
        message: { kind: 'text', text: 'ok', meta_message_id: message }, isFirstInboundMessage: false }));
      expect((await stats(id))?.second).toEqual([{ index: 0, sends: 1, replies: 1 }]);
    });

    it('counts no reply after 24 hours, from another contact, from before the send, or to an unconfirmed private reply', async () => {
      const id = await flow();
      const late = await addRun(id), quiet = await addRun(id), unclear = await addRun(id);
      for (const run of [late, quiet, unclear]) await fire(run);
      await q("UPDATE flow_run_events SET created_at=now() - interval '25 hours' WHERE flow_run_id=$1", [late]);
      await answer(late);
      // The customer's message from before the send, counted again by a retried job.
      const who = await people(quiet);
      const [old] = await q("SELECT message_id FROM messages WHERE conversation_id=$1 AND sender_type='customer'", [who.conversation_id]);
      await recordWordingReply({ accountId: A, contactId: who.contact_id, conversationId: who.conversation_id, messageId: old.message_id });
      // Another contact with the same conversation id, and the other workspace.
      const stranger = await people(late);
      const mine = await answer(quiet, { account: A, at: '1 hour' }).then(() => null, () => null);
      expect(mine).toBeNull();
      await recordWordingReply({ accountId: A, contactId: stranger.contact_id, conversationId: who.conversation_id, messageId: old.message_id });
      await recordWordingReply({ accountId: B, contactId: who.contact_id, conversationId: who.conversation_id, messageId: old.message_id });
      await q(`UPDATE flow_run_events SET payload=payload || '{"outcome":"needs_check"}' WHERE flow_run_id=$1`, [unclear]);
      await answer(unclear);
      // Only the quiet contact's own later message counted, once.
      expect(Object.values((await stats(id)) ?? {}).flat().reduce((sum, s) => sum + s.replies, 0)).toBe(1);
    });

    it('shows a flow of the own workspace only, and with the switch off counts nothing', async () => {
      const id = await flow();
      await recordWordingSend({ accountId: A, flowId: id, nodeKey: 'first', index: 2 });
      expect(await stats(id)).toEqual({ first: [{ index: 2, sends: 1, replies: 0 }] });
      expect(await stats(id, B)).toBeNull();
      // Never throws: another workspace's flow id is refused by the foreign key.
      await expect(recordWordingSend({ accountId: B, flowId: id, nodeKey: 'first', index: 2 })).resolves.toBeUndefined();
      vi.stubEnv('DM_VARIATIONS_ENABLED', '');
      const run = await addRun(id);
      await fire(run);
      await recordWordingSend({ accountId: A, flowId: id, nodeKey: 'first', index: 2 });
      await answer(run);
      expect(await stats(id)).toEqual({ first: [{ index: 2, sends: 1, replies: 0 }] });
    });
  });

  it('other sends store no wording, even a nested send inside a tagged one', async () => {
    const key = `test:${randomUUID()}`;
    await dispatchOnce(A, key, async () => ({ ok: true }));
    await withIntentVariant(`${key}:outer`, 3, () => dispatchOnce(A, `${key}:inner`, async () => ({ ok: true })));
    const rows = await q('SELECT variant_index AS v FROM outbound_intents WHERE idempotency_key = ANY($1::text[])', [[`${A}:${key}`, `${A}:${key}:inner`]]);
    expect(rows).toEqual([{ v: null }, { v: null }]);
  });

  it('refuses a wording index above 4, and the check is validated', async () => {
    await expect(q("INSERT INTO outbound_intents(account_id,idempotency_key,status,variant_index) VALUES($1,$2,'failed',5)", [A, `${A}:test:${randomUUID()}`]))
      .rejects.toThrow(/outbound_intents_variant_index_check/);
    expect(await q("SELECT convalidated FROM pg_constraint WHERE conname='outbound_intents_variant_index_check'")).toEqual([{ convalidated: true }]);
  });

  describe('tenancy', () => {
    const as = async <T>(role: 'bodhinox_app' | 'bodhinox_worker', account: string, fn: () => Promise<T>): Promise<T> => {
      await q('BEGIN');
      try {
        await q(`SET LOCAL ROLE ${role}`);
        await q("SELECT set_config('app.account_id',$1,true),set_config('app.user_id',$2,true),set_config('app.account_role','owner',true)", [account, userOf(account)]);
        return await fn();
      } finally {
        await q('ROLLBACK');
      }
    };

    it('forces row-level security; each workspace sees and moves only its own counters', async () => {
      expect(await q("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid='flow_wording_cursors'::regclass"))
        .toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
      const flowA = await flow(), flowB = await flow({ account: B });
      for (let i = 0; i < 2; i += 1) await pickWording({ accountId: A, flowId: flowA, nodeKey: 'first', intentKey: null, wordings: W1 });
      await pickWording({ accountId: B, flowId: flowB, nodeKey: 'first', intentKey: null, wordings: W1 });
      expect([await cursor(flowA, 'first'), await cursor(flowB, 'first')]).toEqual([2, 1]);
      for (const role of ['bodhinox_app', 'bodhinox_worker'] as const) {
        const seen = await as(role, B, () => q('SELECT flow_id FROM flow_wording_cursors WHERE flow_id=$1', [flowA]));
        expect(seen, role).toEqual([]);
      }
      await expect(as('bodhinox_worker', B, () => q('INSERT INTO flow_wording_cursors(account_id,flow_id,node_key) VALUES($1,$2,$3)', [A, flowA, 'x'])))
        .rejects.toThrow(/row-level security/);
      await expect(as('bodhinox_app', A, () => q('INSERT INTO flow_wording_cursors(account_id,flow_id,node_key) VALUES($1,$2,$3)', [A, flowA, 'y'])))
        .rejects.toThrow(/permission denied/);
      await expect(as('bodhinox_app', A, () => q('UPDATE flow_wording_cursors SET next_index=0 WHERE flow_id=$1', [flowA])))
        .rejects.toThrow(/permission denied/);
    });

    it("never reuses another workspace's stored wording for the same key suffix", async () => {
      const flowA = await flow();
      const suffix = `flow:${randomUUID()}:first:2:0`;
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,variant_index) VALUES($1,$2,'failed',2)", [B, `${B}:${suffix}`]);
      const pick = await pickWording({ accountId: A, flowId: flowA, nodeKey: 'first', intentKey: suffix, wordings: W1 });
      expect(pick.index).toBe(0);
    });
  });
});
