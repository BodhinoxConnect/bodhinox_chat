// v2.3-g, piece D, on PostgreSQL: the AI on Messenger through the real inbound job and its burst job, the agent of each Page, the away
// message, and who may change it. Meta is the stubbed fetch and the model is the in-process fake: no network.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkIdentity } from '@/lib/contacts/identity-link';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { publishFlow } from '@/lib/flows/versions';
import { resumeFromInbox } from '@/lib/inbox/automation-pause';
import { sendAwayMessage } from '@/lib/inbox/away-message';
import { sendMessengerFromComposer } from '@/lib/messenger/composer-send';
import { customerSays, liveFlow, messengerOn, newCustomer, newPage, one, q, runs, setPlan, stubMeta, type Customer } from '@/test/messenger-chats';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { getAiChannels, setAccountAgent, setAgentAccount, setMessengerAi } from './agent-accounts';
import { MESSENGER_REPLY_RULE } from './agent-profile';
import { updateAgent } from './agents';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from './auto-reply';
import { sendHandoffMessageOnce } from './handoff-message';
import { assertMessengerAiReady, messengerRefusalCode, prepareMessengerAiReply, sendMessengerAiReply } from './messenger-send';
import * as messengerSend from './messenger-send';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from './providers/fake';

const END = { end: ['end', {}] as [string, Record<string, unknown>] };

const AI_ENV = { GEMINI_API_KEY: 'test-only-gemini-key', AI_FEATURES_ENABLED: 'true' };

describe.skipIf(!fixtureDatabaseUrls())('[v2.3-g] the AI on Messenger', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture, page = '', ana = '', ben = '', c: Customer;
  let sent: ReturnType<typeof stubMeta>['sent'], meta: ReturnType<typeof stubMeta>['meta'];

  /** AI on for the workspace, also on Messenger; WhatsApp and Instagram off. */
  const configure = (t: TenantFixture) => q(`UPDATE ai_configs SET provider='gemini',model='gemini-test',system_prompt='Workspace prompt.',api_key=NULL,key_mode='own',is_active=true,
    auto_reply_enabled=false,instagram_auto_reply_enabled=false,messenger_auto_reply_enabled=true,auto_reply_max_per_conversation=10,handoff_agent_id=NULL WHERE account_id=$1`, [t.accountId]);
  const newAgent = (t: TenantFixture, name: string, isDefault = false) => one(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,is_default,position)
    VALUES($1,$2,'general',$3,ARRAY['whatsapp','messenger'],true,$4,$5)`, [t.accountId, name, `Only ${name} says this.`, isDefault, isDefault ? 0 : 1]);
  const bind = (agent: string, pageId: string) => setAccountAgent(a.context, { channel: 'messenger', account_id: pageId }, agent);
  const burst = async (chat: string) => (await q<{ payload: Record<string, unknown> }>('SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>\'conversationId\'=$3 ORDER BY created_at',
    [a.accountId, AI_AUTO_REPLY_BURST_JOB, chat])).map((r) => r.payload);
  const chats = () => fakeCalls().filter((call) => call.kind === 'chat');
  const aiRows = (chat: string) => q<{ content_text: string; content_type: string; interactive_payload: unknown }>(
    "SELECT content_text,content_type,interactive_payload FROM messages WHERE conversation_id=$1 AND sender_type='bot' AND ai_generated ORDER BY created_at", [chat]);
  const events = async (chat: string) => (await q<{ e: string }>("SELECT outcome||':'||reason AS e FROM ai_reply_events WHERE conversation_id=$1 ORDER BY created_at", [chat])).map((r) => r.e);
  const intent = async (key: string) => (await q<{ status: string }>('SELECT status FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:${key}`]))[0]?.status;
  const age = (chat: string, hours: number) => q('UPDATE messages SET created_at=now()-make_interval(hours=>$2) WHERE conversation_id=$1', [chat, hours]);
  /** The customer writes; then the queued AI job of that message, if there is one. */
  const says = async (who: Customer, text: string, more: Parameters<typeof customerSays>[3] = {}) => {
    const message = await customerSays(a, who, text, more);
    const job = (await burst(who.chat)).find((p) => p.inboundMessageId === message.mid);
    return { ...message, job, run: () => (job ? handleAutoReplyBurstJob(a.accountId, job) : Promise.resolve()) };
  };
  /** Runs `act` while the model writes its answer. */
  const duringModel = (act: () => Promise<unknown>) => {
    const fake = createFakeTransport();
    setAiTransportForTests({ ...fake, chat: async (args) => { const result = await fake.chat(args); await act(); return result; } });
  };
  /** Closed now, open for an hour in two days, with an away text. */
  const closed = async () => {
    const [{ day }] = await q<{ day: string }>("SELECT lower(to_char(now() AT TIME ZONE 'UTC' + interval '2 days','dy')) AS day");
    await q(`UPDATE workspace_inbox_settings SET timezone='UTC',working_hours=jsonb_build_object($2::text,'[{"start":"10:00","end":"11:00"}]'::jsonb),
      away_message_enabled=true,away_message='We are closed.' WHERE account_id=$1`, [a.accountId, day]);
  };
  const stopped = (contact: string) => q('UPDATE contacts SET messenger_opted_out_at=now() WHERE id=$1', [contact]);
  /** An admin links the person to another contact, who then has a STOP on Messenger. */
  const linkToStopped = async (who: Customer) => {
    const target = await one("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,'','Asha two')", [a.accountId, a.users.owner.userId]);
    const [identity] = await q<{ id: string }>('SELECT id::text AS id FROM contact_channel_identities WHERE contact_id=$1', [who.contact]);
    await linkIdentity({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, { contactId: who.contact, identityId: identity.id, targetContactId: target });
    await stopped(target);
    return target;
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'messenger-ai' });
    ({ a, b } = pair);
    for (const t of [a, b]) {
      await q('DELETE FROM ai_agents WHERE account_id=$1', [t.accountId]);
      await configure(t);
    }
    ana = await newAgent(a, 'Ana', true);
    ben = await newAgent(a, 'Ben');
    // The default agent answers with the workspace profile.
    await q("INSERT INTO ai_agent_profiles(account_id,instructions) VALUES($1,'Only Ana says this.') ON CONFLICT(account_id) DO UPDATE SET instructions=EXCLUDED.instructions,handoff_rules=DEFAULT", [a.accountId]);
    messengerOn(AI_ENV);
    await liveFlow(a, ['keyword', { keywords: ['menu'], match_type: 'exact' }], { ask: ['collect_input', { prompt_text: 'Name?', var_key: 'n', next_node_key: 'end' }], ...END });
    await liveFlow(a, ['keyword', { keywords: ['ask ai'], match_type: 'exact' }],
      { ai: ['ai_reply', { instructions: 'Step words.', use_knowledge: false, max_turns: 1, next_node_key: 'end', handoff_next: 'person' }], person: ['send_message', { text: 'A person will reply', next_node_key: 'end' }], ...END }, 'messenger', { ai: true });
  }, 120_000);
  beforeEach(async () => {
    messengerOn(AI_ENV);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    ({ sent, meta } = stubMeta());
    setAiTransportForTests(createFakeTransport());
    resetFakeCalls();
    await setPlan(a.accountId, true);
    await configure(a);
    await q("INSERT INTO workspace_inbox_settings(account_id,away_message_enabled) VALUES($1,false) ON CONFLICT(account_id) DO UPDATE SET away_message_enabled=false,away_message=NULL,working_hours=DEFAULT", [a.accountId]);
    page = await newPage(a);
    await bind(ana, page);
    c = await newCustomer(a, page);
  });
  afterEach(() => { setAiTransportForTests(null); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => { await cleanupTenants([a.accountId, b.accountId]).catch(() => undefined); await closeFixture(); await disconnectDatabases(); });

  it('waits for the burst and answers once with plain text; repeated jobs neither send nor charge again', async () => {
    const m = await says(c, 'When do you open?');
    expect([sent.length, chats().length]).toEqual([0, 0]);
    await m.run();
    expect(sent).toEqual([{ text: expect.any(String) }]);
    expect(await aiRows(c.chat)).toEqual([{ content_text: sent[0].text, content_type: 'text', interactive_payload: null }]);
    expect(chats()[0].systemPrompt).toContain(MESSENGER_REPLY_RULE);
    expect(await intent(`ai-reply:${m.mid}`)).toBe('accepted');
    expect(await events(c.chat)).toEqual(['replied:answered']);
    const holds = () => q("SELECT state FROM usage_events WHERE account_id=$1 AND source_key=$2 AND metric='ai_credit_quarters'", [a.accountId, `inbound:${m.mid}`]);
    const before = await holds();
    await m.again();
    await m.run();
    expect([sent.length, chats().length, (await burst(c.chat)).length]).toEqual([1, 1, 1]);
    expect(await holds()).toEqual(before);
  });

  it.each([
    ['the server switch', async () => { vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', ''); }],
    ["the workspace's Messenger switch", async () => { await setMessengerAi(a.context, false); }],
    ["the Page's agent", async () => { await setAccountAgent(a.context, { channel: 'messenger', account_id: page }, null); }],
    ['any choice for the Page', async () => { await q('DELETE FROM ai_agent_account_bindings WHERE messenger_page_id=$1', [page]); }],
    ['Messenger in the plan', async () => { await setPlan(a.accountId, false); }],
    ['the AI master switch', async () => { await q('UPDATE ai_configs SET is_active=false WHERE account_id=$1', [a.accountId]); }],
  ])('without %s nothing is generated or sent, before the message and while its answer waits', async (_name, off) => {
    const waiting = await says(c, 'Hello?');
    expect(waiting.job).toBeDefined();
    await off();
    await waiting.run();
    await (await says(c, 'Anyone there?')).run();
    expect([sent.length, chats().length]).toEqual([0, 0]);
  });

  it('two Pages answer with their own agents; an agent that is off or out of its hours is not replaced by another', async () => {
    const page2 = await newPage(a), d = await newCustomer(a, page2);
    await bind(ben, page2);
    await (await says(c, 'Hi from one')).run();
    await (await says(d, 'Hi from two')).run();
    expect(chats().map((call) => ['Ana', 'Ben'].filter((name) => call.systemPrompt.includes(`Only ${name} says this.`)))).toEqual([['Ana'], ['Ben']]);
    await updateAgent(a.context, ben, { enabled: false });
    try {
      await (await says(d, 'And now?')).run();
      expect(chats()).toHaveLength(2);
    } finally { await updateAgent(a.context, ben, { enabled: true }); }
  });

  it('a flow and the AI never both answer', async () => {
    const taken = await says(c, 'menu');
    expect([taken.job, sent.map((m) => m.text)]).toEqual([undefined, ['Name?']]);
    // The run waits for the name: the next words are its answer.
    expect((await says(c, 'Asha')).job).toBeUndefined();
    // A flow that starts while the AI's job waits, and one that starts while the model writes.
    const run = () => q(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key)
      SELECT account_id,id,user_id,$2,$3,'active','ask' FROM flows WHERE account_id=$1 AND trigger_config->'keywords' ? 'menu'`, [a.accountId, c.contact, c.chat]);
    const end = () => q("UPDATE flow_runs SET status='completed',ended_at=now() WHERE conversation_id=$1 AND status='active'", [c.chat]);
    const waiting = await says(c, 'When do you open?');
    await run();
    await waiting.run();
    expect([chats().length, sent.length]).toEqual([0, 1]);
    await end();
    const late = await says(c, 'And on Sunday?');
    duringModel(run);
    await late.run();
    expect([chats().length, sent.length]).toEqual([1, 1]);
    await end();
    expect(await events(c.chat)).toEqual(['skipped:automation_active', 'skipped:stale']);
  });

  it('a tap and a picture get no AI answer', async () => {
    expect((await says(c, 'Prices', { tap: 'old-button' })).job).toBeUndefined();
    expect((await says(c, '', { contentType: 'image' })).job).toBeUndefined();
    expect(await events(c.chat)).toEqual(['skipped:media_only']);
  });

  it('a window that closed before the job runs stops it before the model; one that closes meanwhile stops the send', async () => {
    const m = await says(c, 'Hello?');
    await age(c.chat, 25);
    await m.run();
    expect([chats().length, sent.length]).toEqual([0, 0]);
    const d = await newCustomer(a, page), late = await says(d, 'Hello?');
    duringModel(() => age(d.chat, 25));
    await late.run();
    expect([chats().length, sent.length, await intent(`ai-reply:${late.mid}`)]).toEqual([1, 0, undefined]);
  });

  it.each([
    ['a STOP', () => stopped(c.contact)],
    ['a block', () => q('UPDATE contacts SET blocked_at=now() WHERE id=$1', [c.contact])],
    ['a disconnected Page', () => q("UPDATE messenger_pages SET status='disconnected',page_token_enc=NULL WHERE id=$1", [page])],
    ["a person's reply", () => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [c.chat])],
  ])('%s stops a waiting answer before the model, and a written one before the send', async (_name, happens) => {
    const waiting = await says(c, 'Hello?');
    await happens();
    await waiting.run();
    expect([chats().length, sent.length]).toEqual([0, 0]);
    await q('UPDATE contacts SET messenger_opted_out_at=NULL,blocked_at=NULL WHERE id=$1', [c.contact]);
    page = await newPage(a);
    await bind(ana, page);
    c = await newCustomer(a, page);
    const written = await says(c, 'Hello?');
    duringModel(happens);
    await written.run();
    expect([chats().length, sent.length]).toEqual([1, 0]);
    expect(await aiRows(c.chat)).toEqual([]);
  });

  it('a person linked to a contact with a STOP gets no waiting answer, hand-over text or away message', async () => {
    const waiting = await says(c, 'Hello?');
    await linkToStopped(c);
    await waiting.run();
    expect([chats().length, sent.length]).toEqual([0, 0]);

    // The sender asks the contact the chat is on now, also when the link comes after its first check.
    const d = await newCustomer(a, page), m = await says(d, 'Hello?');
    const prepared = await prepareMessengerAiReply(a.accountId, d.chat, 'We open at nine.');
    const failed = await sendMessengerAiReply(prepared, { key: `ai-reply:${m.mid}`, beforeSend: async () => { await linkToStopped(d); } }).catch((error: unknown) => error);
    expect([messengerRefusalCode(failed), await intent(`ai-reply:${m.mid}`)]).toEqual(['contact_opted_out', 'failed']);
    await expect(assertMessengerAiReady(a.accountId, d.chat)).rejects.toMatchObject({ code: 'contact_opted_out' });

    const e = await newCustomer(a, page), n = await says(e, 'Hello?');
    expect(await sendHandoffMessageOnce({ accountId: a.accountId, userId: a.users.owner.userId, conversationId: e.chat, contactId: e.contact, inboundMessageId: n.mid,
      rules: { handoff_message_mode: 'custom', handoff_message: 'A person will reply.' } as never, instagramSend: null, messengerSend, stillOwned: async () => { if (sent.length) throw new Error('no'); } })).toBe('sent');
    const f = await newCustomer(a, page), o = await says(f, 'Hello?');
    let linked = false;
    expect(await sendHandoffMessageOnce({ accountId: a.accountId, userId: a.users.owner.userId, conversationId: f.chat, contactId: f.contact, inboundMessageId: o.mid,
      rules: { handoff_message_mode: 'custom', handoff_message: 'A person will reply.' } as never, instagramSend: null, messengerSend,
      stillOwned: async () => { if (linked) return; linked = true; await linkToStopped(f); } })).toBe('not_sent');
    expect(sent.map((s) => s.text)).toEqual(['A person will reply.']);

    const g = await newCustomer(a, page), p = await says(g, 'Hello?');
    await closed();
    await linkToStopped(g);
    expect(await sendAwayMessage({ accountId: a.accountId, userId: a.users.owner.userId, conversationId: g.chat, contactId: g.contact, messageId: p.message })).toBe('opted_out');
    expect(sent).toHaveLength(1);
  });

  it('an unclear send is kept for review and never repeated; a refusal of Meta is a certain "not sent"', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    meta.answer = () => { throw new Error('socket closed'); };
    const m = await says(c, 'Hello?');
    await m.run();
    await m.run();
    await m.again();
    expect([sent.length, chats().length, await intent(`ai-reply:${m.mid}`), await aiRows(c.chat)]).toEqual([1, 1, 'unknown', []]);
    meta.answer = () => new Response(JSON.stringify({ error: { code: 100, message: 'no' } }), { status: 400 });
    const d = await newCustomer(a, page), refused = await says(d, 'Hello?');
    await refused.run();
    await refused.run();
    expect([sent.length, await intent(`ai-reply:${refused.mid}`)]).toEqual([2, 'failed']);
  });

  it('an answer over 1,999 characters is not sent and a person gets the chat', async () => {
    const fake = createFakeTransport();
    setAiTransportForTests({ ...fake, chat: async (args) => ({ ...await fake.chat(args), text: 'We open at nine. '.repeat(20).trim().padEnd(2100, 'x') }) });
    await (await says(c, 'Hello?')).run();
    expect([sent.length, await events(c.chat)]).toEqual([0, ['handed_off:guard_blocked']]);
    expect((await q<{ d: boolean }>('SELECT ai_autoreply_disabled AS d FROM conversations WHERE id=$1', [c.chat]))[0].d).toBe(true);
  });

  it('a failing model sends the holding message once and hands the chat over', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setAiTransportForTests({ ...createFakeTransport(), chat: async () => { throw new Error('provider down'); } });
    const m = await says(c, 'Hello?');
    await m.run();
    await m.run();
    expect([sent.length, await intent(`ai-hold:${m.mid}`)]).toEqual([1, 'accepted']);
  });

  it('the AI step of a flow answers through the Page, and not after a STOP', async () => {
    await customerSays(a, c, 'ask ai');
    expect(sent).toHaveLength(1);
    expect(chats()[0].systemPrompt).toContain('Step words.');
    expect(chats()[0].systemPrompt).toContain(MESSENGER_REPLY_RULE);
    expect(await aiRows(c.chat)).toHaveLength(1);
    expect(await runs(c.chat)).toMatchObject([{ status: 'completed' }]);
    const d = await newCustomer(a, page);
    duringModel(() => stopped(d.contact));
    await customerSays(a, d, 'ask ai');
    expect([sent.length, chats().length, await aiRows(d.chat)]).toEqual([1, 2, []]);
    expect(await q("SELECT status FROM outbound_intents WHERE account_id=$1 AND status IN ('unknown','dispatching') AND created_at>now()-interval '10 seconds' AND idempotency_key LIKE '%:flow-ai%'", [a.accountId])).toEqual([]);
  });

  it('a menu set to "answer with AI" gets its answer and stays open; without the Messenger AI a person gets the chat', async () => {
    const menu = await liveFlow(a, ['keyword', { keywords: ['shop'], match_type: 'exact' }], { menu: ['send_buttons', { text: 'What do you need?', buttons: [{ reply_id: 'help', title: 'Help', next_node_key: 'help' }] }],
      help: ['send_message', { text: 'Help here', next_node_key: 'end' }], ...END });
    await q(`UPDATE flows SET fallback_policy=COALESCE(fallback_policy,'{}'::jsonb)||'{"on_unknown_reply":"ai"}'::jsonb WHERE id=$1`, [menu]);
    await withTenant(a.context, (tx) => publishFlow(tx, { accountId: a.accountId, flowId: menu, userId: a.users.owner.userId, role: 'owner', caps: { ai: true } }));
    await customerSays(a, c, 'shop');
    const asked = await says(c, 'Do you ship?');
    expect([sent.length, asked.job?.requireHandoffOnUnavailable]).toEqual([1, true]);
    await asked.run();
    expect([sent.length, await events(c.chat)]).toEqual([2, ['replied:answered']]);
    expect(await runs(c.chat)).toMatchObject([{ status: 'active', current_node_key: 'menu' }]);
    await setMessengerAi(a.context, false);
    expect((await says(c, 'And abroad?')).job).toBeUndefined();
    expect(sent).toHaveLength(2);
    expect((await q('SELECT ai_autoreply_disabled AS off, bot_paused AS paused FROM conversations WHERE id=$1', [c.chat]))[0]).toEqual({ off: true, paused: true });
  });

  it("a member's reply ends an AI step with goals, also while the model writes, and the customer's next words are the member's", async () => {
    await liveFlow(a, ['keyword', { keywords: ['goal'], match_type: 'exact' }], { ai: ['ai_reply', { use_knowledge: false, next_node_key: 'end', finish_next: 'end', handoff_next: 'end',
      goals: [{ type: 'capture_lead', fields: ['email', 'phone'], on_refusal: 'continue' }] }], ...END }, 'messenger', { ai: true });
    const member = { accountId: a.accountId, userId: a.users.agent.userId, role: 'agent' as const };
    const reply = () => sendMessengerFromComposer({ member, conversationId: c.chat, messageType: 'text', contentText: 'Asha here' });
    const ended = [{ status: 'paused_by_agent', end_reason: 'agent_replied' }];
    await customerSays(a, c, 'goal');
    expect([sent.length, await aiRows(c.chat)]).toEqual([1, [expect.anything()]]);
    expect(await runs(c.chat)).toMatchObject([{ status: 'active', current_node_key: 'ai' }]);
    await reply();
    expect(await runs(c.chat)).toMatchObject(ended);
    expect((await says(c, 'asha@example.test')).job).toBeUndefined();
    expect(sent).toHaveLength(2);
    c = await newCustomer(a, page);
    duringModel(reply);
    await customerSays(a, c, 'goal');
    expect(sent.slice(2).map((s) => s.text)).toEqual(['Asha here']);
    expect([await aiRows(c.chat), await runs(c.chat)]).toMatchObject([[], ended]);
  });

  describe('the away message', () => {
    beforeEach(closed);
    const off = () => setMessengerAi(a.context, false);

    it('goes once per closed period when nothing answered, not after a STOP and not while Messenger may not answer', async () => {
      await off();
      await customerSays(a, c, 'Hello?');
      await customerSays(a, c, 'Hello again?');
      expect(sent.map((m) => m.text)).toEqual(['We are closed.']);
      const d = await newCustomer(a, page);
      await customerSays(a, d, 'STOP');
      await customerSays(a, d, 'Hello?');
      vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '');
      const e = await newCustomer(a, page);
      await customerSays(a, e, 'Hello?');
      expect(sent).toHaveLength(1);
      messengerOn();
      const f = await newCustomer(a, page), m = await customerSays(a, f, 'menu');
      expect(sent.map((s) => s.text)).toEqual(['We are closed.', 'Name?']);
      expect(m.message).toBeTruthy();
    });

    it('waits for the AI, and goes only when it did not answer', async () => {
      const m = await says(c, 'Hello?');
      expect(sent).toEqual([]);
      await m.run();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).not.toBe('We are closed.');
      // The Page's agent is turned off while the answer waits; and a Page without an agent waits for nothing.
      await bind(ben, page);
      const d = await newCustomer(a, page), waiting = await says(d, 'Hello?');
      await updateAgent(a.context, ben, { enabled: false });
      try { await waiting.run(); } finally { await updateAgent(a.context, ben, { enabled: true }); }
      expect(sent.slice(1)).toEqual([{ text: 'We are closed.' }]);
      const e = await newCustomer(a, await newPage(a));
      expect((await says(e, 'Hello?')).job).toBeUndefined();
      expect(sent.slice(2)).toEqual([{ text: 'We are closed.' }]);
    });
  });

  it('resuming hands the chat back only where the AI answers this Page', async () => {
    const owner = a.users.owner.userId;
    const resume = async () => {
      await q('UPDATE conversations SET bot_paused=true,assigned_agent_id=$2 WHERE id=$1', [c.chat, owner]);
      await withTenant(a.context, (tx) => resumeFromInbox(a.accountId, { conversationId: c.chat, byUserId: owner }, tx));
      return (await q<{ who: string | null; paused: boolean }>('SELECT assigned_agent_id::text AS who,bot_paused AS paused FROM conversations WHERE id=$1', [c.chat]))[0];
    };
    expect(await resume()).toEqual({ who: null, paused: false });
    await setAccountAgent(a.context, { channel: 'messenger', account_id: page }, null);
    expect(await resume()).toEqual({ who: owner, paused: false });
    await bind(ana, page);
    await setMessengerAi(a.context, false);
    expect(await resume()).toEqual({ who: owner, paused: false });
    await setMessengerAi(a.context, true);
    vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '');
    expect(await resume()).toEqual({ who: owner, paused: false });
  });

  describe('who answers where', () => {
    it('both switches are the admin\'s own: a Page turns nothing else on, everything is audited, members only read', async () => {
      await setMessengerAi(a.context, false);
      const page2 = await newPage(a);
      let view = await getAiChannels(a.users.agent.context);
      expect(view.messenger).toEqual({ available: true, on: false });
      expect(view.accounts.filter((x) => x.channel === 'messenger').map((x) => x.id)).toEqual(expect.arrayContaining([page, page2]));
      expect(JSON.stringify(view)).not.toContain('token');
      view = await bind(ben, page2);
      expect(view.messenger).toEqual({ available: true, on: false });
      expect(view.bindings.filter((x) => x.enabled && [page, page2].includes(x.account_id)).map((x) => [x.agent_id, x.account_id]).sort()).toEqual([[ana, page], [ben, page2]].sort());
      expect((await setMessengerAi(a.context, true)).messenger).toEqual({ available: true, on: true });
      expect((await setAgentAccount(a.context, ana, { channel: 'messenger', account_id: page2 }, true)).bindings.filter((x) => x.account_id === page2 && x.enabled)).toHaveLength(2);
      // The last Page goes off: the workspace's switch stays.
      expect((await setAccountAgent(a.context, { channel: 'messenger', account_id: page }, null)).messenger?.on).toBe(true);
      const actions = (await q<{ action: string }>("SELECT action FROM audit_logs WHERE account_id=$1 AND (action='ai.messenger_toggled' OR metadata->>'account_row_id'=$2) ORDER BY created_at DESC LIMIT 5", [a.accountId, page2])).map((r) => r.action);
      expect(new Set(actions)).toEqual(new Set(['ai.messenger_toggled', 'ai.agent_accounts_updated']));
      for (const act of [() => setMessengerAi(a.users.agent.context, false), () => setAccountAgent(a.users.agent.context, { channel: 'messenger', account_id: page }, ana)])
        await expect(act()).rejects.toMatchObject({ code: 'forbidden' });
    });

    it("another workspace's Page or agent is refused in a choice, and never answers", async () => {
      const pageB = await newPage(b), agentB = await newAgent(b, 'Bea');
      await expect(setAccountAgent(a.context, { channel: 'messenger', account_id: pageB }, ana)).rejects.toMatchObject({ code: 'not_found' });
      await expect(setAccountAgent(a.context, { channel: 'messenger', account_id: page }, agentB)).rejects.toMatchObject({ code: 'not_found' });
      await expect(setAccountAgent(a.context, { channel: 'messenger', account_id: randomUUID() }, ana)).rejects.toMatchObject({ code: 'not_found' });
      const insert = (agent: string, target: string) => q("INSERT INTO ai_agent_account_bindings(account_id,agent_id,channel,messenger_page_id,enabled) VALUES($1,$2,'messenger',$3,true)", [a.accountId, agent, target])
        .then(() => 'ok', (error: { code?: string }) => error.code);
      expect([await insert(ana, pageB), await insert(agentB, page)]).toEqual(['23503', '23503']);
      // The job of A's chat cannot answer in B's.
      const d = await newCustomer(b, pageB), m = await says(c, 'Hello?');
      await handleAutoReplyBurstJob(a.accountId, { ...m.job, conversationId: d.chat, contactId: d.contact });
      expect([sent.length, chats().length]).toEqual([0, 0]);
    });

    it('a disconnected Page or a plan without Messenger cannot be turned on', async () => {
      const gone = await newPage(a);
      await q("UPDATE messenger_pages SET status='disconnected',page_token_enc=NULL WHERE id=$1", [gone]);
      await expect(bind(ana, gone)).rejects.toMatchObject({ code: 'account_disconnected' });
      await setMessengerAi(a.context, false);
      await setPlan(a.accountId, false);
      await expect(setMessengerAi(a.context, true)).rejects.toMatchObject({ code: 'plan_limit' });
      await expect(bind(ana, page)).rejects.toMatchObject({ code: 'plan_limit' });
      expect((await getAiChannels(a.context)).messenger).toEqual({ available: false, on: false });
    });

    it('saving an agent keeps its Messenger; with the server switch off nothing of Messenger is shown', async () => {
      expect((await updateAgent(a.context, ben, { channels: ['instagram'] })).channels).toEqual(['instagram', 'messenger']);
      vi.stubEnv('MESSENGER_AUTOMATION_ENABLED', '');
      const view = await getAiChannels(a.context);
      expect(view).not.toHaveProperty('messenger');
      expect(view.accounts.some((x) => x.channel === 'messenger') || view.agents.some((x) => x.channels.includes('messenger')) || view.bindings.some((x) => x.account_id === page)).toBe(false);
      await expect(setMessengerAi(a.context, true)).rejects.toMatchObject({ code: 'invalid_input' });
    });
  });
});
