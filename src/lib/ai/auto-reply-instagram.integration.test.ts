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
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from './auto-reply';
import { INSTAGRAM_REPLY_RULE } from './agent-profile';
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

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  const href = String(url instanceof Request ? url.url : url);
  if (!/graph\.(instagram|facebook)\.com/.test(href)) throw new Error('network disabled in this test');
  // The "typing..." sender action (Phase 3) is not a message: only sends are counted.
  if (typeof init?.body === 'string' && init.body.includes('"sender_action"')) return json(200, { recipient_id: `96${seed}` });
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

async function inbound(accountId: string, userId: string, conversationId: string, contactId: string): Promise<MessageActionsPayload> {
  const metaMessageId = `mid.in-${randomUUID()}`;
  const messageId = (await owner.query(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [accountId, conversationId, CUSTOMER_TEXT, metaMessageId])).rows[0].id as string;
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
