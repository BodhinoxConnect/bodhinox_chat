// A06 (123, 135) on PostgreSQL: the switch for keyword replies, the workspace's own order of flows and starred flows. Messages and
// comments go through the worker's jobs, the settings through the real routes with sessions, CSRF and RLS; only Meta and the
// model are fakes.
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as getSettings, PUT as putSettings } from '@/app/api/flows/settings/route';
import { PUT as putFavourite } from '@/app/api/flows/favourites/route';
import { createAgent } from '@/lib/ai/agents';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { finishTranscript } from '@/lib/ai/transcribe/repo';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { disconnectDatabases } from '@/lib/db/prisma';
import { persistInstagramWebhook } from '@/lib/instagram/webhook';
import { processInstagramWebhookJob } from '@/lib/instagram/process-webhook';
import { handleJob } from '@/lib/jobs/handlers';
import { withJobScope } from '@/lib/jobs/scope';
import { ingestInboundMessage } from '@/lib/whatsapp/ingest';
import type { ExportSink } from '@/lib/account/export';
import { buildWorkspaceExport } from '@/lib/jobs/workspace-export';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair } from '@/test/tenancy/fixtures';
import { proxy } from '@/proxy';
import { callRoute } from '@/test/tenancy/request-scope';
import { dispatchInboundToFlows, startFlowById } from './engine';
import type { ParsedInbound } from './types';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

type Job = Parameters<typeof handleJob>[0];
interface Chat { conversationId: string; contactId: string; channel: 'whatsapp' | 'instagram' | 'webchat' }
const SWITCH = 'FLOW_MANAGE_TOOLS_ENABLED';
const ENV = {
  [SWITCH]: 'true', FLOW_ENTRY_LIMIT_ENABLED: 'true', WEBCHAT_ENABLED: 'true', WEBCHAT_FLOWS_ENABLED: 'true', APP_URL: 'https://app.example.test',
  INSTAGRAM_ENABLED: 'true', INSTAGRAM_APP_ID: '123456', INSTAGRAM_APP_SECRET: 'test-only-secret', INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'test-only-verify',
  AI_VOICE_REPLIES_ENABLED: 'true', VOICE_TRANSCRIPTS_ENABLED: 'true', AI_ENABLED: '', GEMINI_API_KEY: 'test-only-gemini-key',
  AI_TRANSCRIBE_PROVIDER: 'openai', AI_TRANSCRIBE_API_KEY: 'test-only-key', AI_TRANSCRIBE_MODEL: 'test-speech',
};

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01][SEC-03] keyword replies, flow order and favourites (A06)', { timeout: 120_000 }, () => {
  let t: TenantPair;
  let owner: FixtureUser, viewer: FixtureUser;
  let igAccount = '', widget = '';
  let sends: string[] = [];
  let n = 0;
  const receipts: string[] = [];
  const seed = String(Date.now()).slice(-8);
  const digits = (prefix: string) => `${prefix}${seed}${String(++n).padStart(5, '0')}`;
  const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const A = () => t.a.accountId;

  // ---- flows, rules, chats

  /** A live flow that says its own name and ends. Later calls make younger flows. */
  async function flow(name: string, type: string, config: Record<string, unknown> = {}, o: { scope?: string; status?: string; extra?: unknown[]; limit?: number; testNumbers?: string[]; nodes?: [string, string, object][] } = {}) {
    const nodes = o.nodes ?? [['start', 'start', { next_node_key: 'say' }], ['say', 'send_message', { text: name, next_node_key: '' }]];
    const scope = o.scope ?? 'whatsapp', fallback = JSON.stringify(o.limit ? { entry_limit: o.limit } : {}), extra = JSON.stringify(o.extra ?? []);
    const [{ id }] = await q(`INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope,extra_triggers,fallback_policy,test_numbers,created_at)
      VALUES($1,$2,$3,$4,$5,'start',$6,$7,$8,$9,now()-interval '1 day'+make_interval(secs=>$10)) RETURNING id::text`,
    [A(), owner.userId, name, type, JSON.stringify(config), scope, extra, fallback, o.testNumbers ?? [], ++n]);
    for (const [key, node, cfg] of nodes) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A(), id, key, node, JSON.stringify(cfg)]);
    if (o.status === 'draft') return id as string;
    const [version] = await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,extra_triggers,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
      VALUES($1,$2,1,$3,$4,$5,'start',$6,$7,$8,$9) RETURNING id`, [A(), id, type, JSON.stringify(config), extra, fallback, scope,
      JSON.stringify(nodes.map(([node_key, node_type, cfg]) => ({ node_key, node_type, config: cfg }))), owner.userId]);
    await q('UPDATE flows SET status=$3,published_version_id=$2 WHERE id=$1', [id, version.id, o.status ?? 'active']);
    return id as string;
  }
  const word = (keyword: string) => ({ keywords: [keyword] });
  async function rule(name: string, keyword: string, channel = 'whatsapp') {
    const [{ id }] = await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
      VALUES($1,$2,$3,'keyword_match',$4,true,$5) RETURNING id`, [A(), owner.userId, name, JSON.stringify({ keywords: [keyword], match_type: 'contains' }), channel]);
    await q("INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'send_message',$3,0)", [A(), id, JSON.stringify({ text: name })]);
  }
  async function chat(channel: Chat['channel'] = 'whatsapp'): Promise<Chat & { phone: string }> {
    const phone = digits('91');
    const [contact] = await q('INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,$4) RETURNING id', [A(), owner.userId, phone, 'Customer']);
    const [conversation] = await q(`INSERT INTO conversations(account_id,user_id,contact_id,channel,whatsapp_config_id,instagram_account_id,web_widget_id,last_message_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,now()) RETURNING id`, [A(), owner.userId, contact.id, channel, channel === 'whatsapp' ? t.a.whatsappConfigId : null,
      channel === 'instagram' ? igAccount : null, channel === 'webchat' ? widget : null]);
    return { conversationId: conversation.id, contactId: contact.id, channel, phone };
  }
  /** A customer's WhatsApp message through the worker's job; no text is a voice note. */
  async function receive(c: Chat, text?: string, isFirstInboundMessage = false, tapId: string | null = null) {
    const metaMessageId = `wamid.in-${randomUUID()}`, contentType = tapId ? 'interactive' : text === undefined ? 'audio' : 'text';
    const [row] = await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,media_url,message_id) VALUES($1,$2,'customer',$3,$4,$5,$6) RETURNING id`,
      [A(), c.conversationId, contentType, text ?? null, text === undefined ? 'https://lookaside.fbsbx.com/voice' : null, metaMessageId]);
    const job = { id: randomUUID(), type: 'inbound.actions', tenant_id: A(), attempts: 1, max_attempts: 5, payload: {
      kind: 'message', accountId: A(), userId: owner.userId, conversationId: c.conversationId, contactId: c.contactId, messageId: row.id, metaMessageId,
      contentType, contentText: text ?? null, interactiveReplyId: tapId, whatsappConfigId: t.a.whatsappConfigId,
      wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage } } as unknown as Job;
    return { ...c, messageId: row.id as string, job };
  }
  const say = async (c: Chat, text: string, first = false) => { const m = await receive(c, text, first); await handleJob(m.job); return m; };
  /** Straight to the flow engine, for the other channels and for taps. */
  const dispatch = (c: Chat, message: Partial<ParsedInbound> & { kind: string }, spoken?: true) => withJobScope({ accountId: A(), role: 'owner' }, () => dispatchInboundToFlows({
    accountId: A(), userId: owner.userId, contactId: c.contactId, conversationId: c.conversationId, isFirstInboundMessage: false, ...(spoken ? { spoken } : {}),
    message: { meta_message_id: `in.${randomUUID()}`, ...message } as ParsedInbound }));
  const started = async (c: Chat) => (await q('SELECT f.name FROM flow_runs r JOIN flows f ON f.id=r.flow_id WHERE r.conversation_id=$1 ORDER BY r.started_at', [c.conversationId])).map((r) => r.name);
  const rulesRun = async (c: Chat) => (await q('SELECT count(*)::int AS n FROM automation_logs WHERE contact_id=$1', [c.contactId]))[0].n as number;
  const aiAsked = async (c: Chat) => (await q("SELECT * FROM jobs WHERE type='ai.auto_reply_burst' AND payload->>'conversationId'=$1", [c.conversationId])) as Job[];
  const heard = () => sends.splice(0);

  // ---- settings

  const set = (off: boolean, order: string[] = []) => q(`INSERT INTO automation_settings(account_id,keyword_replies_off,flow_order) VALUES($1,$2,$3)
    ON CONFLICT (account_id) DO UPDATE SET keyword_replies_off=$2,flow_order=$3`, [A(), off, order]);
  const answer = async (response: Response) => ({ status: response.status, body: await response.json() });
  const settings = async (user = owner) => answer(await callRoute(getSettings, await signedRequest(user, 'GET', '/api/flows/settings')));
  const save = async (body: unknown, user = owner) => answer(await callRoute(putSettings, await signedRequest(user, 'PUT', '/api/flows/settings', body)));
  const star = async (flow_id: unknown, favourite: unknown = true, user = owner) =>
    answer(await callRoute(putFavourite, await signedRequest(user, 'PUT', '/api/flows/favourites', { flow_id, favourite })));
  /** Runs `act` while another change holds the row, and lets that change write and finish only once `act` waits for it. */
  async function meanwhile<T>(table: string, sql: string, params: unknown[], act: () => Promise<T>): Promise<T> {
    const other = await fixtureOwnerPool().connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT 1 FROM ${table} WHERE account_id=$1 FOR UPDATE`, [A()]);
      const result = act();
      await vi.waitUntil(async () => (await q("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).length > 0, { timeout: 10_000 });
      await other.query(sql, params);
      await other.query('COMMIT');
      return await result;
    } catch (error) {
      await other.query('ROLLBACK');
      throw error;
    } finally { other.release(); }
  }
  const audits = async () => (await q("SELECT action,user_id::text AS by,metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'flows.%' ORDER BY created_at,id", [A()]));

  beforeAll(async () => {
    t = await createTenantPair({ label: 'a06' });
    ({ owner, viewer } = t.a.users);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro' ON CONFLICT DO NOTHING`, [A()]);
    await q("UPDATE ai_configs SET provider='gemini', model='gemini-test', api_key=NULL, is_active=true, auto_reply_enabled=true WHERE account_id=$1", [A()]);
    await q('INSERT INTO ai_workspace_settings(account_id,transcripts_enabled) VALUES($1,true) ON CONFLICT (account_id) DO UPDATE SET transcripts_enabled=true', [A()]);
    igAccount = (await q(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id`,
      [A(), `86${seed}`, encrypt('test-only-ig-token'), ['instagram_business_basic', 'instagram_business_manage_messages', 'instagram_business_manage_comments'], owner.userId]))[0].id;
    widget = (await q(`INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,'A06',$2,'{shop.example.com}') RETURNING id`, [A(), `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`]))[0].id;
    vi.stubEnv('AI_VOICE_REPLIES_ENABLED', 'true');
    await createAgent(t.a.users.admin.context, { name: 'Voice', instructions: 'Help.', enabled: true, answer_voice_notes: true,
      handoff_rules: { keywords: ['refund'] } } as Parameters<typeof createAgent>[1]);
    await q('UPDATE ai_agents SET enabled=false WHERE account_id=$1 AND is_default', [A()]);
  }, 120_000);
  beforeEach(() => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    sends = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (!/graph\.(facebook|instagram)\.com/.test(String(url instanceof Request ? url.url : url))) throw new Error('network disabled in this test');
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { text?: { body?: string }; message?: { text?: string } } : {};
      const text = body.text?.body ?? body.message?.text;
      if (text) sends.push(text);
      return Response.json({ success: true, messages: [{ id: `wamid.out-${randomUUID()}` }], message_id: `mid.${randomUUID()}` });
    }));
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    setAiTransportForTests(null);
    await q('DELETE FROM automation_settings WHERE account_id=$1', [A()]);
    await q("UPDATE member_preferences SET favourite_flows='{}' WHERE account_id=$1", [A()]);
    await q('DELETE FROM automations WHERE account_id=$1', [A()]);
    await q("UPDATE flows SET status='archived' WHERE account_id=$1", [A()]);
    await q("DELETE FROM audit_logs WHERE account_id=$1 AND action LIKE 'flows.%'", [A()]);
  });
  afterAll(async () => {
    if (t) {
      await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) OR (type='instagram.webhook' AND payload->>'receiptId'=ANY($2::text[]))", [[A(), t.b.accountId], receipts]);
      await q('DELETE FROM webhook_receipts WHERE id=ANY($1::uuid[])', [receipts]);
      await cleanupTenants([A(), t.b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('keyword replies off', () => {
    it('WhatsApp: a word starts no flow and no rule; the AI takes the message, and one message later it counts again', async () => {
      await flow('Flow answer', 'keyword', word('zebra'));
      await rule('Rule answer', 'giraffe');
      const c = await chat();
      await say(c, 'zebra');
      await say(c, 'giraffe');
      expect([heard(), await started(c), await rulesRun(c), (await aiAsked(c)).length]).toEqual([['Flow answer', 'Rule answer'], ['Flow answer'], 1, 0]);

      await set(true);
      await say(c, 'zebra');
      await say(c, 'giraffe');
      expect([heard(), await started(c), await rulesRun(c)]).toEqual([[], ['Flow answer'], 1]);
      expect((await aiAsked(c)).length).toBeGreaterThan(0);

      await set(false);
      await say(c, 'zebra');
      await say(c, 'giraffe');
      expect(heard()).toEqual(['Flow answer', 'Rule answer']);
    });

    it('the message goes on: to the next trigger, then to the default reply', async () => {
      await flow('Word', 'keyword', word('zebra'));
      await flow('First message', 'first_inbound_message');
      await flow('Default', 'default_reply', { frequency: 'every_time' });
      await set(true);
      const c = await chat();
      await say(c, 'zebra', true);
      await say(c, 'zebra');
      expect(heard()).toEqual(['First message', 'Default']);
    });

    it.each(['instagram', 'webchat'] as const)('%s: no flow and no rule', async (channel) => {
      await flow('Word', 'keyword', word('zebra'), { scope: channel });
      if (channel === 'instagram') await rule('Rule', 'zebra', channel);
      const first = await chat(channel), second = await chat(channel);
      const byRule = (c: Chat) => withJobScope({ accountId: A(), role: 'owner' }, () => runAutomationsForTrigger({ accountId: A(), channel: 'instagram',
        triggerType: 'keyword_match', contactId: c.contactId, context: { message_text: 'zebra', conversation_id: c.conversationId } }));
      await dispatch(first, { kind: 'text', text: 'zebra' });
      expect(await started(first)).toEqual(['Word']);
      if (channel === 'instagram') expect(await byRule(first)).toBe(true);
      await set(true);
      expect(await dispatch(second, { kind: 'text', text: 'zebra' })).toEqual({ consumed: false, outcome: 'no_match' });
      if (channel === 'instagram') expect([await byRule(second), await rulesRun(second)]).toEqual([false, 0]);
      expect(await started(second)).toEqual([]);
    });

    it('a word matched by meaning asks no AI', async () => {
      await flow('Meaning', 'keyword', { match_type: 'intent', intent: 'wants to know the price' });
      await dispatch(await chat(), { kind: 'text', text: 'what does it cost' });
      expect(fakeCalls()).toHaveLength(1);
      resetFakeCalls();
      await set(true);
      expect((await dispatch(await chat(), { kind: 'text', text: 'what does it cost' })).consumed).toBe(false);
      expect(fakeCalls()).toEqual([]);
    });

    it('a written-out voice note starts no flow and no rule, and goes to the AI', async () => {
      await flow('Flow answer', 'keyword', word('zebra'));
      await rule('Rule answer', 'zebra');
      const speak = async (c: Chat) => {
        const note = await receive(c);
        await handleJob(note.job);
        expect(await finishTranscript(A(), note.messageId, 1, { status: 'ready', text: 'Zebra.', language: 'en', provider: 'openai', model: 'm', durationSeconds: 2 })).toBe(true);
        await handleJob((await q("SELECT * FROM jobs WHERE type='ai.voice_followup' AND dedupe_key=$1", [`voice-followup:${note.messageId}`]))[0] as Job);
      };
      const on = await chat(), off = await chat();
      await speak(on);
      expect([heard(), (await aiAsked(on)).length]).toEqual([['Flow answer'], 0]);
      await set(true);
      await speak(off);
      expect([heard(), await started(off), await rulesRun(off), (await aiAsked(off)).length]).toEqual([[], [], 0, 1]);
    });

    it('leaves a tap, a running flow, stop words and hand-over words alone', async () => {
      await flow('Word', 'keyword', word('zebra'));
      await rule('Rule', 'okapi');
      await set(true);
      const tapped = await chat();
      await dispatch(tapped, { kind: 'interactive_reply', reply_id: 'b1', reply_title: 'Zebra' });
      expect(await started(tapped)).toEqual(['Word']);
      expect(await withJobScope({ accountId: A(), role: 'owner' }, () => runAutomationsForTrigger({ accountId: A(), channel: 'whatsapp', triggerType: 'keyword_match',
        contactId: tapped.contactId, context: { message_text: 'Okapi', conversation_id: tapped.conversationId, interactive_reply_id: 'b2' } }))).toBe(true);

      const asked = await flow('Question', 'manual', {}, { nodes: [['start', 'start', { next_node_key: 'ask' }],
        ['ask', 'collect_input', { prompt_text: 'Your name?', var_key: 'name', next_node_key: 'bye' }], ['bye', 'send_message', { text: 'Thanks', next_node_key: '' }]] });
      const running = await chat();
      await withJobScope({ accountId: A(), role: 'owner' }, () => startFlowById({ accountId: A(), userId: owner.userId, contactId: running.contactId, conversationId: running.conversationId,
        flowId: asked, entryLimit: false, message: { kind: 'text', text: '', meta_message_id: `x.${randomUUID()}` } }));
      heard();
      await say(running, 'zebra');
      expect(heard()).toEqual(['Thanks']);

      const stopped = await chat();
      await say(stopped, 'STOP');
      expect((await q('SELECT opted_out_at IS NOT NULL AS out FROM contacts WHERE id=$1', [stopped.contactId]))[0].out).toBe(true);

      const refund = await chat();
      await say(refund, 'refund');
      for (const job of await aiAsked(refund)) await handleJob(job);
      expect((await q('SELECT reason FROM ai_reply_events WHERE conversation_id=$1', [refund.conversationId])).map((r) => r.reason)).toContain('handoff_keyword');
    });

    it('a tap on a button the AI wrote counts as a tap, for flows and rules, on WhatsApp and Instagram', async () => {
      vi.stubEnv('AI_RICH_REPLIES_ENABLED', 'true');
      for (const channel of ['whatsapp', 'instagram'] as const) {
        await flow(`Flow ${channel}`, 'keyword', word('zebra'), { scope: channel });
        await rule(`Rule ${channel}`, 'giraffe', channel);
      }
      await set(true);
      const wa = await chat(), ig = await chat('instagram');
      // The rule first: the flow's send fails on this test's Instagram account, and then a person has the chat.
      for (const text of ['Giraffe', 'Zebra']) {
        await handleJob((await receive(wa, text, false, 'ai:b1')).job);
        const { messageId } = await ingestInboundMessage({ accountId: A(), userId: owner.userId, contactId: ig.contactId, conversationId: ig.conversationId, metaMessageId: `mid.${randomUUID()}`,
          contentType: 'text', contentText: text, mediaUrl: null, mediaType: null, interactiveReplyId: null, interactivePayload: { ig: { quick_reply: true, ai_quick_reply: true } },
          replyToMessageId: null, createdAt: new Date(), wasContactCreated: false, wasConversationCreated: false });
        await handleJob((await q('SELECT * FROM jobs WHERE dedupe_key=$1', [`inbound:${messageId}`]))[0] as Job);
      }
      expect([await started(wa), await rulesRun(wa), await started(ig), await rulesRun(ig)]).toEqual([['Flow whatsapp'], 1, ['Flow instagram'], 1]);
      // The same words typed are words.
      const typed = await chat();
      await say(typed, 'Zebra');
      await say(typed, 'Giraffe');
      expect([await started(typed), await rulesRun(typed)]).toEqual([[], 0]);
    });

    it('a setting that cannot be read is never "on": nothing starts, and the job tries again', async () => {
      await flow('Flow answer', 'keyword', word('zebra'));
      await rule('Rule answer', 'giraffe');
      await set(true);
      const chats = [await chat(), await chat(), await chat()];
      const [byFlow, byRule, stillOff] = [await receive(chats[0], 'zebra'), await receive(chats[1], 'giraffe'), await receive(chats[2], 'zebra')];
      await q('REVOKE SELECT ON automation_settings FROM bodhinox_worker');
      try {
        for (const m of [byFlow, byRule, stillOff]) await expect(handleJob(m.job)).rejects.toThrow('Automation settings lookup failed');
        // A message no rule fits does not ask for the setting.
        expect(await withJobScope({ accountId: A(), role: 'owner' }, () => runAutomationsForTrigger({ accountId: A(), channel: 'whatsapp', triggerType: 'keyword_match',
          contactId: chats[0].contactId, context: { message_text: 'okapi', conversation_id: chats[0].conversationId } }))).toBe(false);
      } finally { await q('GRANT SELECT ON automation_settings TO bodhinox_worker'); }
      for (const c of chats) expect([await started(c), await rulesRun(c), (await aiAsked(c)).length]).toEqual([[], 0, 0]);
      expect(heard()).toEqual([]);
      // The next attempt asks the flows and the rules again: neither stage was kept as "no match" or as unclear.
      await handleJob(stillOff.job);
      expect([heard(), (await aiAsked(chats[2])).length]).toEqual([[], 1]);
      await set(false);
      await handleJob(byFlow.job);
      await handleJob(byRule.job);
      expect(heard()).toEqual(['Flow answer', 'Rule answer']);
    });
  });

  describe('own order', () => {
    const answers = async (text = 'zebra', c?: Chat) => { await say(c ?? await chat(), text); return heard(); };

    it('the first flow in it answers; a flow without a place comes after them, oldest first; no publish is needed', async () => {
      const [one, two, three] = [await flow('1', 'keyword', word('zebra')), await flow('2', 'keyword', word('zebra')), await flow('3', 'keyword', word('zebra'))];
      expect(await answers()).toEqual(['1']);
      await set(false, [three, two, one]);
      expect(await answers()).toEqual(['3']);
      await set(false, [two, one]);
      expect(await answers()).toEqual(['2']);
      await flow('4', 'keyword', word('zebra'));
      await q("UPDATE flows SET status='paused' WHERE id=$1", [two]);
      expect(await answers()).toEqual(['1']);
      // Unknown and paused flows in the list, then only flows without a place.
      await set(false, [randomUUID(), two]);
      await q("UPDATE flows SET status='paused' WHERE id=$1", [one]);
      expect(await answers()).toEqual(['3']);
    });

    it('counts only inside one kind of trigger, and for each further trigger of a flow', async () => {
      const fallback = await flow('Default', 'default_reply', { frequency: 'every_time' });
      const first = await flow('First message', 'first_inbound_message');
      const older = await flow('Old word', 'keyword', word('zebra'));
      const younger = await flow('New word', 'keyword', word('zebra'));
      await set(false, [fallback, first, younger, older]);
      const c = await chat();
      await say(c, 'zebra', true);
      await say(c, 'okapi');
      expect(heard()).toEqual(['New word', 'Default']);

      await flow('Old IG', 'keyword', word('lemur'), { scope: 'instagram' });
      const extra = await flow('New IG', 'ig_story_mention', {}, { scope: 'instagram', extra: [{ trigger_type: 'keyword', config: word('lemur') }] });
      await set(false, [extra]);
      const ig = await chat('instagram');
      await dispatch(ig, { kind: 'text', text: 'lemur' });
      expect(await started(ig)).toEqual(['New IG']);
    });

    it('a draft being tested stays first for its tester', async () => {
      const live = await flow('Live', 'keyword', word('zebra'));
      const tester = await chat();
      await flow('Draft', 'keyword', word('zebra'), { status: 'draft', testNumbers: [tester.phone] });
      await set(false, [live]);
      expect([await answers('zebra', tester), await answers()]).toEqual([['Draft'], ['Live']]);
    });

    it('when the entry limit holds the first one back, the next one in the order answers', async () => {
      await flow('Oldest', 'keyword', word('zebra'));
      const second = await flow('Second', 'keyword', word('zebra'));
      const limited = await flow('Limited', 'keyword', word('zebra'), { limit: 24 });
      await set(false, [limited, second]);
      const c = await chat();
      expect([await answers('zebra', c), await answers('zebra', c)]).toEqual([['Limited'], ['Second']]);
    });

    it('comments and Live comments: the order decides between equal flows, one for exactly this post still wins', async () => {
      const media = digits('17');
      const older = await flow('Any 1', 'ig_comment', { post_scope: 'any' }, { scope: 'instagram' });
      const younger = await flow('Any 2', 'ig_comment', { post_scope: 'any' }, { scope: 'instagram' });
      const exact = await flow('Post', 'ig_comment', { post_scope: 'specific', media_ids: [media] }, { scope: 'instagram' });
      const [live1, live2] = [await flow('Live 1', 'ig_live_comment', {}, { scope: 'instagram' }), await flow('Live 2', 'ig_live_comment', {}, { scope: 'instagram' })];
      const offered = async (mediaId: string, field = 'comments') => {
        const id = digits('18');
        const body = { object: 'instagram', entry: [{ id: `86${seed}`, time: Date.now() + ++n, changes: [{ field, value: { id, text: 'zebra', media: { id: mediaId }, from: { id: digits('7'), username: 'fan' } } }] }] };
        const receiptId = await persistInstagramWebhook(JSON.stringify(body), body);
        receipts.push(receiptId);
        await processInstagramWebhookJob({ receiptId });
        const [job] = await q("SELECT j.payload FROM jobs j JOIN instagram_comment_events e ON j.dedupe_key='igpr:'||e.id WHERE e.comment_id=$1", [id]);
        return (job.payload.flows as { flowId: string }[]).map((f) => f.flowId);
      };
      expect([await offered(media), await offered(digits('17'), 'live_comments')]).toEqual([[exact, older, younger], [live1, live2]]);
      // Keyword replies off are for chats: comments go on.
      await set(true, [younger, older, exact, live2]);
      expect([await offered(media), await offered(digits('17'), 'live_comments')]).toEqual([[exact, younger, older], [live2, live1]]);
      vi.stubEnv(SWITCH, '');
      expect([await offered(media), await offered(digits('17'), 'live_comments')]).toEqual([[exact, older, younger], [live1, live2]]);
      // More flows than the engine reads for one comment: the one put first is among them, however young it is.
      vi.stubEnv(SWITCH, 'true');
      await q(`WITH many AS (INSERT INTO flows(account_id,user_id,name,trigger_type,trigger_config,channel_scope,created_at)
          SELECT $1,$2,'Many','ig_comment','{"post_scope":"any"}','instagram',now()-interval '2 days' FROM generate_series(1,121) RETURNING id),
        versions AS (INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,channel_scope,entry_node_id,fallback_policy,nodes,published_by)
          SELECT $1,id,1,'ig_comment','{"post_scope":"any"}','instagram','start','{}','[]',$2 FROM many RETURNING id) SELECT 1`, [A(), owner.userId]);
      await q("UPDATE flows f SET status='active',published_version_id=v.id FROM flow_versions v WHERE v.flow_id=f.id AND f.account_id=$1 AND f.name='Many'", [A()]);
      await set(false, [younger]);
      expect((await offered(digits('17')))[0]).toBe(younger);
    });
  });

  it('switch off: what is stored counts for nothing, and the routes answer 404', async () => {
    const older = await flow('Old', 'keyword', word('zebra')), younger = await flow('New', 'keyword', word('zebra'));
    await rule('Rule', 'giraffe');
    await set(true, [younger, older]);
    for (const value of ['', 'TRUE', '1']) {
      vi.stubEnv(SWITCH, value);
      const c = await chat();
      await say(c, 'zebra');
      await say(c, 'giraffe');
      expect(heard(), value).toEqual(['Old', 'Rule']);
    }
    for (const r of [await settings(), await save({ keyword_replies_off: false }), await star(older)]) expect(r).toEqual({ status: 404, body: { error: 'not_available', code: 'not_available' } });
    expect((await q('SELECT keyword_replies_off AS off FROM automation_settings WHERE account_id=$1', [A()]))[0].off).toBe(true);
  });

  describe('the routes', () => {
    const none = { keyword_replies_off: false, keyword_replies_changed_at: null, keyword_replies_changed_by: null, flow_order: [] };

    it('the switch: every member reads it, admins change it, with name, time and one audit entry for each change', async () => {
      expect(await settings(viewer)).toEqual({ status: 200, body: { ...none, favourite_flows: [] } });
      for (const user of [viewer, t.a.users.agent]) expect((await save({ keyword_replies_off: true }, user)).status).toBe(403);
      expect(await audits()).toEqual([]);
      const { admin } = t.a.users;
      const [{ full_name }] = await q('SELECT full_name FROM profiles WHERE user_id=$1', [admin.userId]);
      const off = await save({ keyword_replies_off: true }, admin);
      expect(off).toEqual({ status: 200, body: { ...none, keyword_replies_off: true, keyword_replies_changed_at: expect.any(String), keyword_replies_changed_by: full_name } });
      // The same value again, and a new order, keep the name and the time.
      expect((await save({ keyword_replies_off: true })).body).toEqual(off.body);
      const id = await flow('One', 'keyword', word('zebra'));
      expect((await save({ flow_order: [id], previous_order: [] })).body).toEqual({ ...off.body, flow_order: [id] });
      expect(await audits()).toEqual([{ action: 'flows.keyword_replies', by: admin.userId, metadata: { enabled: false } }, { action: 'flows.order', by: owner.userId, metadata: { flows: 1 } }]);
    });

    it('refuses anything else, and saves nothing', async () => {
      const id = await flow('One', 'keyword', word('zebra'));
      const bad = [null, [], 'x', {}, { keyword_replies_off: 'true' }, { keyword_replies_off: true, flow_order: [], previous_order: [] }, { flow_order: [id] }, { flow_order: 'x', previous_order: [] },
        { flow_order: ['x'], previous_order: [] }, { flow_order: [id, id.toUpperCase()], previous_order: [] }, { flow_order: [id], previous_order: null }, { keyword_replies_off: true, updated_by: owner.userId }];
      for (const body of bad) expect(await save(body, t.a.users.admin), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: 'invalid_settings' } });
      const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
      expect(await save({ flow_order: ids(501), previous_order: [] }, t.a.users.admin)).toMatchObject({ status: 400, body: { code: 'order_too_long' } });
      expect(await save({ flow_order: ids(500), previous_order: [] }, t.a.users.admin)).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
      expect(await save({ flow_order: ids(2000), previous_order: [] }, t.a.users.admin)).toMatchObject({ status: 413, body: { code: 'too_large' } });
      expect([(await settings()).body, await audits()]).toEqual([{ ...none, favourite_flows: [] }, []]);
    });

    it('two admins at once: one order is saved, the other gets it back with 409', async () => {
      const [one, two] = [await flow('1', 'keyword', word('zebra')), await flow('2', 'keyword', word('zebra'))];
      const results = await Promise.all([save({ flow_order: [one, two], previous_order: [] }), save({ flow_order: [two, one], previous_order: [] }, t.a.users.admin)]);
      const saved = results.find((r) => r.status === 200)!, refused = results.find((r) => r.status === 409)!;
      expect(refused.body).toEqual({ error: 'order_changed', code: 'order_changed', flow_order: saved.body.flow_order });
      expect((await settings()).body.flow_order).toEqual(saved.body.flow_order);
      expect((await save({ flow_order: [two], previous_order: saved.body.flow_order })).body.flow_order).toEqual([two]);
      // The other admin's change is not finished yet when this one is checked.
      const late = await meanwhile('automation_settings', 'UPDATE automation_settings SET flow_order=$2 WHERE account_id=$1', [A(), [one]], () => save({ flow_order: [two, one], previous_order: [two] }));
      expect(late).toMatchObject({ status: 409, body: { code: 'order_changed', flow_order: [one] } });
    });

    it('a deleted flow is left out when reading and dropped at the next change; a paused one keeps its place', async () => {
      const [gone, paused, live] = [await flow('1', 'keyword', word('zebra')), await flow('2', 'keyword', word('zebra'), { status: 'paused' }), await flow('3', 'keyword', word('zebra'))];
      await save({ flow_order: [gone, paused, live], previous_order: [] });
      await star(gone);
      await star(live);
      await q('UPDATE flows SET published_version_id=NULL WHERE id=$1', [gone]);
      await q('DELETE FROM flows WHERE id=$1', [gone]);
      expect((await settings()).body).toMatchObject({ flow_order: [paused, live], favourite_flows: [live] });
      // Taking the star off a flow that is gone is no fault.
      expect(await star(gone, false)).toEqual({ status: 200, body: { favourite_flows: [live] } });
      await save({ flow_order: [live, paused], previous_order: [paused, live] });
      await star(paused);
      expect(await q('SELECT s.flow_order::text[] AS o, m.favourite_flows::text[] AS f FROM automation_settings s JOIN member_preferences m USING(account_id) WHERE s.account_id=$1 AND m.user_id=$2', [A(), owner.userId]))
        .toEqual([{ o: [live, paused], f: [live, paused] }]);
    });

    it('stars are each member\'s own, and two windows at once keep both', async () => {
      const [one, two] = [await flow('1', 'keyword', word('zebra')), await flow('2', 'keyword', word('zebra'))];
      await Promise.all([star(one, true, viewer), star(two, true, viewer)]);
      expect((await settings(viewer)).body.favourite_flows.sort()).toEqual([one, two].sort());
      expect((await settings()).body.favourite_flows).toEqual([]);
      expect((await star(one, true, viewer)).body.favourite_flows).toHaveLength(2);
      await star(two, false, viewer);
      const after = await meanwhile('member_preferences', "UPDATE member_preferences SET favourite_flows='{}' WHERE account_id=$1 AND user_id=$2", [A(), viewer.userId], () => star(two, true, viewer));
      expect(after.body.favourite_flows).toEqual([two]);
      await star(one, true, viewer);
      expect(await star(one, false, viewer)).toEqual({ status: 200, body: { favourite_flows: [two] } });
      for (const [id, favourite] of [['x', true], [one, 'true'], [undefined, true]]) expect(await star(id, favourite, viewer)).toMatchObject({ status: 400, body: { code: 'invalid_settings' } });
      expect(await star(randomUUID(), true, viewer)).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
    });

    it('at most 100 stars, and the table refuses more too', async () => {
      const ids = (await q(`INSERT INTO flows(account_id,user_id,name,trigger_type) SELECT $1,$2,'Many','manual' FROM generate_series(1,101) RETURNING id::text`, [A(), owner.userId])).map((r) => r.id as string);
      await star(ids[0], true, viewer);
      await q('UPDATE member_preferences SET favourite_flows=$3 WHERE account_id=$1 AND user_id=$2', [A(), viewer.userId, ids.slice(0, 100)]);
      expect(await star(ids[100], true, viewer)).toMatchObject({ status: 409, body: { code: 'favourites_limit' } });
      expect((await star(ids[5], true, viewer)).status).toBe(200);
      await star(ids[5], false, viewer);
      expect((await star(ids[100], true, viewer)).body.favourite_flows).toHaveLength(100);
      await expect(q('UPDATE member_preferences SET favourite_flows=$3 WHERE account_id=$1 AND user_id=$2', [A(), viewer.userId, ids])).rejects.toThrow('member_preferences_favourite_flows_check');
    });

    it('live flows come only when asked for, oldest first, with the kinds of start that are live, not those of the draft', async () => {
      const read = async (user = owner) => (await answer(await callRoute(getSettings, await signedRequest(user, 'GET', '/api/flows/settings?flows=1')))).body.live_flows;
      const word1 = await flow('Word', 'keyword', word('zebra'), { extra: [{ trigger_type: 'template_reply', config: { template_name: 'x' } }, { trigger_type: 'button_reply', config: { reply_ids: ['1'] } }] });
      await flow('Meaning', 'keyword', { match_type: 'intent', intent: 'price' });
      await flow('Tag', 'tag_added', {});
      await flow('Draft', 'keyword', word('zebra'), { status: 'draft' });
      await flow('Paused', 'keyword', word('zebra'), { status: 'paused' });
      const web = await flow('Web', 'default_reply', {}, { scope: 'webchat' });
      await q("UPDATE flows SET trigger_type='ad_click',trigger_config='{}',extra_triggers='[]' WHERE id=$1", [word1]);
      expect(await read(viewer)).toEqual([{ id: word1, name: 'Word', channel: 'whatsapp', kinds: ['keyword', 'button_reply'], draft_differs: true },
        { id: web, name: 'Web', channel: 'webchat', kinds: ['default_reply'], draft_differs: false }]);
      expect(await read(t.b.users.owner)).not.toContainEqual(expect.objectContaining({ id: word1 }));
      expect((await settings()).body).not.toHaveProperty('live_flows');
    });

    it('a member who left: their name goes, the switch stays', async () => {
      const { admin } = t.a.users;
      await save({ keyword_replies_off: true }, admin);
      await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [A(), admin.userId]);
      try {
        expect((await settings()).body).toMatchObject({ keyword_replies_off: true, keyword_replies_changed_at: expect.any(String), keyword_replies_changed_by: null });
      } finally {
        await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin') ON CONFLICT DO NOTHING", [A(), admin.userId]);
      }
    });

    it('another workspace: its flow is not found, its settings are neither read nor changed', async () => {
      const own = await flow('Own', 'keyword', word('zebra'));
      const theirs = t.b.ids.flows, other = t.b.users.owner;
      expect(await save({ flow_order: [own, theirs], previous_order: [] })).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
      expect(await star(theirs)).toMatchObject({ status: 404, body: { code: 'flow_not_found' } });
      await save({ keyword_replies_off: true });
      expect((await settings(other)).body).toEqual({ ...none, favourite_flows: [] });
      expect((await save({ flow_order: [theirs], previous_order: [] }, other)).status).toBe(200);
      expect((await settings()).body).toMatchObject({ keyword_replies_off: true, flow_order: [] });
      await q('DELETE FROM automation_settings WHERE account_id=$1', [t.b.accountId]);
    });

    it('the proxy refuses a write without the CSRF token or from another site', async () => {
      for (const [path, body] of [['/api/flows/settings', { keyword_replies_off: true }], ['/api/flows/favourites', { flow_id: randomUUID(), favourite: true }]] as const)
        for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }])
          expect((await proxy(new NextRequest(await signedRequest(owner, 'PUT', path, body, options)))).status, path).toBe(403);
      expect((await proxy(new NextRequest(await signedRequest(owner, 'PUT', '/api/flows/settings', { keyword_replies_off: true })))).status).toBe(200);
    });

    it('is in the workspace export only when set, and goes with the workspace', async () => {
      const sink = (): ExportSink => ({ write: async () => {}, finish: async () => 0, abort: async () => {} }) as unknown as ExportSink;
      expect(await buildWorkspaceExport(A(), randomUUID(), sink())).not.toHaveProperty('automation_settings');
      await set(true);
      expect((await buildWorkspaceExport(A(), randomUUID(), sink())).automation_settings).toBe(1);
      expect((await q("SELECT confdeltype FROM pg_constraint WHERE conrelid='automation_settings'::regclass AND contype='f'"))).toEqual([{ confdeltype: 'c' }]);
    });
  });
});
