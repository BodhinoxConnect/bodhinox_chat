// left-e on PostgreSQL: flows on website chat, through the real pipeline (ingest, the queued inbound.actions job,
// processInboundActions, the engine, outbound intents, the visitor's listing).
//   - One answer: a flow or the AI, never both; replays and timers store nothing more.
//   - Anonymous: no phone, no consent and no WhatsApp send ever comes from a visitor's flow.
//   - Visits: a run ends when the visitor has been away for 30 minutes.
//   - Off: with WEBCHAT_FLOWS_ENABLED unset nothing starts, and a waiting run does nothing more.
//   - Tenancy: workspace B's flows never answer A's visitors.
// No network: the model is the in-process fake.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAutoReplyBurstJob, AI_AUTO_REPLY_BURST_JOB } from '@/lib/ai/auto-reply';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { flowSend } from '@/lib/flows/channel-send';
import { handleFlowTimer } from '@/lib/flows/engine';
import { withJobScope } from '@/lib/jobs/scope';
import { mediaObjectUrl } from '@/lib/storage/client';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { sendWebchatFromComposer } from './composer-send';
import { prepareWebchatFlowMessage, storeWebchatFlowMessage, WebchatFlowRefusal } from './flow-send';
import { ingestWebchatMessage, listVisitorMessages, openSession } from './ingest';
import { parsePageUrl } from './page-url';
import { visitorTokenHash } from './visitor-token';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const page = parsePageUrl('https://shop.example.com/')!;
const LIST_KEY = 'wk_abcdefghijklmnopqrstuvwx';
const ENV = { WEBCHAT_ENABLED: 'true', WEBCHAT_FLOWS_ENABLED: 'true', APP_URL: 'https://app.webchat.test' };

let a: TenantFixture, b: TenantFixture;
let widgetA = '';

type Node = [key: string, type: string, config: Record<string, unknown>];
const START = (next: string): Node => ['start', 'start', { next_node_key: next }];
const DONE: Node = ['done', 'end', {}];

async function widget(t: TenantFixture, settings: Record<string, unknown> = {}): Promise<string> {
  return (await q<{ id: string }>('INSERT INTO web_widgets(account_id,name,public_key,allowed_domains,settings) VALUES($1,$2,$3,$4,$5::jsonb) RETURNING id',
    [t.accountId, `F ${randomUUID().slice(0, 8)}`, `wk_${randomBytes(18).toString('base64url')}`, ['shop.example.com'], JSON.stringify(settings)]))[0].id;
}
async function addFlow(t: TenantFixture, nodes: Node[], o: { trigger?: string; config?: Record<string, unknown>; scope?: string } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id,channel_scope)
    VALUES($1,$2,$3,'Web flow','active',$4,$5::jsonb,'start',$6)`,
  [id, t.accountId, t.users.owner.userId, o.trigger ?? 'first_inbound_message', JSON.stringify(o.config ?? {}), o.scope ?? 'webchat']);
  for (const [key, type, config] of nodes)
    await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5::jsonb)', [t.accountId, id, key, type, JSON.stringify(config)]);
  return id;
}
const visitor = async (widgetId = widgetA, t = a) =>
  visitorTokenHash((await openSession({ accountId: t.accountId, widgetId, tokenHash: null, page, referrerHost: null })).visitorToken!);
/** The visitor writes; returns the queued inbound.actions payload (what the worker would run). */
async function write(tokenHash: string, text: string, widgetId = widgetA, t = a): Promise<MessageActionsPayload> {
  const { messageId } = await ingestWebchatMessage({ accountId: t.accountId, widgetId, tokenHash, clientMessageId: randomUUID(), text });
  return (await q<{ payload: MessageActionsPayload }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='inbound.actions' AND dedupe_key=$2",
    [t.accountId, `inbound:${messageId}`]))[0].payload;
}
async function say(tokenHash: string, text: string, widgetId = widgetA): Promise<MessageActionsPayload> {
  const payload = await write(tokenHash, text, widgetId);
  await processInboundActions(payload);
  return payload;
}
const bots = (conversationId: string) => q<{ message_id: string; content_text: string | null; ai_generated: boolean }>(
  "SELECT message_id, content_text, ai_generated FROM messages WHERE conversation_id=$1 AND sender_type='bot' ORDER BY created_at, id", [conversationId]);
const texts = async (conversationId: string) => (await bots(conversationId)).map((m) => m.content_text);
const runs = (conversationId: string) => q<{ id: string; flow_id: string; status: string; end_reason: string | null; current_node_key: string | null; transition_seq: number }>(
  'SELECT id, flow_id, status, end_reason, current_node_key, transition_seq::int FROM flow_runs WHERE conversation_id=$1 ORDER BY started_at, id', [conversationId]);
const intents = (runId: string) => q<{ idempotency_key: string; status: string }>(
  'SELECT idempotency_key, status FROM outbound_intents WHERE idempotency_key LIKE $1 ORDER BY created_at', [`%flow:${runId}:%`]);
const listed = (tokenHash: string) => listVisitorMessages({ accountId: a.accountId, widgetId: widgetA, tokenHash, after: null, key: LIST_KEY });
/** The visitor left this many minutes ago. */
async function leave(conversationId: string, minutes: number) {
  await q("UPDATE flow_runs SET last_advanced_at=now()-make_interval(mins=>$2) WHERE conversation_id=$1 AND status='active'", [conversationId, minutes]);
  await q('UPDATE web_chat_sessions SET last_seen_at=now()-make_interval(mins=>$2) WHERE conversation_id=$1', [conversationId, minutes]);
  await q('UPDATE messages SET created_at=created_at-make_interval(mins=>$2) WHERE conversation_id=$1', [conversationId, minutes]);
}
const refusal = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => e instanceof WebchatFlowRefusal ? e.code : `error:${(e as Error).name}`);

const MENU: Node[] = [START('menu'),
  ['menu', 'send_buttons', { text: 'What do you need?', buttons: [
    { reply_id: 'b_sales', title: 'Sales', next_node_key: 'sales' }, { reply_id: 'b_help', title: 'Help', next_node_key: 'help' }] }],
  ['sales', 'send_message', { text: 'Sales here', next_node_key: 'done' }], ['help', 'send_message', { text: 'Help here', next_node_key: 'done' }], DONE];
const NAME: Node[] = [START('ask'), ['ask', 'collect_input', { prompt_text: 'Your name?', var_key: 'name', next_node_key: 'thanks' }],
  ['thanks', 'send_message', { text: 'Thanks', next_node_key: 'done' }], DONE];
const HELLO = (text = 'Welcome'): Node[] => [START('hi'), ['hi', 'send_message', { text, next_node_key: 'done' }], DONE];

describe.skipIf(!databases)('website chat flows on PostgreSQL (left-e)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    ({ a, b } = await createTenantPair({ label: 'webchat-flows' }));
    for (const t of [a, b]) await q(`INSERT INTO account_entitlement_overrides(account_id, features, limits, reason, set_by_email)
      VALUES ($1, '{"web_chat":true}'::jsonb, '{}'::jsonb, 'web chat flows test', 'ops@bodhinox.test')
      ON CONFLICT (account_id) DO UPDATE SET features = EXCLUDED.features`, [t.accountId]);
    widgetA = await widget(a);
  });
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    await q("UPDATE flows SET status='archived' WHERE account_id=ANY($1::uuid[])", [[a.accountId, b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (databases) {
      const ids = [a?.accountId, b?.accountId].filter(Boolean) as string[];
      await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [ids]).catch(() => undefined);
      await cleanupTenants(ids);
      await closeFixture();
    }
    await disconnectDatabases();
  });

  it('the scope checks accept webchat and nothing else new, on flows and their versions', async () => {
    const id = await addFlow(a, HELLO());
    await expect(q("UPDATE flows SET channel_scope='bogus' WHERE id=$1", [id])).rejects.toThrow(/channel_scope/);
    const checks = await q<{ relname: string; def: string; convalidated: boolean }>(`SELECT c.relname, pg_get_constraintdef(k.oid) AS def, k.convalidated
      FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid WHERE k.conname IN ('flows_channel_scope_check','flow_versions_channel_scope_check') ORDER BY 1`);
    expect(checks.map((c) => [c.relname, c.convalidated, c.def.includes("'webchat'")])).toEqual([['flow_versions', true, true], ['flows', true, true]]);
  });

  it('a new chat starts the flow: one bot row keyed by its intent; a replay stores nothing more', async () => {
    await addFlow(a, HELLO());
    const token = await visitor();
    const payload = await say(token, 'Hi');
    const [run] = await runs(payload.conversationId);
    expect(run).toMatchObject({ status: 'completed' });
    const stored = await bots(payload.conversationId);
    expect(stored.map((m) => m.content_text)).toEqual(['Welcome']);
    const [intent] = await intents(run.id);
    expect(intent.status).toBe('accepted');
    expect(intent.idempotency_key).toBe(`${a.accountId}:${stored[0].message_id}`);
    expect((await listed(token)).map((m) => [m.from, m.text])).toEqual([['visitor', 'Hi'], ['team', 'Welcome']]);
    await processInboundActions(payload);
    expect(await bots(payload.conversationId)).toHaveLength(1);
    // The next message is not a new chat.
    await say(token, 'More');
    expect(await runs(payload.conversationId)).toHaveLength(1);
  });

  it('a keyword flow offers its buttons as chips, and the tapped title takes that branch', async () => {
    await addFlow(a, MENU, { trigger: 'keyword', config: { keywords: ['menu'], match_type: 'exact' } });
    const token = await visitor();
    const { conversationId } = await say(token, 'menu');
    expect((await listed(token)).at(-1)).toMatchObject({ text: 'What do you need?', chips: ['Sales', 'Help'] });
    await say(token, 'Help');
    expect(await texts(conversationId)).toEqual(['What do you need?', 'Help here']);
    expect((await runs(conversationId))[0]).toMatchObject({ status: 'completed' });
  });

  it('a question keeps the answer in the run, and the flow goes on', async () => {
    await addFlow(a, NAME);
    const token = await visitor();
    const { conversationId } = await say(token, 'Hi');
    await say(token, 'Asha');
    expect(await texts(conversationId)).toEqual(['Your name?', 'Thanks']);
    expect((await q("SELECT vars->>'name' AS name FROM flow_runs WHERE conversation_id=$1", [conversationId]))[0].name).toBe('Asha');
  });

  it('the AI and a flow never both answer one message, not even from an AI job queued before', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
    try {
      // The fixture's own configuration row is replaced: a workspace has one default.
      await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,webchat_auto_reply_enabled,created_by)
        VALUES($1,'gemini','gemini-test','Web prompt',true,false,false,true,$2)`, [a.accountId, a.users.owner.userId]);
      const ai = await widget(a, { ai_replies: true });
      await addFlow(a, NAME);
      const token = await visitor(ai);
      const payload = await say(token, 'Hi', ai);
      expect(await texts(payload.conversationId)).toEqual(['Your name?']);
      const burst = () => q('SELECT 1 FROM jobs WHERE tenant_id=$1 AND type=$2', [a.accountId, AI_AUTO_REPLY_BURST_JOB]);
      expect(await burst()).toHaveLength(0);
      await handleAutoReplyBurstJob(a.accountId, {
        conversationId: payload.conversationId, contactId: payload.contactId, configOwnerUserId: a.users.owner.userId,
        inboundMessageId: payload.metaMessageId, messageId: payload.messageId, requireHandoffOnUnavailable: false,
      });
      expect(await texts(payload.conversationId)).toEqual(['Your name?']);
      expect((await q('SELECT outcome, reason FROM ai_reply_events WHERE conversation_id=$1', [payload.conversationId])).map((e) => `${e.outcome}:${e.reason}`))
        .toEqual(['skipped:automation_active']);
      // The flow is over: the next message is the AI's.
      await say(token, 'Asha', ai);
      await say(token, 'Do you ship?', ai);
      expect(await burst()).toHaveLength(1);
    } finally {
      setAiTransportForTests(null);
    }
  });

  it('a menu set to answer with AI: the AI answers the question once and the menu still works', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
    setAiTransportForTests(createFakeTransport());
    try {
      await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,webchat_auto_reply_enabled,created_by)
        VALUES($1,'gemini','gemini-test','Web prompt',true,false,false,true,$2)`, [a.accountId, a.users.owner.userId]);
      const ai = await widget(a, { ai_replies: true });
      const flowId = await addFlow(a, MENU);
      await q(`UPDATE flows SET fallback_policy=fallback_policy||'{"on_unknown_reply":"ai"}'::jsonb WHERE id=$1`, [flowId]);
      const token = await visitor(ai);
      const { conversationId } = await say(token, 'Hi', ai);
      const asked = await say(token, 'Do you ship?', ai);
      const jobs = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'messageId'=$3",
        [a.accountId, AI_AUTO_REPLY_BURST_JOB, asked.messageId]);
      expect(jobs.map((j) => j.payload.requireHandoffOnUnavailable)).toEqual([true]);
      await handleAutoReplyBurstJob(a.accountId, jobs[0].payload);
      expect((await bots(conversationId)).map((m) => m.ai_generated)).toEqual([false, true]);
      expect((await runs(conversationId))[0]).toMatchObject({ status: 'active', current_node_key: 'menu' });
      await say(token, 'Help', ai);
      expect((await texts(conversationId)).at(-1)).toBe('Help here');
    } finally {
      setAiTransportForTests(null);
    }
  });

  it('an AI step on an assigned chat leaves by its hand-over output: no model call, AI message or daily limit used', async () => {
    vi.stubEnv('WEBCHAT_AI_ENABLED', 'true');
    vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
    setAiTransportForTests(createFakeTransport());
    try {
      await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
      await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,webchat_auto_reply_enabled,created_by)
        VALUES($1,'gemini','gemini-test','Web prompt',true,false,false,true,$2)`, [a.accountId, a.users.owner.userId]);
      const ai = await widget(a, { ai_replies: true });
      await addFlow(a, [START('ask'), ['ask', 'collect_input', { prompt_text: 'Your question?', var_key: 'question', next_node_key: 'ai' }],
        ['ai', 'ai_reply', { use_knowledge: false, next_node_key: 'done', handoff_next: 'human' }],
        ['human', 'send_message', { text: 'A person will answer', next_node_key: 'done' }], DONE]);
      const used = async () => [await q('SELECT * FROM usage_events WHERE account_id=$1 ORDER BY 1', [a.accountId]), (await q('SELECT key FROM auth_rate_limits')).length];
      const token = await visitor(ai);
      const { conversationId } = await say(token, 'Hi', ai);
      await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [conversationId, a.users.owner.userId]);
      const question = await write(token, 'Do you ship?', ai);
      const before = await used();
      resetFakeCalls();
      await processInboundActions(question);
      expect(await texts(conversationId)).toEqual(['Your question?', 'A person will answer']);
      expect(fakeCalls()).toHaveLength(0);
      expect(await used()).toEqual(before);
      const [run] = await runs(conversationId);
      expect(await q("SELECT payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type='ai_handoff'", [run.id])).toEqual([{ reason: 'person_assigned' }]);
    } finally {
      setAiTransportForTests(null);
    }
  });

  it('a visitor who keeps writing off-script keeps the run, however long ago it last moved', async () => {
    const flowId = await addFlow(a, MENU);
    await q(`UPDATE flows SET fallback_policy=fallback_policy||'{"on_unknown_reply":"ignore"}'::jsonb WHERE id=$1`, [flowId]);
    const token = await visitor();
    const { conversationId } = await say(token, 'Hi');
    for (let i = 0; i < 4; i++) {
      await q('UPDATE messages SET created_at=created_at-make_interval(mins=>10) WHERE conversation_id=$1', [conversationId]);
      await q('UPDATE flow_runs SET last_advanced_at=last_advanced_at-make_interval(mins=>10) WHERE conversation_id=$1', [conversationId]);
      await say(token, `Hmm ${i}`);
    }
    expect((await runs(conversationId)).map((r) => [r.status, r.current_node_key])).toEqual([['active', 'menu']]);
    await say(token, 'Help');
    expect((await texts(conversationId)).at(-1)).toBe('Help here');
  });

  it('a visit that ended ends the run: the next message is handled fresh, and a late timer sends nothing', async () => {
    await addFlow(a, NAME);
    await addFlow(a, HELLO('Menu text'), { trigger: 'keyword', config: { keywords: ['menu'], match_type: 'exact' } });
    const token = await visitor();
    const { conversationId } = await say(token, 'Hi');
    await leave(conversationId, 31);
    await say(token, 'menu');
    expect(await texts(conversationId)).toEqual(['Your name?', 'Menu text']);
    expect((await runs(conversationId)).map((r) => [r.status, r.end_reason]).sort()[0]).toEqual(['cancelled', 'session_ended']);

    const late = await visitor();
    await addFlow(a, [START('wait'), ['wait', 'send_message', { text: 'Later', delay_seconds: 600, next_node_key: 'done' }], DONE],
      { trigger: 'keyword', config: { keywords: ['later'], match_type: 'exact' } });
    // The keyword flow is not the first of a new chat: greet first.
    const chat = await say(late, 'later');
    const [run] = (await runs(chat.conversationId)).filter((r) => r.status === 'active');
    const before = await texts(chat.conversationId);
    await leave(chat.conversationId, 31);
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () =>
      handleFlowTimer({ accountId: a.accountId, runId: run.id, nodeKey: run.current_node_key!, seq: run.transition_seq, kind: 'delay' }));
    expect(await texts(chat.conversationId)).toEqual(before);
    expect((await runs(chat.conversationId)).find((r) => r.id === run.id)).toMatchObject({ status: 'cancelled', end_reason: 'session_ended' });
  });

  it('"Pre-chat form sent" starts only for a visitor who sent it, and before a plain new-chat flow', async () => {
    const plain = await addFlow(a, HELLO('Plain'));
    const lead = await addFlow(a, HELLO('Lead'), { config: { webchat_when: 'prechat_submitted' } });
    const without = await say(await visitor(), 'Hi');
    expect((await runs(without.conversationId)).map((r) => r.flow_id)).toEqual([plain]);
    const token = await visitor();
    const payload = await write(token, 'Hi');
    await q('UPDATE web_chat_sessions SET lead_at=now(), consent_at=now() WHERE conversation_id=$1', [payload.conversationId]);
    await processInboundActions(payload);
    expect((await runs(payload.conversationId)).map((r) => r.flow_id)).toEqual([lead]);
    expect(await texts(payload.conversationId)).toEqual(['Lead']);
  });

  it('a visitor never changes a phone number or consent, and nothing goes out on WhatsApp', async () => {
    // Written by hand: publishing refuses this step, so the run is parked on it.
    const flowId = await addFlow(a, [START('hi'), ['hi', 'collect_input', { prompt_text: 'Your name?', var_key: 'phone', next_node_key: 'done' }], DONE]);
    const token = await visitor();
    const { conversationId, contactId } = await say(token, 'Hi');
    const contact = () => q('SELECT phone, opted_in_at, opted_out_at FROM contacts WHERE id=$1', [contactId]);
    const before = await contact();
    await q(`UPDATE flow_nodes SET config=config||'{"save_to":{"target":"contact_field","key":"phone"}}'::jsonb WHERE flow_id=$1 AND node_key='hi'`, [flowId]);
    await say(token, '+919876543210');
    expect(await contact()).toEqual(before);
    const [run] = await runs(conversationId);
    expect((await q("SELECT 1 FROM flow_run_events WHERE flow_run_id=$1 AND payload->>'reason'='save_refused'", [run.id]))).toHaveLength(1);
    expect((await q('SELECT count(*)::int AS n FROM conversations WHERE contact_id=$1', [contactId]))[0].n).toBe(1);
    for (const m of await bots(conversationId)) expect(m.message_id).toMatch(/^flow:/);
  });

  it('switched off: nothing starts, and a waiting run ends without a message', async () => {
    await addFlow(a, [START('wait'), ['wait', 'send_message', { text: 'Later', delay_seconds: 600, next_node_key: 'done' }], DONE]);
    const token = await visitor();
    const { conversationId } = await say(token, 'Hi');
    const [run] = await runs(conversationId);
    expect(run.status).toBe('active');
    vi.stubEnv('WEBCHAT_FLOWS_ENABLED', '');
    const other = await say(await visitor(), 'Hi');
    expect(await runs(other.conversationId)).toEqual([]);
    expect(await refusal(flowSend({ id: run.id, account_id: a.accountId, conversation_id: conversationId } as Parameters<typeof flowSend>[0], 'flow:off',
      { kind: 'text', args: { accountId: a.accountId, conversationId, text: 'No' } } as Parameters<typeof flowSend>[2]))).toBe('flows_off');
    await withJobScope({ accountId: a.accountId, role: 'owner' }, () =>
      handleFlowTimer({ accountId: a.accountId, runId: run.id, nodeKey: run.current_node_key!, seq: run.transition_seq, kind: 'delay' }));
    expect((await runs(conversationId))[0]).toMatchObject({ status: 'cancelled', end_reason: 'channel_off' });
    expect(await bots(conversationId)).toEqual([]);
    expect(await q("SELECT 1 FROM outbound_intents WHERE idempotency_key LIKE '%flow:off'")).toEqual([]);
  });

  it('a team reply stops the flow: its next message is refused', async () => {
    await addFlow(a, NAME);
    const token = await visitor();
    const { conversationId } = await say(token, 'Hi');
    await sendWebchatFromComposer({ accountId: a.accountId, userId: a.users.owner.userId, conversationId, messageType: 'text', contentText: 'A person here' } as Parameters<typeof sendWebchatFromComposer>[0]);
    expect((await q('SELECT bot_paused FROM conversations WHERE id=$1', [conversationId]))[0].bot_paused).toBe(true);
    await say(token, 'Asha');
    expect(await texts(conversationId)).toEqual(['Your name?']);
    expect(await refusal(storeWebchatFlowMessage(a.accountId, conversationId, 'flow:x:paused', { contentType: 'text', text: 'No', mediaUrl: null, mediaType: null, payload: null, preview: 'No' })))
      .toBe('paused');
  });

  it("tenancy: B's flow never answers A's visitor, and nothing is stored across workspaces", async () => {
    await addFlow(b, HELLO('B ONLY'));
    const { conversationId } = await say(await visitor(), 'Hi');
    expect(await runs(conversationId)).toEqual([]);
    const row = { contentType: 'text' as const, text: 'x', mediaUrl: null, mediaType: null, payload: null, preview: 'x' };
    expect(await refusal(storeWebchatFlowMessage(b.accountId, conversationId, 'flow:x:cross', row))).toBe('not_found');
    expect(await refusal(prepareWebchatFlowMessage(b.accountId, conversationId, { kind: 'text', text: 'x' }))).toBe('not_found');
    expect(await bots(conversationId)).toEqual([]);
    const seen = await withTenant(a.context, (tx) => tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM flows WHERE account_id=${b.accountId}::uuid`, getPrisma());
    expect(seen[0].n).toBe(0);
  });

  it('sends only this workspace\'s own picture or PDF; NUL-only text and an off widget are refused before any intent', async () => {
    const other = await widget(a);
    await addFlow(a, NAME);
    const { conversationId } = await say(await visitor(other), 'Hi', other);
    const file = async (t: TenantFixture, type: string) => {
      const key = `account-${t.accountId}/${randomUUID()}`;
      await q("INSERT INTO media_objects(account_id,bucket,object_key,content_type,byte_size) VALUES($1,'flow-media',$2,$3,100)", [t.accountId, key, type]);
      return mediaObjectUrl('flow-media', key);
    };
    const prepare = (content: Parameters<typeof prepareWebchatFlowMessage>[2]) => prepareWebchatFlowMessage(a.accountId, conversationId, content);
    expect(await prepare({ kind: 'media', media: 'image', link: await file(a, 'image/png'), caption: 'Menu' })).toMatchObject({ contentType: 'image', text: 'Menu', mediaType: 'image/png' });
    for (const link of [await file(b, 'image/png'), await file(a, 'text/html'), await file(a, 'application/pdf'), 'https://evil.example/x.png', mediaObjectUrl('flow-media', `account-${a.accountId}/gone`)])
      expect(await refusal(prepare({ kind: 'media', media: 'image', link })), link).toBe('unsupported_media');
    expect(await refusal(prepare({ kind: 'text', text: '\u0000' }))).toBe('invalid');
    const run = { id: randomUUID(), account_id: a.accountId, conversation_id: conversationId } as Parameters<typeof flowSend>[0];
    const buttons = (list: { id: string; title: string }[]) => flowSend(run, 'flow:x:buttons',
      { kind: 'buttons', args: { accountId: a.accountId, conversationId, bodyText: 'Pick', buttons: list } } as Parameters<typeof flowSend>[2]);
    expect(await refusal(buttons([{ id: '1', title: 'x'.repeat(41) }]))).toBe('error:ChannelUnavailableError');
    expect(await refusal(buttons([1, 2, 3, 4, 5].map((n) => ({ id: `${n}`, title: `B${n}` }))))).toBe('error:ChannelUnavailableError');
    await q('UPDATE web_widgets SET enabled=false WHERE id=$1', [other]);
    expect(await refusal(buttons([{ id: '1', title: 'One' }]))).toBe('widget_off');
    expect(await q("SELECT 1 FROM outbound_intents WHERE idempotency_key LIKE '%flow:x:buttons'")).toEqual([]);
  });
});
