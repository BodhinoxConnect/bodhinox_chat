// v1.5-i on a real PostgreSQL: a website visitor's message runs the real pipeline (ingest, the queued
// inbound.actions job, processInboundActions, the burst job) and the AI answers in the visitor's chat.
//   - Tenancy: workspace A's prompt only; B's never reaches the model and B's chat gets nothing.
//   - Durability: replayed inbound.actions and burst jobs store one reply and hold one AI credit.
//   - Anonymous: the visitor's prompt carries the website chat rule, never a contact's orders.
//   - Limits: with the widget's daily cap used up, the next message is skipped before any model call.
//   - Two visitors (also of two workspaces) whose browsers send the same message id each get their own job and answer.
//   - Off: with WEBCHAT_AI_ENABLED unset nothing is generated, and AI -> Channels has no website chat key.
//   - Default agent: an admin's first visit created it for WhatsApp and Instagram; the website chat switch adds website chat.
//   - A team reply pauses the AI: the visitor's next message gets no model call.
//   - A visitor whose contact has orders and bookings: neither reaches the prompt.
// No network: the model is the in-process fake.
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { ingestWebchatMessage, listVisitorMessages, openSession } from '@/lib/webchat/ingest';
import { parsePageUrl } from '@/lib/webchat/page-url';
import { visitorTokenHash } from '@/lib/webchat/visitor-token';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from './auto-reply';
import { WEBCHAT_REPLY_RULE } from './agent-profile';
import { getAiChannels, setWebchatAi } from './agent-accounts';
import { sendWebchatFromComposer } from '@/lib/webchat/composer-send';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from './providers/fake';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const ENV = { WEBCHAT_ENABLED: 'true', WEBCHAT_AI_ENABLED: 'true', APP_URL: 'https://app.example.test', GEMINI_API_KEY: 'test-only-gemini-key' };
const accountA = randomUUID(), accountB = randomUUID(), accountC = randomUUID(), accountD = randomUUID();
const ownerA = randomUUID(), ownerB = randomUUID(), ownerC = randomUUID(), ownerD = randomUUID();
const PROMPT_A = 'Workspace A answers about A-only bakery hours.';
const PROMPT_B = 'Workspace B secret instructions B-ONLY-MARKER.';
const page = parsePageUrl('https://shop.example.com/')!;
const LIST_KEY = 'wk_abcdefghijklmnopqrstuvwx';
let owner: pg.Client;
let widgetA = '', widgetB = '', widgetC = '', widgetD = '';

async function addWorkspace(accountId: string, userId: string, prompt: string, settings: Record<string, unknown>, webchatOn = true) {
  await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1::uuid,$2,'Web AI test','test-only-hash')", [userId, `${userId}@example.invalid`]);
  await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Web AI',$2)", [accountId, userId]);
  await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [accountId, userId]);
  await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
    SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'`, [accountId]);
  await owner.query(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
    VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat ai test', 'ops@bodhinox.test')`, [accountId]);
  await owner.query(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,
      webchat_auto_reply_enabled,created_by)
    VALUES($1,'gemini','gemini-test',$2,true,false,false,$4,$3)`, [accountId, prompt, userId, webchatOn]);
  return (await owner.query(
    'INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id',
    [accountId, 'Site', `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com'], JSON.stringify(settings)])).rows[0].id as string;
}

async function visitor(accountId: string, widgetId: string) {
  return visitorTokenHash((await openSession({ accountId, widgetId, tokenHash: null, page, referrerHost: null })).visitorToken!);
}
/** The visitor writes; returns the queued inbound.actions payload (what the worker would run). */
async function write(accountId: string, widgetId: string, tokenHash: string, text: string, clientMessageId = randomUUID()): Promise<MessageActionsPayload> {
  const { messageId } = await ingestWebchatMessage({ accountId, widgetId, tokenHash, clientMessageId, text });
  const [row] = (await owner.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbound.actions' AND dedupe_key=$2",
    [accountId, `inbound:${messageId}`])).rows;
  return row.payload as MessageActionsPayload;
}
const burstJobs = async (accountId: string) => (await owner.query(
  'SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 ORDER BY created_at', [accountId, AI_AUTO_REPLY_BURST_JOB])).rows.map((r) => r.payload as Record<string, unknown>);
const aiMessages = async (conversationId: string) => (await owner.query(
  "SELECT content_text, message_id FROM messages WHERE conversation_id=$1 AND sender_type='bot' AND ai_generated ORDER BY created_at", [conversationId])).rows;
/** The AI credit hold of one website chat message: keyed by its conversation and message id (inboundAiSourceKey). */
const holds = async (accountId: string, p: Pick<MessageActionsPayload, 'conversationId' | 'metaMessageId'>) => (await owner.query(
  "SELECT metric, state FROM usage_events WHERE account_id=$1 AND source_key=$2 AND metric='ai_credit_quarters'",
  [accountId, `inbound:webchat:${p.conversationId}:${p.metaMessageId}`])).rows;
const events = async (conversationId: string) => (await owner.query(
  'SELECT outcome, reason FROM ai_reply_events WHERE conversation_id=$1 ORDER BY created_at', [conversationId])).rows;
/** Runs the visitor message through the pipeline and the burst job it queued. */
async function run(accountId: string, payload: MessageActionsPayload) {
  await processInboundActions(payload);
  const job = (await burstJobs(accountId)).find((p) => p.inboundMessageId === payload.metaMessageId);
  if (job) await handleAutoReplyBurstJob(accountId, job);
  return job;
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('website chat AI auto-reply on PostgreSQL (v1.5-i)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    const app = await getPrisma().$queryRaw<{ name: string; role: string }[]>`SELECT current_database() AS name, current_user AS role`;
    if (!/test/i.test(app[0].name) || app[0].role !== 'bodhinox_app') throw new Error('Requires constrained test app credentials');
    widgetA = await addWorkspace(accountA, ownerA, PROMPT_A, { ai_replies: true, ai_daily_cap: 2 });
    widgetB = await addWorkspace(accountB, ownerB, PROMPT_B, { ai_replies: true });
    widgetC = await addWorkspace(accountC, ownerC, 'Workspace C prompt.', { ai_replies: true }, false);
    widgetD = await addWorkspace(accountD, ownerD, 'Workspace D prompt.', { ai_replies: true });
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
  });
  afterEach(() => { setAiTransportForTests(null); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountA, accountB, accountC, accountD]]);
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB, accountC, accountD]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[ownerA, ownerB, ownerC, ownerD]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('answers once in the visitor\'s chat from A\'s own config; replays store and charge nothing more; then the daily cap stops it', async () => {
    const tokenA = await visitor(accountA, widgetA);
    const tokenB = await visitor(accountB, widgetB);
    const payload = await write(accountA, widgetA, tokenA, 'When do you open tomorrow?');
    await write(accountB, widgetB, tokenB, 'Hello from B');

    const job = await run(accountA, payload);
    expect(job).toBeDefined();
    await processInboundActions(payload);
    await handleAutoReplyBurstJob(accountA, job!);
    expect(await burstJobs(accountA)).toHaveLength(1);
    const replies = await aiMessages(payload.conversationId);
    expect(replies).toHaveLength(1);
    expect(replies[0].message_id).toBe(`ai:${payload.metaMessageId}`);
    expect(await holds(accountA, payload)).toEqual([{ metric: 'ai_credit_quarters', state: 'settled' }]);

    const chats = fakeCalls().filter((c) => c.kind === 'chat');
    expect(chats).toHaveLength(1);
    expect(chats[0].systemPrompt).toContain(PROMPT_A);
    expect(chats[0].systemPrompt).toContain(WEBCHAT_REPLY_RULE);
    expect(chats[0].systemPrompt).not.toContain('B-ONLY');

    // The visitor sees the answer as a team message.
    const listed = await listVisitorMessages({ accountId: accountA, widgetId: widgetA, tokenHash: tokenA, after: null, key: LIST_KEY });
    expect(listed.map((m) => m.from)).toEqual(['visitor', 'team']);

    // Daily cap 2: one more answer, then a skip before any model call.
    await run(accountA, await write(accountA, widgetA, tokenA, 'And on Sunday?'));
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(2);
    await run(accountA, await write(accountA, widgetA, tokenA, 'And on Monday?'));
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(2);
    expect(await aiMessages(payload.conversationId)).toHaveLength(2);
    expect((await events(payload.conversationId)).map((e) => `${e.outcome}:${e.reason}`)).toContain('skipped:webchat_limit');

    // Workspace B was never run and got nothing.
    expect(await burstJobs(accountB)).toHaveLength(0);
    expect((await owner.query('SELECT count(*)::int AS n FROM usage_events WHERE account_id=$1', [accountB])).rows[0].n).toBe(0);
  });

  it('with WEBCHAT_AI_ENABLED off, or the widget\'s AI replies off, nothing is generated', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    const tokenB = await visitor(accountB, widgetB);
    const off = await write(accountB, widgetB, tokenB, 'Anyone there?');
    await run(accountB, off);
    expect(await burstJobs(accountB)).toHaveLength(0);
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    await owner.query(`UPDATE web_widgets SET settings='{}'::jsonb WHERE id=$1`, [widgetB]);
    await run(accountB, await write(accountB, widgetB, tokenB, 'Still there?'));
    expect(fakeCalls()).toHaveLength(0);
    expect(await aiMessages(off.conversationId)).toHaveLength(0);
  });

  it('a burst job naming B\'s chat cannot run under A', async () => {
    const tokenB = await visitor(accountB, widgetB);
    const payload = await write(accountB, widgetB, tokenB, 'Hi');
    await handleAutoReplyBurstJob(accountA, {
      conversationId: payload.conversationId, contactId: payload.contactId, configOwnerUserId: ownerA,
      inboundMessageId: payload.metaMessageId, messageId: payload.messageId, requireHandoffOnUnavailable: false,
    }).catch(() => undefined);
    expect(fakeCalls()).toHaveLength(0);
    expect(await aiMessages(payload.conversationId)).toHaveLength(0);
  });
  it('the default agent an admin\'s first visit created answers website chats once the switch is on; off, no website chat key', async () => {
    const ctx = { accountId: accountC, userId: ownerC, role: 'owner' as const };
    vi.stubEnv('WEBCHAT_AI_ENABLED', '');
    const off = await getAiChannels(ctx);
    expect('webchat' in off).toBe(false);
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    // The first visit made the default agent for WhatsApp and Instagram only (the column default).
    const [agent] = (await owner.query('SELECT id, channels FROM ai_agents WHERE account_id=$1 AND is_default', [accountC])).rows;
    expect(agent.channels).toEqual(['whatsapp', 'instagram']);
    const on = await setWebchatAi(ctx, true);
    expect(on.webchat).toEqual({ available: true, on: true });
    expect((await owner.query('SELECT channels FROM ai_agents WHERE id=$1', [agent.id])).rows[0].channels).toEqual(['whatsapp', 'instagram', 'webchat']);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='ai.agent_updated' AND resource_id=$2",
      [accountC, agent.id])).rows[0].n).toBe(1);
    // A second switch-on adds nothing more.
    await setWebchatAi(ctx, false);
    await setWebchatAi(ctx, true);
    expect((await owner.query('SELECT channels FROM ai_agents WHERE id=$1', [agent.id])).rows[0].channels).toEqual(['whatsapp', 'instagram', 'webchat']);

    const tokenC = await visitor(accountC, widgetC);
    const payload = await write(accountC, widgetC, tokenC, 'Do you deliver?');
    await run(accountC, payload);
    expect(await aiMessages(payload.conversationId)).toHaveLength(1);
    expect((await events(payload.conversationId)).map((e) => `${e.outcome}:${e.reason}`)).not.toContain('skipped:no_agent');
  });

  it('a team reply from the inbox pauses the AI: the visitor\'s next message gets no model call', async () => {
    const tokenD = await visitor(accountD, widgetD);
    const first = await write(accountD, widgetD, tokenD, 'Is the shop open?');
    await run(accountD, first);
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(1);
    await sendWebchatFromComposer({ accountId: accountD, userId: ownerD, conversationId: first.conversationId, messageType: 'text',
      contentText: 'A person here, yes we are.' }, ENV.APP_URL);
    await run(accountD, await write(accountD, widgetD, tokenD, 'Great, and tomorrow?'));
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(1);
    expect(await aiMessages(first.conversationId)).toHaveLength(1);
  });

  it('a visitor whose contact has real orders and bookings: neither reaches the prompt', async () => {
    const tokenD = await visitor(accountD, widgetD);
    const first = await write(accountD, widgetD, tokenD, 'Where is my order?');
    await owner.query(`INSERT INTO orders(account_id,source,contact_id,currency,subtotal_minor,total_minor) VALUES($1,'manual',$2,'INR',123400,123400)`,
      [accountD, first.contactId]);
    const service = (await owner.query("INSERT INTO appointment_services(account_id,name,mode,duration_minutes) VALUES($1,'SECRET-CONSULT','offline',30) RETURNING id",
      [accountD])).rows[0].id;
    const location = (await owner.query("INSERT INTO appointment_locations(account_id,name,timezone) VALUES($1,'Office','Asia/Kolkata') RETURNING id",
      [accountD])).rows[0].id;
    await owner.query(`INSERT INTO appointments(account_id,contact_id,service_id,location_id,start_at,end_at,timezone,status,source,service_name)
      VALUES($1,$2,$3,$4,date_trunc('hour',NOW())+interval '3 days',date_trunc('hour',NOW())+interval '3 days 30 minutes','Asia/Kolkata','confirmed','staff','SECRET-CONSULT')`,
      [accountD, first.contactId, service, location]);
    await run(accountD, first);
    const chats = fakeCalls().filter((c) => c.kind === 'chat');
    expect(chats).toHaveLength(1);
    const prompt = JSON.stringify(chats[0]);
    expect(prompt).not.toContain('latest orders');
    expect(prompt).not.toContain('1,234');
    expect(prompt).not.toContain('SECRET-CONSULT');
    expect(prompt).not.toContain('bookings:');
  });

  it('a message id the browser reuses in another conversation is metered again: never a free replay of the first', async () => {
    const reused = randomUUID();
    const first = await write(accountC, widgetC, await visitor(accountC, widgetC), 'Do you ship abroad?', reused);
    await run(accountC, first);
    // Later (data retention has removed the first message's done jobs), a new visitor sends the same client id.
    await owner.query('DELETE FROM jobs WHERE tenant_id=$1', [accountC]);
    const second = await write(accountC, widgetC, await visitor(accountC, widgetC), 'Do you ship abroad?', reused);
    expect(second.conversationId).not.toBe(first.conversationId);
    expect(second.metaMessageId).toBe(first.metaMessageId);
    await run(accountC, second);
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(2);
    expect(await holds(accountC, first)).toEqual([{ metric: 'ai_credit_quarters', state: 'settled' }]);
    expect(await holds(accountC, second)).toEqual([{ metric: 'ai_credit_quarters', state: 'settled' }]);
  });

  it('two visitors, and one of another workspace, sending the same message id at once each get one answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await owner.query('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[accountC, accountD]]);
    const reused = randomUUID();
    const sent = [
      { accountId: accountC, payload: await write(accountC, widgetC, await visitor(accountC, widgetC), 'Do you deliver?', reused) },
      { accountId: accountC, payload: await write(accountC, widgetC, await visitor(accountC, widgetC), 'Do you repair?', reused) },
      { accountId: accountD, payload: await write(accountD, widgetD, await visitor(accountD, widgetD), 'Do you rent?', reused) },
    ];
    expect(new Set(sent.map((s) => s.payload.metaMessageId)).size).toBe(1);
    for (const { payload } of sent) await processInboundActions(payload);
    const jobs = (await owner.query('SELECT tenant_id, dedupe_key, payload FROM jobs WHERE type=$1 AND tenant_id=ANY($2::uuid[])',
      [AI_AUTO_REPLY_BURST_JOB, [accountC, accountD]])).rows as { tenant_id: string; dedupe_key: string; payload: Record<string, unknown> }[];
    expect(jobs.map((j) => `${j.tenant_id}|${j.dedupe_key}`).sort())
      .toEqual(sent.map((s) => `${s.accountId}|ai-autoreply-burst:${s.payload.messageId}`).sort());
    for (const job of jobs) await handleAutoReplyBurstJob(job.tenant_id, job.payload);
    await handleAutoReplyBurstJob(jobs[0].tenant_id, jobs[0].payload); // a replay stores nothing more
    for (const { payload } of sent) expect(await aiMessages(payload.conversationId)).toHaveLength(1);
    expect(fakeCalls().filter((c) => c.kind === 'chat')).toHaveLength(3);
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/burst_enqueue_failed|dedupe identity/);
    errors.mockRestore();
  });

  it('v3.4-d: an anonymous visitor gets neither CRM records nor a deal step, whatever is linked to the chat\'s contact', async () => {
    vi.stubEnv('AI_CRM_READ_ENABLED', 'true');
    vi.stubEnv('AI_DEAL_STAGES_ENABLED', 'true');
    const prompts: string[] = [];
    setAiTransportForTests({ embed: async (inputs) => inputs.map(() => [0]), chat: async ({ systemPrompt }) => {
      prompts.push(systemPrompt);
      return { text: 'We open at ten. [[ACTION {"type":"deal_stage","id":"D1"}]]', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    } });
    await owner.query(`UPDATE web_widgets SET settings='{"ai_replies":true}'::jsonb WHERE id=$1`, [widgetB]);
    const payload = await write(accountB, widgetB, await visitor(accountB, widgetB), 'When do you open?');
    const id = async (sql: string, values: unknown[]) => (await owner.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    const pipeline = await id("INSERT INTO pipelines(account_id,user_id,name) VALUES($1,$2,'Sales')", [accountB, ownerB]);
    const from = await id("INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,'New')", [accountB, pipeline]);
    const to = await id("INSERT INTO pipeline_stages(account_id,pipeline_id,name) VALUES($1,$2,'Qualified')", [accountB, pipeline]);
    await owner.query("INSERT INTO ai_deal_moves(account_id,pipeline_id,from_stage_id,to_stage_id,when_text) VALUES($1,$2,$3,$4,'asks')", [accountB, pipeline, from, to]);
    const deal = await id("INSERT INTO deals(account_id,user_id,pipeline_id,stage_id,contact_id,title,status) VALUES($1,$2,$3,$4,$5,'Deal','open')", [accountB, ownerB, pipeline, from, payload.contactId]);
    await run(accountB, payload);
    expect((await aiMessages(payload.conversationId)).map((m) => m.content_text)).toEqual(['We open at ten.']);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/deal_stage|deal stage|Qualified|untrusted-/);
    expect((await owner.query('SELECT stage_id FROM deals WHERE id=$1', [deal])).rows[0].stage_id).toBe(from);
  });
});
