// Instagram AI Phase 3 on a real PostgreSQL: the agent's operator-written
// quick replies (ai_agents.instagram_quick_replies).
// - The column: '[]' by default, at most 3 items (database CHECK), read and
//   written only through the existing ai_agents policies: members and the
//   worker read their own workspace, only admins write, and workspace B can
//   neither read nor set workspace A's agent.
// - The send: an AI answer on Instagram carries the agent's buttons in the
//   same message, with server-made payloads; a replayed inbound.actions job or
//   burst job sends neither the answer nor the buttons (nor the typing
//   indicator) again.
// Meta and the AI provider are never called: fetch is stubbed and the AI runs
// on the deterministic test transport.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import { createFakeTransport, setAiTransportForTests } from './providers/fake';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from './auto-reply';
import { AgentError, getAgent, listAgents, pickAgentTx, updateAgent } from './agents';
import { prepareInstagramAiReply, sendInstagramAiReply, sendInstagramAiTyping } from './instagram-send';
import { loadInstagramTarget } from '@/lib/channels/sender';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { INSTAGRAM_ECHO_PAUSE_JOB, runEchoPauseCheck } from '@/lib/instagram/echo-pause';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = {
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret',
  INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify', APP_URL: 'https://app.example.test', AI_ENABLED: 'true',
};
const accountA = randomUUID(), accountB = randomUUID();
const ownerAUser = randomUUID(), memberA = randomUUID(), ownerBUser = randomUUID();
const ownerA: TenantContext = { accountId: accountA, userId: ownerAUser, role: 'owner' };
const agentA: TenantContext = { accountId: accountA, userId: memberA, role: 'agent' };
const ownerB: TenantContext = { accountId: accountB, userId: ownerBUser, role: 'owner' };
const seed = String(Date.now()).slice(-9);
const igsid = `95${seed}`;
const TITLES = ['See prices', 'Book a visit', 'Talk to us'];
let owner: pg.Client;
let agentId = '';
const receipts: string[] = [];
let thread = { conversation: '', contact: '', message: '', mid: '' };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('Instagram AI quick replies on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'IG quick replies', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[ownerAUser, memberA, ownerBUser]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'QR A',$2),($3,'QR B',$4)", [accountA, ownerAUser, accountB, ownerBUser]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'agent'),($4,$5,'owner')",
      [accountA, ownerAUser, memberA, accountB, ownerBUser]);
    const ig = (await owner.query(
      `INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
       VALUES($1,$2,'shop',$3,ARRAY['instagram_business_basic','instagram_business_manage_messages'],$4) RETURNING id`,
      [accountA, `86${seed}`, encrypt('test-only-ig-token'), ownerAUser])).rows[0].id as string;
    const contact = (await owner.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'',NULL) RETURNING id", [accountA, ownerAUser])).rows[0].id;
    await owner.query("INSERT INTO contact_channel_identities(account_id,contact_id,channel,instagram_account_id,external_id) VALUES($1,$2,'instagram',$3,$4)",
      [accountA, contact, ig, igsid]);
    const conversation = (await owner.query(
      "INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id",
      [accountA, ownerAUser, contact, ig])).rows[0].id;
    const mid = `mid.in.${randomUUID()}`;
    const message = (await owner.query(
      `INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at)
       VALUES($1,$2,'customer','text','What time do you open on Saturday?',$3,now()) RETURNING id`, [accountA, conversation, mid])).rows[0].id;
    thread = { conversation, contact, message, mid };
    await owner.query(`INSERT INTO ai_configs(account_id,provider,model,api_key,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
      VALUES($1,'openai','test-model',$2,true,false,true,$3)`, [accountA, encrypt('test-only-ai-key'), ownerAUser]);
  });
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    setAiTransportForTests(null);
    if (owner) {
      await owner.query('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB]]);
      if (receipts.length) {
        await owner.query("DELETE FROM jobs WHERE type='instagram.webhook' AND payload->>'receiptId' = ANY($1::text[])", [receipts]);
        await owner.query('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      }
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerAUser, memberA, ownerBUser]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('defaults to no buttons and holds at most 3 in the database', async () => {
    const [first] = (await listAgents(ownerA)).agents;
    agentId = first.id;
    expect(first.instagram_quick_replies).toEqual([]);
    expect((await owner.query('SELECT instagram_quick_replies FROM ai_agents WHERE id=$1', [agentId])).rows[0].instagram_quick_replies).toEqual([]);
    for (const bad of ['["a","b","c","d"]', '{"a":1}', '"a"'])
      await expect(owner.query('UPDATE ai_agents SET instagram_quick_replies=$2::jsonb WHERE id=$1', [agentId, bad])).rejects.toMatchObject({ code: '23514' });
  });

  it('lets an admin set them, members and the worker read them, and nobody else write them', async () => {
    // The default agent answers here: it gets the buttons, and never hands over for a low score.
    const saved = await updateAgent(ownerA, agentId, {
      instagram_quick_replies: TITLES,
      handoff_rules: { keywords: [], on_low_confidence: false, confidence_threshold: 0, on_no_knowledge: false, max_turns_before_handoff: 0 },
    });
    expect(saved.instagram_quick_replies).toEqual(TITLES);
    expect((await getAgent(agentA, agentId))?.instagram_quick_replies).toEqual(TITLES);
    const pick = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => pickAgentTx(tx, accountA, 'instagram', thread.conversation), getWorkerPrisma());
    expect(pick).toMatchObject({ kind: 'agent', agent: { id: agentId, instagram_quick_replies: TITLES } });

    // A member who is not an admin: refused by the app, and by row-level security underneath.
    await expect(updateAgent(agentA, agentId, { instagram_quick_replies: ['Hacked'] })).rejects.toBeInstanceOf(AgentError);
    expect(await withTenant(agentA, (tx) => tx.$executeRaw`UPDATE ai_agents SET instagram_quick_replies='["Hacked"]'::jsonb
      WHERE account_id=${accountA}::uuid AND id=${agentId}::uuid`)).toBe(0);
    // The worker role reads only.
    await expect(withTenant({ accountId: accountA, role: 'owner' }, (tx) => tx.$executeRaw`UPDATE ai_agents SET instagram_quick_replies='["Hacked"]'::jsonb
      WHERE account_id=${accountA}::uuid AND id=${agentId}::uuid`, getWorkerPrisma())).rejects.toThrow();

    // Workspace B can neither read nor set A's agent.
    expect(await getAgent(ownerB, agentId)).toBeNull();
    await expect(updateAgent(ownerB, agentId, { instagram_quick_replies: ['Hacked'] })).rejects.toMatchObject({ code: 'not_found' });
    expect(await withTenant(ownerB, (tx) => tx.$queryRaw<unknown[]>`SELECT instagram_quick_replies FROM ai_agents WHERE id=${agentId}::uuid`)).toEqual([]);
    expect(await withTenant(ownerB, (tx) => tx.$executeRaw`UPDATE ai_agents SET instagram_quick_replies='["Hacked"]'::jsonb
      WHERE id=${agentId}::uuid`)).toBe(0);
    expect((await owner.query('SELECT instagram_quick_replies FROM ai_agents WHERE id=$1', [agentId])).rows[0].instagram_quick_replies).toEqual(TITLES);
  });

  it('sends the answer with the buttons once, and a replayed job sends nothing more', async () => {
    setAiTransportForTests(createFakeTransport());
    const posts: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (/graph\.instagram\.com\/v[\d.]+\/\d+\/messages$/.test(String(url))) {
        const body = JSON.parse(String(init?.body));
        posts.push(body);
        return body.sender_action ? json(200, { recipient_id: igsid }) : json(200, { recipient_id: igsid, message_id: `mid.ai.${posts.length}` });
      }
      throw new Error('network disabled in this test');
    });
    vi.stubGlobal('fetch', fetchMock);
    const job = {
      kind: 'message' as const, messageId: thread.message, accountId: accountA, userId: ownerAUser, contactId: thread.contact,
      conversationId: thread.conversation, metaMessageId: thread.mid, contentType: 'text', contentText: 'What time do you open on Saturday?',
      interactiveReplyId: null, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: true,
    };
    // The webhook job defers the AI to its burst job (Phase 1); both are replayed.
    await processInboundActions(job);
    await processInboundActions(job);
    const queued = (await owner.query('SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2', [accountA, AI_AUTO_REPLY_BURST_JOB])).rows
      .map((r) => r.payload as Parameters<typeof handleAutoReplyBurstJob>[1]);
    expect(queued).toHaveLength(1);
    await handleAutoReplyBurstJob(accountA, queued[0]);
    await handleAutoReplyBurstJob(accountA, queued[0]);

    const replies = posts.filter((p) => p.message);
    expect(replies).toHaveLength(1);
    expect((replies[0].message as { quick_replies: unknown }).quick_replies).toEqual(
      TITLES.map((title, i) => ({ content_type: 'text', title, payload: `ai-qr:${i + 1}` })));
    // "typing..." once, before the answer, and never again on the replay.
    expect(posts.filter((p) => p.sender_action === 'typing_on')).toHaveLength(1);
    expect(posts.findIndex((p) => p.sender_action === 'typing_on')).toBeLessThan(posts.indexOf(replies[0]));
    const bots = (await owner.query("SELECT content_type, ai_generated, interactive_payload FROM messages WHERE conversation_id=$1 AND sender_type='bot'",
      [thread.conversation])).rows;
    expect(bots).toEqual([{ content_type: 'text', ai_generated: true, interactive_payload: { ig: { quick_replies: true }, quick_replies: TITLES } }]);
    expect((await owner.query("SELECT stage, status FROM inbound_action_steps WHERE account_id=$1 AND message_id=$2 AND stage LIKE 'ai_reply%' ORDER BY stage",
      [accountA, thread.message])).rows).toEqual([{ stage: 'ai_reply', status: 'completed' }, { stage: 'ai_reply_burst', status: 'completed' }]);
  });

  it('never leaves an external-echo row behind, so the app-reply pause never fires for the buttons or the typing indicator', async () => {
    const igUser = `86${seed}`;
    const deliverEcho = async (mid: string) => {
      const body = { object: 'instagram', entry: [{ id: igUser, time: Date.now(), messaging: [{ sender: { id: igUser }, recipient: { id: igsid },
        timestamp: Date.now() - 1000, message: { mid, text: 'Answer', is_echo: true, quick_replies: [{ content_type: 'text', title: 'See prices', payload: 'ai-qr:1' }] } }] }] };
      const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
      receipts.push(receiptId);
      await processInstagramWebhookJob({ receiptId });
    };
    const echoJobs = async (mid: string) => (await owner.query('SELECT payload FROM jobs WHERE type=$1 AND payload->>$2=$3',
      [INSTAGRAM_ECHO_PAUSE_JOB, 'messageId', mid])).rows.map((r) => r.payload as Record<string, unknown>);
    const externalEchoes = async () => (await owner.query(
      "SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1 AND interactive_payload->'ig'->>'external_echo'='true'", [thread.conversation])).rows[0].n;
    const messageCount = async () => (await owner.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1', [thread.conversation])).rows[0].n;
    const mid = `mid.ai.race.${randomUUID()}`;
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => String(init?.body).includes('"sender_action"')
      ? json(200, { recipient_id: igsid }) : json(200, { recipient_id: igsid, message_id: mid })));

    // "typing..." is a sender action: Meta sends no message echo for it, and nothing is stored.
    const before = await messageCount();
    const target = await withTenant({ accountId: accountA, role: 'owner' }, (tx) => loadInstagramTarget(tx, accountA, thread.conversation), getWorkerPrisma());
    expect(await sendInstagramAiTyping(target)).toBe(true);
    expect(await messageCount()).toBe(before);

    // The race: the echo of the answer-with-buttons is processed first (stored as an external echo, check queued) ...
    await deliverEcho(mid);
    const [job] = await echoJobs(mid);
    expect(job).toBeTruthy();
    expect(await externalEchoes()).toBe(1);
    // ... then our sender stores its own row with the same message id, replacing the echo.
    const prepared = await prepareInstagramAiReply(accountA, thread.conversation, 'Answer', { quickReplies: TITLES });
    await sendInstagramAiReply(prepared);
    expect(await externalEchoes()).toBe(0);
    expect(await runEchoPauseCheck(accountA, job)).toBe('own_send');
    expect((await owner.query('SELECT bot_paused FROM conversations WHERE id=$1', [thread.conversation])).rows[0].bot_paused).toBe(false);
    const [row] = (await owner.query('SELECT sender_type, ai_generated, interactive_payload FROM messages WHERE conversation_id=$1 AND message_id=$2',
      [thread.conversation, mid])).rows;
    expect(row).toEqual({ sender_type: 'bot', ai_generated: true, interactive_payload: { ig: { quick_replies: true }, quick_replies: TITLES } });

    // A redelivered echo after our row exists stores and queues nothing more.
    await deliverEcho(mid);
    expect(await echoJobs(mid)).toHaveLength(1);
    expect(await externalEchoes()).toBe(0);
  });
});
