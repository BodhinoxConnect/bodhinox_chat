// Instagram AI Phase 1 (reliability) on a real PostgreSQL: an Instagram inbound
// runs the real inbound pipeline (processInboundActions), which now waits for
// the rest of a burst; the burst job then answers through the Instagram sender.
//   - Tenancy: workspace A's inbound reads only A's AI config and agent; B's
//     prompt and agent never reach the model, and B gets no message.
//   - Durability: a replayed `inbound.actions` job reads its stored "deferred"
//     outcome (stage `ai_reply`) and queues nothing new; a replayed burst job
//     (stage `ai_reply_burst`) sends once.
//   - Credits: one hold per inbound (`inbound:<mid>`), however often it replays.
// Meta is never called (fetch is stubbed) and the model is the in-process fake.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob, handleAutoReplyRetryJob } from './auto-reply';
import { INSTAGRAM_REPLY_RULE } from './agent-profile';
import { dispatchInboundToFlows, handleFlowTimer, startFlowById } from '@/lib/flows/engine';
import { withJobScope } from '@/lib/jobs/scope';
import { createSource } from './knowledge-sources';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from './providers/fake';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test',
  // Gemini runs on the server key, so its replies are charged AI credits (a workspace's own key is not).
  GEMINI_API_KEY: 'test-only-gemini-key',
};
const accountA = randomUUID(), accountB = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID();
const seed = String(Date.now()).slice(-9);
const PROMPT_A = 'Workspace A answers about A-only bakery hours.';
const PROMPT_B = 'Workspace B secret instructions B-ONLY-MARKER.';
const CUSTOMER_TEXT = 'When do you open tomorrow?';
let owner: pg.Client;
let igA = '', igB = '', contactA = '', contactB = '', convA = '', convB = '';
let sends: string[] = [];
/** Instagram itself refuses this many of the next messages for a limit. */
let refusals = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url instanceof Request ? url.url : url);
  if (!/graph\.(instagram|facebook)\.com/.test(href)) throw new Error('network disabled in this test');
  // The "typing..." sender action (Phase 3) is not a message: only sends are counted.
  if (typeof init?.body === 'string' && init.body.includes('"sender_action"')) return json(200, { recipient_id: `96${seed}` });
  if (refusals > 0) { refusals--; return json(400, { error: { message: 'x', code: 4 } }); }
  const mid = `mid.out-${randomUUID()}`;
  sends.push(mid);
  return json(200, { recipient_id: `96${seed}`, message_id: mid });
});

async function addWorkspace(accountId: string, userId: string, igUserId: string, prompt: string, agentName: string) {
  await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'IG AI test','test-only-hash')", [userId, `${userId}@example.invalid`]);
  await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'IG AI',$2)", [accountId, userId]);
  await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
  // Pro: AI and Instagram on, with an AI-credit allowance, so a held credit is visible in usage_events.
  await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
    SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'`, [accountId]);
  const ig = (await owner.query(
    `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
     VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id`,
    [accountId, igUserId, encrypt('test-only-ig-token'), userId])).rows[0].id as string;
  await owner.query(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
    VALUES($1,'gemini','gemini-test',$2,true,false,true,$3)`, [accountId, prompt, userId]);
  await owner.query(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,created_by)
    VALUES($1,$2,'general',$3,ARRAY['instagram'],true,$4)`, [accountId, agentName, prompt, userId]);
  const contact = (await owner.query('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id',
    [accountId, userId, `ig:${igUserId}`, 'IG customer'])).rows[0].id as string;
  await owner.query('INSERT INTO contact_channel_identities(account_id,contact_id,instagram_account_id,external_id) VALUES($1,$2,$3,$4)',
    [accountId, contact, ig, `97${igUserId}`]);
  const conv = (await owner.query(
    `INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id)
     VALUES($1,$2,$3,'instagram',$4) RETURNING id`, [accountId, userId, contact, ig])).rows[0].id as string;
  return { ig, contact, conv };
}

async function inbound(accountId: string, userId: string, conversationId: string, contactId: string, contentType = 'text'): Promise<MessageActionsPayload> {
  const metaMessageId = `mid.in-${randomUUID()}`;
  const messageId = (await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer',$5,$3,$4) RETURNING id`, [accountId, conversationId, CUSTOMER_TEXT, metaMessageId, contentType])).rows[0].id as string;
  return {
    kind: 'message', accountId, conversationId, contactId, userId, messageId, metaMessageId,
    interactiveReplyId: null, contentType: 'text', contentText: CUSTOMER_TEXT,
    wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false,
  } as MessageActionsPayload;
}

const burstJobs = async (accountId: string) => (await owner.query(
  'SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at', [accountId, AI_AUTO_REPLY_BURST_JOB])).rows.map((r) => r.payload as Record<string, unknown>);
const aiMessages = async (conversationId: string) => (await owner.query(
  "SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot' AND ai_generated", [conversationId])).rows.map((r) => r.content_text as string);
const holds = async (accountId: string, mid: string) => (await owner.query(
  "SELECT metric, state FROM usage_events WHERE account_id=$1 AND source_key=$2 AND metric='ai_credit_quarters'", [accountId, `inbound:${mid}`])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram AI auto-reply on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    ({ ig: igA, contact: contactA, conv: convA } = await addWorkspace(accountA, ownerA, `83${seed}`, PROMPT_A, 'Ana'));
    ({ ig: igB, contact: contactB, conv: convB } = await addWorkspace(accountB, ownerB, `84${seed}`, PROMPT_B, 'Bea-B-ONLY'));
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    vi.stubGlobal('fetch', fetchMock);
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
    sends = [];
    refusals = 0;
  });
  afterEach(() => { setAiTransportForTests(null); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('waits for the burst, answers once through Instagram from A\'s own config, and replays never send or charge twice', async () => {
    expect(igA).not.toBe(igB);
    const payload = await inbound(accountA, ownerA, convA, contactA);

    // The webhook worker's job: the AI defers to its burst job (nothing generated or sent yet).
    await processInboundActions(payload);
    expect(fakeCalls()).toHaveLength(0);
    expect(sends).toHaveLength(0);
    const queued = await burstJobs(accountA);
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ conversationId: convA, inboundMessageId: payload.metaMessageId, messageId: payload.messageId });

    // A re-leased inbound.actions job reads the stored "deferred" outcome: no second job, no reply.
    await processInboundActions(payload);
    expect(await burstJobs(accountA)).toHaveLength(1);
    expect(sends).toHaveLength(0);

    // The burst job answers once; a replay of it (stage ai_reply_burst) sends nothing more.
    await handleAutoReplyBurstJob(accountA, queued[0]);
    await handleAutoReplyBurstJob(accountA, queued[0]);
    expect(sends).toHaveLength(1);
    expect(await aiMessages(convA)).toHaveLength(1);

    // Only A's own configuration and agent reached the model, with the Instagram rule.
    const chats = fakeCalls().filter((c) => c.kind === 'chat')
    expect(chats).toHaveLength(1);
    expect(chats[0].systemPrompt).toContain(PROMPT_A);
    expect(chats[0].systemPrompt).toContain(INSTAGRAM_REPLY_RULE);
    expect(chats[0].systemPrompt).not.toContain('B-ONLY');

    // One AI credit hold for the inbound, settled once.
    expect(await holds(accountA, payload.metaMessageId)).toEqual([{ metric: 'ai_credit_quarters', state: 'settled' }]);

    // Workspace B saw nothing: no job, no message, no usage.
    expect(await burstJobs(accountB)).toHaveLength(0);
    expect(await aiMessages(convB)).toHaveLength(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM usage_events WHERE account_id=$1', [accountB])).rows[0].n).toBe(0);
  });

  // Backlog 262, with the real limits module.
  const pauseA = (ms: number | null) => owner.query('UPDATE instagram_accounts SET sends_paused_until=$2 WHERE id=$1', [igA, ms === null ? null : new Date(Date.now() + ms)]);
  const retries = async (messageId: string) => (await owner.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='ai.auto_reply_retry' AND payload->>'messageId'=$2 ORDER BY created_at",
    [accountA, messageId])).rows.map((r) => r.payload as Record<string, unknown>);
  const replyCount = async () => (await owner.query('SELECT ai_reply_count AS n FROM conversations WHERE id=$1', [convA])).rows[0].n as number;

  it('a pause longer than every retry loses no reply; a refused reply gives its slot back and nobody is "away"', async () => {
    vi.stubEnv('INSTAGRAM_LIMIT_PROTECTION_ENABLED', 'true');
    await pauseA(6 * 60 * 60_000);
    const before = await replyCount();
    const payload = await inbound(accountA, ownerA, convA, contactA);
    await processInboundActions(payload);
    await handleAutoReplyBurstJob(accountA, (await burstJobs(accountA)).find((p) => p.messageId === payload.messageId)!);
    for (let i = 0; i < 7; i++) await handleAutoReplyRetryJob(accountA, (await retries(payload.messageId)).at(-1)!);
    const waiting = await retries(payload.messageId);
    expect(waiting).toHaveLength(8);
    expect(waiting.at(-1)).toMatchObject({ attempt: 0, limitWaits: 8 });
    expect(fakeCalls()).toHaveLength(0);
    expect((await owner.query("SELECT 1 FROM inbound_action_steps WHERE message_id=$1 AND stage='away_message'", [payload.messageId])).rows).toHaveLength(0);
    // The pause is over, but Instagram refuses once more: the slot goes back and the reply waits again; then it goes, once.
    await pauseA(null);
    refusals = 1;
    await handleAutoReplyRetryJob(accountA, waiting.at(-1)!);
    expect(sends).toHaveLength(0);
    expect(await replyCount()).toBe(before);
    expect(await retries(payload.messageId)).toHaveLength(9);
    await pauseA(null);
    await handleAutoReplyRetryJob(accountA, (await retries(payload.messageId)).at(-1)!);
    expect(sends).toHaveLength(1);
    expect(await replyCount()).toBe(before + 1);
  });

  /** No flow and no person has A's chat, and no reply is counted yet. */
  const freeChat = async () => {
    await owner.query("UPDATE flow_runs SET status='completed', ended_at=now() WHERE conversation_id=$1 AND status='active'", [convA]);
    await owner.query("UPDATE conversations SET ai_reply_count=0, bot_paused=false, ai_autoreply_disabled=false, assigned_agent_id=NULL, status='open' WHERE id=$1", [convA]);
  };
  /** A live flow with one AI step, started in A's chat: its first answer went out, and the limit protection is on. */
  async function aiStep(config: Record<string, unknown>) {
    vi.stubEnv('INSTAGRAM_LIMIT_PROTECTION_ENABLED', 'true');
    await pauseA(null);
    await freeChat();
    // Room for every turn: the reply cap is not what these tests are about.
    await owner.query('UPDATE ai_configs SET auto_reply_max_per_conversation=10 WHERE account_id=$1', [accountA]);
    const flow = (await owner.query(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
      VALUES($1,$2,'AI','draft','manual','{}','start','instagram') RETURNING id`, [accountA, ownerA])).rows[0].id as string;
    await owner.query(`WITH v AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      SELECT account_id,id,1,trigger_type,trigger_config,'start','{}'::jsonb,channel_scope,$2::jsonb,user_id FROM flows WHERE id=$1 RETURNING id)
      UPDATE flows SET status='active',published_version_id=(SELECT id FROM v) WHERE id=$1`, [flow, JSON.stringify([
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'ai' } },
      { node_key: 'ai', node_type: 'ai_reply', config: { use_knowledge: false, confidence_threshold: 0, next_node_key: 'end', handoff_next: 'staff', finish_next: 'end', ...config } },
      { node_key: 'staff', node_type: 'handoff', config: {} },
      { node_key: 'end', node_type: 'end', config: {} }])]);
    const scoped = <R>(work: () => Promise<R>) => withJobScope({ accountId: accountA, role: 'owner' }, work);
    const run = async () => (await owner.query('SELECT id, status, reprompt_count, transition_seq, delay_until, vars FROM flow_runs WHERE flow_id=$1', [flow])).rows[0];
    const say = async (type = 'text') => {
      const m = await inbound(accountA, ownerA, convA, contactA, type);
      return scoped(() => dispatchInboundToFlows({ accountId: accountA, userId: ownerA, contactId: contactA, conversationId: convA,
        message: { kind: 'text', text: CUSTOMER_TEXT, meta_message_id: m.metaMessageId }, isFirstInboundMessage: false }));
    };
    /** The pause is over and the run's timer comes. */
    const resume = async () => {
      await pauseA(null);
      const { id, transition_seq: seq } = await run();
      await scoped(() => handleFlowTimer({ accountId: accountA, runId: id, nodeKey: 'ai', seq, kind: 'delay' }));
    };
    const first = await inbound(accountA, ownerA, convA, contactA);
    await scoped(() => startFlowById({ accountId: accountA, flowId: flow, userId: ownerA, contactId: contactA, conversationId: convA, entryLimit: false,
      message: { kind: 'text', text: CUSTOMER_TEXT, meta_message_id: first.metaMessageId } }));
    return { run, say, resume };
  }
  const WAITING = { status: 'active', delay_until: expect.any(Date) };

  it('a follow-up on an AI step waits for the pause before the model is asked, and the answer covers what the person wrote meanwhile', async () => {
    const step = await aiStep({ max_turns: 3 });
    expect(await step.run()).toMatchObject({ status: 'active', delay_until: null });
    const asked = fakeCalls().length;
    await pauseA(60 * 60_000);
    // A typed reply to a story is a message too.
    expect(await step.say('story_reply')).toMatchObject({ consumed: true, outcome: 'waiting' });
    expect(await step.run()).toMatchObject(WAITING);
    expect(fakeCalls()).toHaveLength(asked);
    await step.resume();
    expect(sends).toHaveLength(2);
    expect(await step.run()).toMatchObject({ status: 'active', delay_until: null, reprompt_count: 1 });
  });

  it('a follow-up Instagram itself refuses for a limit, twice, is answered once with the stored answer, and the step gives no answer too many', async () => {
    const step = await aiStep({ max_turns: 3 });
    const asked = fakeCalls().length;
    refusals = 2;
    expect(await step.say()).toMatchObject({ consumed: true, outcome: 'waiting' });
    expect(await step.run()).toMatchObject(WAITING);
    expect(await replyCount()).toBe(1);
    await step.resume();
    expect(await step.run()).toMatchObject(WAITING);
    expect(await replyCount()).toBe(1);
    await step.resume();
    expect(sends).toHaveLength(2);
    expect(fakeCalls()).toHaveLength(asked + 1);
    expect(await replyCount()).toBe(2);
    expect(await step.run()).toMatchObject({ status: 'active', delay_until: null, reprompt_count: 1 });
    // The third and last answer moves on.
    await step.say();
    expect(sends).toHaveLength(3);
    expect(await step.run()).toMatchObject({ status: 'completed' });
  });

  it('a first answer refused for a limit takes one reply slot in the end', async () => {
    refusals = 1;
    const step = await aiStep({ max_turns: 3 });
    expect(await step.run()).toMatchObject(WAITING);
    expect(await replyCount()).toBe(0);
    await step.resume();
    expect(sends).toHaveLength(1);
    expect(await replyCount()).toBe(1);
    expect(await step.run()).toMatchObject({ status: 'active', delay_until: null });
  });

  it('a goal step refused for a limit answers once after the pause and counts the turn once', async () => {
    const step = await aiStep({ goals: [{ type: 'capture_lead', fields: ['email'], on_refusal: 'continue' }] });
    const turns = async () => JSON.stringify((await step.run()).vars).match(/"[^"]*turns[^"]*":"?(\d+)/)?.[1];
    expect(sends).toHaveLength(1);
    expect(await turns()).toBe('1');
    refusals = 1;
    expect(await step.say()).toMatchObject({ consumed: true, outcome: 'waiting' });
    expect(await step.run()).toMatchObject(WAITING);
    expect(await turns()).toBe('1');
    await step.resume();
    expect(sends).toHaveLength(2);
    expect(await turns()).toBe('2');
    expect(await replyCount()).toBe(2);
    expect(await step.run()).toMatchObject({ status: 'active', delay_until: null });
  });

  // Before the refusals below: a ready-made answer needs a chat without other unanswered messages.
  it('a ready-made answer refused for a limit gives its slot back and goes once later', async () => {
    vi.stubEnv('INSTAGRAM_LIMIT_PROTECTION_ENABLED', 'true');
    vi.stubEnv('AI_EXACT_ANSWERS_ENABLED', 'true');
    await pauseA(null);
    await freeChat();
    await createSource({ accountId: accountA, userId: ownerA, role: 'owner' }, { kind: 'qa', question: CUSTOMER_TEXT, answer: 'At nine.', exact: true });
    const before = await replyCount();
    const payload = await inbound(accountA, ownerA, convA, contactA);
    await processInboundActions(payload);
    refusals = 1;
    await handleAutoReplyBurstJob(accountA, (await burstJobs(accountA)).find((p) => p.messageId === payload.messageId)!);
    expect(await replyCount()).toBe(before);
    await pauseA(null);
    await handleAutoReplyRetryJob(accountA, (await retries(payload.messageId)).at(-1)!);
    expect(sends).toHaveLength(1);
    expect(await aiMessages(convA)).toContain('At nine.');
    expect(await replyCount()).toBe(before + 1);
  });

  it.each([1, 2])('a follow-up refused with the unclear code %i goes to a person and is never sent again', async (code) => {
    const step = await aiStep({ max_turns: 3 });
    const before = fetchMock.getMockImplementation()!;
    let tries = 0;
    fetchMock.mockImplementation(async (url, init) => (typeof init?.body === 'string' && !init.body.includes('"sender_action"')
      ? (tries++, json(400, { error: { message: 'x', code } })) : before(url, init)));
    try { await step.say(); } finally { fetchMock.mockImplementation(before); }
    expect(await step.run()).toMatchObject({ status: 'handed_off' });
    expect(tries).toBe(1);
  });

  it('a burst job for a message B owns cannot be run under A', async () => {
    const payload = await inbound(accountB, ownerB, convB, contactB);
    // A job payload naming B's conversation, run in A's tenant: A's tenant cannot see B's rows, so nothing is sent.
    await handleAutoReplyBurstJob(accountA, {
      conversationId: convB, contactId: contactB, configOwnerUserId: ownerA,
      inboundMessageId: payload.metaMessageId, messageId: payload.messageId, requireHandoffOnUnavailable: false,
    }).catch(() => undefined);
    expect(sends).toHaveLength(0);
    expect(fakeCalls()).toHaveLength(0);
    expect(await aiMessages(convB)).toHaveLength(0);
  });
});
