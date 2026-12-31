// v1.1-i on PostgreSQL: how much an opt-out stops (consent_settings.opt_out_blocks). Meta is never called (fetch is
// stubbed). The default, and the switch off, behave as before; a stronger choice refuses before anything is sent, the
// intent ends 'failed' (never 'unknown', so never "needs review"), and the job does not retry.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_AUTO_REPLY_BURST_JOB, handleAutoReplyBurstJob } from '@/lib/ai/auto-reply';
import { createFakeTransport, fakeCalls, resetFakeCalls, setAiTransportForTests } from '@/lib/ai/providers/fake';
import { handleFlowTimer, startFlowById } from '@/lib/flows/engine';
import { endRun } from '@/lib/flows/engine/control';
import { databaseAdmin } from '@/lib/flows/admin-client';
import * as engine from '@/lib/automations/meta-send';
import { sendOrderConfirmation } from '@/lib/commerce/order-confirmation';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withJobScope } from '@/lib/jobs/scope';
import { sendAwayMessage } from '@/lib/inbox/away-message';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture } from '@/test/tenancy/fixtures';
import { automatedSendStopReason } from '@/lib/whatsapp/bot-pause';
import { encrypt } from '@/lib/whatsapp/encryption';
import { processInboundActions } from '@/lib/whatsapp/inbound-actions';
import type { MessageActionsPayload } from '@/lib/whatsapp/ingest';
import { automatedConsentRefusal, marketingOptedOut } from './send-suppression';

const databases = fixtureDatabaseUrls();
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const meta = vi.fn();
let a: TenantFixture, b: TenantFixture, number = '', n = 0;
interface Chat { contact: string; conversation: string }
async function chat(optedOut = true): Promise<Chat> {
  const [{ id: contact }] = await q<{ id: string }>('INSERT INTO contacts(account_id,user_id,phone,name,opted_out_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
    [a.accountId, a.users.owner.userId, `9170${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`, 'Gate', optedOut ? new Date() : null]);
  const [{ id: conversation }] = await q<{ id: string }>('INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id) VALUES($1,$2,$3,$4) RETURNING id',
    [a.accountId, a.users.owner.userId, contact, number]);
  return { contact, conversation };
}
async function inbound(c: Chat, text: string): Promise<MessageActionsPayload> {
  const metaMessageId = `wamid.${randomUUID()}`;
  const [{ id }] = await q<{ id: string }>(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id)
    VALUES($1,$2,'customer','text',$3,$4) RETURNING id`, [a.accountId, c.conversation, text, metaMessageId]);
  return { kind: 'message', accountId: a.accountId, userId: a.users.owner.userId, conversationId: c.conversation, contactId: c.contact, messageId: id, metaMessageId,
    interactiveReplyId: null, contentType: 'text', contentText: text, wasContactCreated: false, wasConversationCreated: false, isFirstInboundMessage: false };
}
const strength = (blocks: string, extra: Record<string, unknown> = {}) => {
  const all = { opt_out_blocks: blocks, ...extra }, names = Object.keys(all);
  return q(`INSERT INTO consent_settings(account_id,${names.join(',')}) VALUES($1,${names.map((_, i) => `$${i + 2}`).join(',')})
    ON CONFLICT(account_id) DO UPDATE SET ${names.map((c) => `${c}=EXCLUDED.${c}`).join(',')}`, [a.accountId, ...Object.values(all)]);
};
// As the worker runs them: inside the job's workspace scope.
const inJob = <T>(work: () => Promise<T>) => withJobScope({ accountId: a.accountId, role: 'owner' }, work);
const engineSendText = (args: Parameters<typeof engine.engineSendText>[0]) => inJob(() => engine.engineSendText(args));
const engineSendTemplate = (args: Parameters<typeof engine.engineSendTemplate>[0]) => inJob(() => engine.engineSendTemplate(args));
const base = (c: Chat) => ({ accountId: a.accountId, userId: a.users.owner.userId, conversationId: c.conversation, contactId: c.contact });
const intents = (like: string) => q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [a.accountId, like]);

describe.skipIf(!databases)('opt-out strength on PostgreSQL (v1.1-i)', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'consent-gate' }));
    const digits = `63${Date.now()}`;
    number = (await q<{ id: string }>(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status,display_name,waba_id,is_default)
      VALUES($1,$2,$3,$4,'connected','Line',$5,false) RETURNING id`, [a.accountId, a.users.owner.userId, digits, encrypt('test-only-token'), `waba-${digits}`]))[0].id;
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text,waba_id)
      VALUES($1,$2,'order_note','en_US','Utility','APPROVED','Your order is confirmed.',$3)`, [a.accountId, a.users.owner.userId, `waba-${digits}`]);
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone,working_hours,away_message_enabled,away_message) VALUES($1,'UTC','{"mon":[{"start":"00:00","end":"00:01"}]}'::jsonb,true,'We are away.')
      ON CONFLICT(account_id) DO UPDATE SET timezone='UTC', working_hours='{"mon":[{"start":"00:00","end":"00:01"}]}'::jsonb, away_message_enabled=true, away_message='We are away.'`, [a.accountId]);
  });
  beforeEach(async () => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', 'true');
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    meta.mockReset();
    meta.mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: `wamid.out.${randomUUID()}` }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', meta);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await q('DELETE FROM consent_settings WHERE account_id=$1', [a.accountId]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [a.accountId]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  });

  const refusals = async (c: Chat) => [
    await automatedConsentRefusal(a.accountId, { conversationId: c.conversation }, 'automated'),
    await automatedConsentRefusal(a.accountId, { contactId: c.contact }, 'utility'),
  ];

  it('reads nothing while the switch is off', async () => {
    const c = await chat();
    await strength('all_automated');
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    const spy = vi.spyOn(getWorkerPrisma(), '$transaction');
    expect(await refusals(c)).toEqual([null, null]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('marketing opt-out is read with the switch off too, and only in its own workspace', async () => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    const c = await chat();
    expect(await marketingOptedOut(a.accountId, c.contact)).toBe(true);
    expect(await marketingOptedOut(b.accountId, c.contact)).toBe(false);
    expect(await marketingOptedOut(a.accountId, (await chat(false)).contact)).toBe(false);
  });

  it('a MARKETING template from the shared sender never reaches an opted-out contact, with the switch off', async () => {
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'offer','en_US','Marketing','APPROVED','Big sale.')`, [a.accountId, a.users.owner.userId]);
    const send = (c: Chat) => engineSendTemplate({ ...base(c), templateName: 'offer', language: 'en_US', params: [] });
    await expect(send(await chat())).rejects.toMatchObject({ name: 'ConsentSuppressedError' });
    expect(meta).not.toHaveBeenCalled();
    await send(await chat(false));
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('refuses by the workspace choice, only an opted-out contact, only on WhatsApp, only in its own workspace', async () => {
    const c = await chat();
    expect(await refusals(c)).toEqual([null, null]);
    for (const [blocks, expected] of [
      ['marketing', [null, null]], ['marketing_and_utility', [null, 'Contact opted out']], ['all_automated', ['Contact opted out', 'Contact opted out']],
    ] as const) {
      await strength(blocks);
      expect(await refusals(c), blocks).toEqual(expected);
    }
    expect(await refusals(await chat(false))).toEqual([null, null]);
    expect(await automatedConsentRefusal(b.accountId, { conversationId: c.conversation }, 'automated')).toBeNull();
    expect(await automatedSendStopReason(a.accountId, c.conversation)).toBe('opted_out');
  });

  it('never refuses an Instagram conversation', async () => {
    await strength('all_automated');
    const c = await chat();
    const [{ id: account }] = await q<{ id: string }>(`INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id)
      VALUES($1,$2,'shop','test-only',$3,$4) RETURNING id`, [a.accountId, `18${Date.now()}`, ['instagram_business_basic'], a.users.owner.userId]);
    const [{ id }] = await q<{ id: string }>(`INSERT INTO conversations(account_id,user_id,contact_id,channel,instagram_account_id) VALUES($1,$2,$3,'instagram',$4) RETURNING id`,
      [a.accountId, a.users.owner.userId, c.contact, account]);
    expect(await automatedConsentRefusal(a.accountId, { conversationId: id }, 'automated')).toBeNull();
  });

  it('marketing (the default): automated text, templates and service text go out as before', async () => {
    const c = await chat();
    await inbound(c, 'hello');
    await engineSendText({ ...base(c), text: 'Automated' });
    await engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(2);
  });

  it('marketing_and_utility: a template is refused even as a service message; text still goes', async () => {
    await strength('marketing_and_utility');
    const c = await chat();
    await inbound(c, 'hello');
    for (const serviceMessage of [true, undefined] as const)
      await expect(engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage }))
        .rejects.toMatchObject({ name: 'ConsentSuppressedError' });
    expect(meta).not.toHaveBeenCalled();
    await engineSendText({ ...base(c), text: 'Automated' });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it('an order confirmation template ends as opted_out with a failed intent', async () => {
    await strength('marketing_and_utility');
    await q(`INSERT INTO order_settings(account_id,confirmation_mode,template_name,template_language) VALUES($1,'template','order_note','en_US')
      ON CONFLICT(account_id) DO UPDATE SET confirmation_mode='template', template_name='order_note', template_language='en_US'`, [a.accountId]);
    const c = await chat(), order = { order_id: randomUUID(), order_number: 1, currency: 'INR', total: 0, items: [] };
    const run = () => sendOrderConfirmation({ ...base(c), order: order as unknown as Parameters<typeof sendOrderConfirmation>[0]['order'] });
    expect(await run()).toBe('opted_out');
    expect(await intents(`%order_confirm:${order.order_id}`)).toEqual([{ status: 'failed' }]);
    expect(meta).not.toHaveBeenCalled();
  });

  it('all_automated: the away message is not sent and the inbound job completes; service text still goes', async () => {
    await strength('all_automated');
    const c = await chat(), job = await inbound(c, 'hello');
    expect(await inJob(() => sendAwayMessage({ ...base(c), messageId: job.messageId }))).toBe('opted_out');
    expect(await intents(`%away:${c.conversation}:%`)).toEqual([{ status: 'failed' }]);
    await processInboundActions(await inbound(await chat(), 'hello'));
    expect(meta).not.toHaveBeenCalled();
    await engineSendText({ ...base(c), text: 'Service', serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(1);
  });

  describe('all_automated stops the work before it starts', () => {
    type Node = [key: string, type: string, config: Record<string, unknown>];
    async function flow(keyword: string, nodes: Node[]): Promise<string> {
      const [{ id }] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
        VALUES($1,$2,$3,'active','keyword',$4,'start') RETURNING id`, [a.accountId, a.users.owner.userId, keyword, { keywords: [keyword], match_type: 'exact' }]);
      for (const [key, type, config] of [['start', 'start', { next_node_key: nodes[0][0] }] as Node, ...nodes])
        await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, id, key, type, config]);
      return id;
    }
    const say = (keyword: string) => flow(keyword, [['hi', 'send_message', { text: 'Hello', next_node_key: 'done' }], ['done', 'end', {}]]);
    const runs = (c: Chat) => q('SELECT status, end_reason FROM flow_runs WHERE contact_id=$1 ORDER BY started_at', [c.contact]);
    const alerts = () => q("SELECT type FROM notifications WHERE account_id=$1 AND type IN ('flow_failed','automation_failed')", [a.accountId]);
    const paused = async (c: Chat) => (await q('SELECT bot_paused FROM conversations WHERE id=$1', [c.conversation]))[0].bot_paused;
    const waitingRun = async (flowId: string, c: Chat) => (await q<{ id: string }>(`INSERT INTO flow_runs(account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until)
      VALUES($1,$2,$3,$4,$5,'active','hi',1,now()) RETURNING id`, [a.accountId, flowId, a.users.owner.userId, c.contact, c.conversation]))[0].id;

    it('a flow: no run, no alert, the bot is not paused; after START it runs', async () => {
      await strength('all_automated');
      const id = await say('flowhello'), c = await chat();
      await processInboundActions(await inbound(c, 'flowhello'));
      const message = { kind: 'text' as const, text: '', meta_message_id: `start.${randomUUID()}` };
      expect((await inJob(() => startFlowById({ ...base(c), flowId: id, entryLimit: true, message }))).outcome).toBe('unavailable');
      expect(await runs(c)).toEqual([]);
      expect([await paused(c), await alerts(), meta.mock.calls.length]).toEqual([false, [], 0]);
      await q('UPDATE contacts SET opted_out_at=NULL WHERE id=$1', [c.contact]);
      await processInboundActions(await inbound(c, 'flowhello'));
      expect(await runs(c)).toEqual([{ status: 'completed', end_reason: expect.any(String) }]);
      expect(meta).toHaveBeenCalledTimes(1);
    });

    it('a run that was already waiting ends quietly: on the next message, on its timer, and when a send was refused', async () => {
      await strength('all_automated');
      const id = await say('waiting');
      const onMessage = await chat(), onTimer = await chat(), onSend = await chat();
      await waitingRun(id, onMessage);
      await processInboundActions(await inbound(onMessage, 'hello'));
      const timer = await waitingRun(id, onTimer);
      await inJob(() => handleFlowTimer({ accountId: a.accountId, runId: timer, nodeKey: 'hi', seq: 1, kind: 'delay' }));
      for (const c of [onMessage, onTimer]) expect(await runs(c)).toEqual([{ status: 'cancelled', end_reason: 'contact_opted_out' }]);
      // A STOP between the checks and the send: the run failed, but nobody is alerted and the bot stays on.
      const failed = await waitingRun(id, onSend);
      await inbound(onSend, 'hello');
      await inJob(() => endRun(databaseAdmin({ accountId: a.accountId, role: 'owner' }), failed, 'failed', 'send_text_failed'));
      for (const c of [onMessage, onTimer, onSend]) expect(await paused(c)).toBe(false);
      expect(await alerts()).toEqual([]);
      expect(meta).not.toHaveBeenCalled();
    });

    it('a rule: logged as skipped, no intent, no alert; its other steps before the message still run', async () => {
      await strength('all_automated');
      const [{ id: tag }] = await q<{ id: string }>("INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,'Asked') RETURNING id", [a.accountId, a.users.owner.userId]);
      const [{ id: rule }] = await q<{ id: string }>(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active,channel)
        VALUES($1,$2,'Rule','keyword_match',$3,true,'whatsapp') RETURNING id`, [a.accountId, a.users.owner.userId, { keywords: ['rulehello'], match_type: 'exact' }]);
      await q(`INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,'add_tag',$3,0),($1,$2,'send_message',$4,1)`,
        [a.accountId, rule, { tag_id: tag }, { text: 'Hello' }]);
      const c = await chat();
      await processInboundActions(await inbound(c, 'rulehello'));
      const [log] = await q<{ status: string; error_message: string; steps_executed: { status: string; detail: string }[] }>('SELECT * FROM automation_logs WHERE automation_id=$1', [rule]);
      expect(log).toMatchObject({ status: 'partial', error_message: 'contact_opted_out' });
      expect(log.steps_executed.map((s) => s.status)).toEqual(['success', 'skipped']);
      expect(await q('SELECT 1 FROM contact_tags WHERE contact_id=$1', [c.contact])).toHaveLength(1);
      expect([await intents('%'), await alerts(), meta.mock.calls.length]).toEqual([expect.not.arrayContaining([{ status: 'unknown' }]), [], 0]);
      await q('UPDATE automations SET is_active=false WHERE id=$1', [rule]);
    });

    it('an AI reply: no model call, nothing sent, no hand-off, and the job completes; someone not opted out is answered', async () => {
      await strength('all_automated');
      vi.stubEnv('GEMINI_API_KEY', 'test-only-gemini-key');
      setAiTransportForTests(createFakeTransport());
      resetFakeCalls();
      try {
        await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
          SELECT $1::uuid, p.id, v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id='pro'
          ON CONFLICT(account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, plan_version_id=EXCLUDED.plan_version_id`, [a.accountId]);
        await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
        await q(`INSERT INTO ai_configs(account_id,provider,model,system_prompt,is_active,auto_reply_enabled,instagram_auto_reply_enabled,created_by)
          VALUES($1,'gemini','gemini-test','Answer about the shop.',true,true,false,$2)`, [a.accountId, a.users.owner.userId]);
        await q(`INSERT INTO ai_agents(account_id,name,role,instructions,channels,enabled,created_by)
          VALUES($1,'Ana','general','Answer about the shop.',ARRAY['whatsapp'],true,$2)`, [a.accountId, a.users.owner.userId]);
        const answer = async (c: Chat) => {
          const job = await inbound(c, 'When do you open tomorrow?');
          await processInboundActions(job);
          const jobs = await q<{ payload: Record<string, unknown> }>("SELECT payload FROM jobs WHERE tenant_id=$1 AND type=$2 AND payload->>'messageId'=$3", [a.accountId, AI_AUTO_REPLY_BURST_JOB, job.messageId]);
          for (const { payload } of jobs) await handleAutoReplyBurstJob(a.accountId, payload);
        };
        const out = await chat();
        await answer(out);
        expect(fakeCalls()).toHaveLength(0);
        expect(meta).not.toHaveBeenCalled();
        expect(await paused(out)).toBe(false);
        await answer(await chat(false));
        expect(fakeCalls().length).toBeGreaterThan(0);
        expect(meta).toHaveBeenCalled();
      } finally {
        setAiTransportForTests(null);
        await q('DELETE FROM ai_configs WHERE account_id=$1', [a.accountId]);
      }
    });
  });

  it('"Ask for consent": a tap on the question is saved and confirmed; without one the run ends and confirms nothing', async () => {
    const c = await chat(), nodes: [string, string, Record<string, unknown>][] = [
      ['start', 'start', { next_node_key: 'ask' }],
      ['ask', 'send_buttons', { text: 'May we write to you?', buttons: [{ reply_id: 'yes', title: 'Yes', next_node_key: 'record' }] }],
      ['record', 'actions', { actions: [{ type: 'set_channel_consent', channel: 'whatsapp', state: 'opted_in' }], next_node_key: 'confirmed' }],
      ['confirmed', 'send_message', { text: 'We saved your choice.', next_node_key: 'done' }], ['done', 'end', {}]];
    const [{ id }] = await q<{ id: string }>(`INSERT INTO flows(account_id,user_id,name,status,trigger_type,trigger_config,entry_node_id)
      VALUES($1,$2,'Consent','active','keyword',$3,'start') RETURNING id`, [a.accountId, a.users.owner.userId, { keywords: ['askconsent'], match_type: 'exact' }]);
    for (const [key, type, config] of nodes) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, id, key, type, config]);
    const tap = async (parent: string | null) => {
      const job = await inbound(c, 'Yes');
      await q("UPDATE messages SET content_type='interactive', interactive_reply_id='yes', reply_to_message_id=$2 WHERE id=$1", [job.messageId, parent]);
      await processInboundActions({ ...job, contentType: 'interactive', interactiveReplyId: 'yes' });
    };
    const said = async () => (await q<{ content_text: string }>("SELECT content_text FROM messages WHERE conversation_id=$1 AND sender_type='bot'", [c.conversation])).filter((m) => m.content_text === 'We saved your choice.').length;
    const last = async () => (await q('SELECT status, end_reason FROM flow_runs WHERE contact_id=$1 ORDER BY started_at DESC LIMIT 1', [c.contact]))[0];
    await processInboundActions(await inbound(c, 'askconsent'));
    await tap(null);
    expect(await last()).toEqual({ status: 'cancelled', end_reason: 'consent_not_recorded' });
    expect(await said()).toBe(0);
    expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [c.contact]))[0].opted_out_at).not.toBeNull();
    await processInboundActions(await inbound(c, 'askconsent'));
    await tap((await q<{ id: string }>("SELECT id FROM messages WHERE conversation_id=$1 AND sender_type='bot' AND content_type='interactive' ORDER BY created_at DESC LIMIT 1", [c.conversation]))[0].id);
    expect(await last()).toMatchObject({ status: 'completed' });
    expect(await said()).toBe(1);
    expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [c.contact]))[0].opted_out_at).toBeNull();
  });

  it.each(['marketing', 'marketing_and_utility', 'all_automated'])('at %s a STOP still gets its confirmation, with and without the button', async (blocks) => {
    for (const resubscribe_button of [false, true]) {
      await strength(blocks, { opt_out_reply: 'You are unsubscribed.', resubscribe_button });
      const c = await chat(false), job = await inbound(c, 'STOP');
      await processInboundActions(job);
      expect((await q('SELECT opted_out_at FROM contacts WHERE id=$1', [c.contact]))[0].opted_out_at).not.toBeNull();
      expect(await intents(`%consent:${job.messageId}:%`)).toEqual([{ status: 'accepted' }]);
    }
  });

  it('with the switch off a saved strength changes nothing', async () => {
    await strength('all_automated');
    vi.stubEnv('CONSENT_STATUS_V2_ENABLED', '');
    const c = await chat(), job = await inbound(c, 'hello');
    expect(await inJob(() => sendAwayMessage({ ...base(c), messageId: job.messageId }))).toBe('sent');
    await engineSendTemplate({ ...base(c), templateName: 'order_note', language: 'en_US', params: [], serviceMessage: true });
    expect(meta).toHaveBeenCalledTimes(2);
  });
});
