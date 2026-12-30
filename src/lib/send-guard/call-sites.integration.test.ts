// ie-a on PostgreSQL, where sequences, flows, rules and store-event rules send a template: a marketing one held at night
// has no outbound intent and goes out once when it wakes; over the limit it is skipped and the rest carries on; a utility
// one is never held; with the switch off nothing changes. Meta is the only fake. Campaigns: broadcast-core.send-guard.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ template: vi.fn(), text: vi.fn() }));
vi.mock('@/lib/automations/meta-send', async (load) => ({
  ...(await load<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: h.template, engineSendText: h.text,
}));
// Their own objects, so a test can make a check just before a rule's or flow's send fail.
vi.mock('@/lib/actions/send', async (load) => ({ ...(await load<typeof import('@/lib/actions/send')>()) }));
vi.mock('@/lib/whatsapp/forms/send', async (load) => ({ ...(await load<typeof import('@/lib/whatsapp/forms/send')>()) }));
vi.mock('@/lib/webhooks/deliver', async (load) => ({
  ...(await load<typeof import('@/lib/webhooks/deliver')>()), dispatchWebhookEvent: vi.fn(async () => {}),
}));

import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { handleCommerceEventJob, recordCommerceEvent } from '@/lib/commerce/event-rules';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { dispatchInboundToFlows, handleFlowTimer } from '@/lib/flows/engine';
import { handleFlowDateStart, handleFlowDateSweep } from '@/lib/flows/contact-event-start';
import { addCalendarDays } from '@/lib/flows/date-days-before';
import { handleJob } from '@/lib/jobs/handlers';
import * as actionSend from '@/lib/actions/send';
import * as formSend from '@/lib/whatsapp/forms/send';
import { withJobScope } from '@/lib/jobs/scope';
import { addMessage, createSequence } from '@/lib/sequences/store';
import { sequenceSubscriptions } from '@/lib/sequences/subscriptions';
import { runDueSequences } from '@/lib/sequences/worker';
import type { WhatsAppStep } from '@/lib/sequences/whatsapp';
import { WorkspaceSuspendedError } from '@/lib/billing/suspension';
import { BotRepliesPausedError } from '@/lib/whatsapp/bot-pause-error';
import { encrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
process.env.APP_URL ??= 'https://app.example.test';

const A = randomUUID(), user = randomUUID();
const asOwner: TenantContext = { accountId: A, userId: user, role: 'owner' };
const seed = String(Date.now()).slice(-7);
// Tomorrow in India: 22:00, and the 09:00 after it.
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const NIGHT = new Date(`${tomorrow}T16:30:00.000Z`);
const OPEN = new Date(NIGHT.getTime() + 11 * 3_600_000);
let db: pg.Client;
let phones = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const at = (time: Date) => { vi.useFakeTimers({ toFake: ['Date'], now: time }); };

type Person = { id: string; phone: string; conversation: string };
async function person(): Promise<Person> {
  const phone = `9198${seed}${phones++}`;
  const id = (await q("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id", [A, user, phone]))[0].id;
  const conversation = (await q(`INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status)
    VALUES($1,$2,$3,(SELECT id FROM whatsapp_config WHERE account_id=$1),'open') RETURNING id`, [A, user, id]))[0].id;
  return { id, phone, conversation };
}
const limit = (value: number | null) => q(`INSERT INTO send_guard_settings(account_id,weekly_marketing_limit) VALUES($1,$2)
  ON CONFLICT(account_id) DO UPDATE SET weekly_marketing_limit=EXCLUDED.weekly_marketing_limit`, [A, value]);
/** The person already had their one marketing message this week. */
const full = async (p: Person) => {
  await limit(1);
  await q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,$3,'campaign',$4)", [A, p.id, randomUUID(), NIGHT]);
};
const ledger = async (p: Person) => (await q('SELECT source FROM send_guard_ledger WHERE contact_id=$1', [p.id])).map((r) => r.source);
const intents = async (like: string) => (await q('SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2', [A, `${A}:${like}`])).map((r) => r.status);
const refusal = () => new MetaApiError('Refused', { httpStatus: 400, code: 131026 });

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('send guard at each automated send (ie-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Send guard','test-only-hash')", [user, `${user}@example.invalid`]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Send guard',$2)", [A, user]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [A, user]);
    await q(`INSERT INTO account_subscriptions(account_id,plan_id,plan_version_id)
      SELECT $1,'basic',(SELECT id FROM plan_versions WHERE plan_id='basic' AND version=1)`, [A]);
    await q(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,waba_id,access_token,status,is_default)
      VALUES($1,$2,$3,$4,$5,'connected',true)`, [A, user, `61${seed}`, `62${seed}`, encrypt('test-only-token')]);
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES
      ($1,$2,'promo','en','Marketing','APPROVED','Come back'), ($1,$2,'notice','en','Utility','APPROVED','Your order')`, [A, user]);
    await q(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,delay_minutes,variable_map) VALUES
      ($1,'woocommerce','order_paid',true,'promo','en',0,'{}'), ($1,'shopify','order_paid',true,'notice','en',0,'{}')`, [A]);
  });
  beforeEach(async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    let n = 0;
    h.template.mockReset().mockImplementation(async () => ({ whatsapp_message_id: `wamid.guard.${++n}` }));
    h.text.mockReset().mockResolvedValue({ whatsapp_message_id: 'wamid.text' });
    await limit(null);
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM outbound_intents WHERE account_id=$1', [A]);
      await q('DELETE FROM jobs WHERE tenant_id=$1', [A]);
      await q('DELETE FROM accounts WHERE id=$1', [A]);
      await q('DELETE FROM auth_users WHERE id=$1', [user]);
      await db.end();
    }
    await disconnectDatabases();
  });

  /** A run waiting on its template step at the test's time (call at() first): start -> offer -> (done). */
  const waiting = async (template: string, next: string | null = 'done') => {
    const p = await person(), flow = randomUUID(), run = randomUUID();
    await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,entry_node_id) VALUES($1,$2,$3,'Guard','active','manual','start')", [flow, A, user]);
    for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'offer' }], ['done', 'end', {}],
      ['offer', 'send_template', { template_name: template, language: 'en', ...(next ? { next_node_key: next } : {}) }]] as const)
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, flow, key, type, JSON.stringify(cfg)]);
    await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until,started_at,last_advanced_at)
      VALUES($1,$2,$3,$4,$5,$6,'active','offer',1,$7,$7,$7)`, [run, A, flow, user, p.id, p.conversation, new Date()]);
    const fire = (seq: number) => withJobScope({ accountId: A, role: 'owner' }, () =>
      handleFlowTimer({ accountId: A, runId: run, nodeKey: 'offer', seq, kind: 'delay' }));
    const row = async () => (await q('SELECT status,end_reason,current_node_key,transition_seq,delay_until FROM flow_runs WHERE id=$1', [run]))[0];
    const limits = async () => (await q("SELECT payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type='limit_reached'", [run])).map((e) => e.reason);
    return { p, run, fire, row, limits };
  };

  describe('sequences', () => {
    const subscribed = async (step: Partial<WhatsAppStep>) => {
      const p = await person();
      const sequence = await createSequence(asOwner, `Guard ${randomUUID().slice(0, 6)}`, 'whatsapp');
      await addMessage(asOwner, sequence.id, { kind: 'whatsapp', step: { text: null, media: null, template: null, ...step } });
      await sequenceSubscriptions.subscribe(A, p.id, sequence.id);
      const sends = () => q('SELECT status, reason FROM sequence_message_sends WHERE contact_id=$1', [p.id]);
      const state = async () => (await q('SELECT status, next_position, next_due_at, claimed_at FROM sequence_subscriptions WHERE contact_id=$1', [p.id]))[0];
      return { p, sends, state };
    };
    const promo = { template: { name: 'promo', language: 'en', params: [] } };

    it('moves a due marketing template to the opening time, then sends it once', async () => {
      await limit(1);
      const { p, sends, state } = await subscribed(promo);
      await runDueSequences(A, NIGHT);
      expect(await state()).toEqual({ status: 'active', next_position: 0, next_due_at: OPEN, claimed_at: null });
      expect(await sends()).toEqual([]);
      expect(await ledger(p)).toEqual([]);
      expect(h.template).not.toHaveBeenCalled();
      expect(await runDueSequences(A, new Date(OPEN.getTime() - 1000))).toBe(0);
      await runDueSequences(A, OPEN);
      await runDueSequences(A, OPEN);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await sends()).toEqual([{ status: 'sent', reason: null }]);
      expect(await ledger(p)).toEqual(['sequence']);
    });

    it('skips over the limit and moves on', async () => {
      const { p, sends, state } = await subscribed(promo);
      await full(p);
      await runDueSequences(A, OPEN);
      expect(await sends()).toEqual([{ status: 'skipped', reason: 'marketing_limit' }]);
      expect(await state()).toMatchObject({ status: 'active', next_position: 1, claimed_at: null });
      expect(h.template).not.toHaveBeenCalled();
    });

    it('frees the slot of a refused template and keeps the slot of an unclear one', async () => {
      await limit(1);
      const refused = await subscribed(promo);
      h.template.mockRejectedValueOnce(refusal());
      await runDueSequences(A, OPEN);
      expect(await refused.sends()).toEqual([{ status: 'failed', reason: 'provider_rejected' }]);
      expect(await ledger(refused.p)).toEqual([]);
      const unclear = await subscribed(promo);
      h.template.mockRejectedValueOnce(new Error('socket hang up'));
      await runDueSequences(A, OPEN);
      expect(await unclear.sends()).toEqual([{ status: 'failed', reason: 'outcome_unknown' }]);
      expect(await ledger(unclear.p)).toEqual(['sequence']);
    });

    it('frees the slot when a person took the chat over just before the send', async () => {
      await limit(1);
      const { p, sends } = await subscribed(promo);
      h.template.mockRejectedValueOnce(new BotRepliesPausedError());
      await runDueSequences(A, OPEN);
      expect(await sends()).toEqual([{ status: 'failed', reason: 'outcome_unknown' }]);
      expect(await ledger(p)).toEqual([]);
    });

    it('frees the slot of a step that ends without a send', async () => {
      await limit(1);
      const { p, sends, state } = await subscribed(promo);
      await runDueSequences(A, OPEN);
      expect(await ledger(p)).toEqual(['sequence']);
      // As if the worker had died before the send, on its last attempt: no intent exists.
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%sequence%'", [A]);
      await q("UPDATE sequence_message_sends SET status='starting', attempts=99, channel_message_id=NULL WHERE contact_id=$1", [p.id]);
      await q("UPDATE sequence_subscriptions SET status='sending', next_position=0, claimed_at=$2 WHERE contact_id=$1", [p.id, new Date(OPEN.getTime() - 86_400_000)]);
      await runDueSequences(A, OPEN);
      expect(await sends()).toEqual([{ status: 'failed', reason: 'start_failed' }]);
      expect(await state()).toMatchObject({ next_position: 1 });
      expect(await ledger(p)).toEqual([]);
      expect(h.template).toHaveBeenCalledOnce();
    });

    it('sends a text inside the open chat at night, and everything with the switch off', async () => {
      const text = await subscribed({ text: 'Hi' });
      await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,created_at)
        VALUES($1,$2,'customer','text','hi',$3,'delivered',$4)`, [A, text.p.conversation, `wamid.in.${randomUUID()}`, new Date(NIGHT.getTime() - 3_600_000)]);
      await runDueSequences(A, NIGHT);
      expect(h.text).toHaveBeenCalledOnce();
      vi.stubEnv('SEND_GUARD_ENABLED', '');
      const off = await subscribed(promo);
      await full(off.p);
      await runDueSequences(A, NIGHT);
      expect(await off.sends()).toEqual([{ status: 'sent', reason: null }]);
      expect(await ledger(off.p)).toEqual(['campaign']);
    });
  });

  describe('flows', () => {
    it('waits on the template step at night, then sends it once', async () => {
      await limit(1);
      at(NIGHT);
      const f = await waiting('promo');
      expect(await f.fire(1)).toBe('fired');
      expect(h.template).not.toHaveBeenCalled();
      expect(await intents(`flow:${f.run}:%`)).toEqual([]);
      expect(await ledger(f.p)).toEqual([]);
      expect(await f.limits()).toEqual(['quiet_hours']);
      const held = await f.row();
      expect(held).toMatchObject({ status: 'active', current_node_key: 'offer', delay_until: OPEN });
      expect(await q("SELECT payload->'seq' AS seq, run_at FROM jobs WHERE type='flow.timer' AND payload->>'runId'=$1", [f.run])).toEqual([{ seq: held.transition_seq, run_at: OPEN }]);
      at(OPEN);
      expect(await f.fire(held.transition_seq)).toBe('fired');
      expect(await f.fire(held.transition_seq)).toBe('stale');
      expect(h.template).toHaveBeenCalledOnce();
      expect(await intents(`flow:${f.run}:%`)).toEqual(['accepted']);
      expect(await ledger(f.p)).toEqual(['flow']);
      expect(await f.row()).toMatchObject({ status: 'completed' });
    });

    it('holds the template of a date flow that starts days before the date, then sends it once (backlog 73)', async () => {
      vi.stubEnv('AUTOMATION_RULES_INTO_FLOWS_ENABLED', 'true');
      vi.stubEnv('FLOW_DATE_DAYS_BEFORE_ENABLED', 'true');
      at(NIGHT);
      const p = await person(), flow = randomUUID();
      const field = (await q("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,'Birthday','date') RETURNING id", [A, user]))[0].id;
      await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [A, p.id, field, addCalendarDays(tomorrow, 7)]);
      const cfg = { field_id: field, days_before: 7 };
      const nodes = [{ node_key: 'start', node_type: 'start', config: { next_node_key: 'offer' } },
        { node_key: 'offer', node_type: 'send_template', config: { template_name: 'promo', language: 'en', next_node_key: 'done' } },
        { node_key: 'done', node_type: 'end', config: {} }];
      await q("INSERT INTO flows(id,account_id,user_id,name,trigger_type,trigger_config,entry_node_id,channel_scope) VALUES($1,$2,$3,'Before','contact_date',$4,'start','whatsapp')", [flow, A, user, cfg]);
      const version = (await q(`INSERT INTO flow_versions(account_id,flow_id,version,trigger_type,trigger_config,entry_node_id,fallback_policy,channel_scope,nodes,published_by)
        VALUES($1,$2,1,'contact_date',$3,'start','{}'::jsonb,'whatsapp',$4,$5) RETURNING id`, [A, flow, cfg, JSON.stringify(nodes), user]))[0].id;
      await q("UPDATE flows SET status='active', published_version_id=$1 WHERE id=$2", [version, flow]);
      expect(await handleFlowDateSweep(A, NIGHT)).toBe(1);
      const [{ payload }] = await q("SELECT payload FROM jobs WHERE type='flow.date_start' AND tenant_id=$1", [A]);
      const start = () => withJobScope({ accountId: A, role: 'owner' }, () => handleFlowDateStart(A, payload));
      expect(await start()).toBe('started');
      expect(await start()).toBe('duplicate');
      expect(h.template).not.toHaveBeenCalled();
      const [held] = await q('SELECT id, status, current_node_key, transition_seq, delay_until FROM flow_runs WHERE flow_id=$1', [flow]);
      expect(held).toMatchObject({ status: 'active', current_node_key: 'offer', delay_until: OPEN });
      at(OPEN);
      const fire = () => withJobScope({ accountId: A, role: 'owner' }, () =>
        handleFlowTimer({ accountId: A, runId: held.id, nodeKey: 'offer', seq: held.transition_seq, kind: 'delay' }));
      expect(await fire()).toBe('fired');
      expect(await fire()).toBe('stale');
      expect(h.template).toHaveBeenCalledOnce();
    });

    it('does not swallow what the customer writes while the template waits', async () => {
      at(NIGHT);
      const f = await waiting('promo');
      await f.fire(1);
      const held = await f.row();
      const answer = await withJobScope({ accountId: A, role: 'owner' }, () => dispatchInboundToFlows({
        accountId: A, userId: user, contactId: f.p.id, conversationId: f.p.conversation, isFirstInboundMessage: false,
        message: { kind: 'text', text: 'Are you open?', meta_message_id: `wamid.${randomUUID()}` },
      }));
      expect(answer).toMatchObject({ consumed: false, flow_run_id: f.run });
      expect(await f.row()).toEqual(held);
      at(OPEN);
      await f.fire(held.transition_seq);
      await f.fire(held.transition_seq);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await f.row()).toMatchObject({ status: 'completed' });
    });

    it('answers a customer who just wrote, at night and over the limit, without counting it', async () => {
      at(NIGHT);
      const wrote = async (minutes: number) => {
        const f = await waiting('promo');
        await full(f.p);
        await q(`INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status,created_at)
          VALUES($1,$2,'customer','text','offer',$3,'delivered',$4)`, [A, f.p.conversation, `wamid.in.${randomUUID()}`, new Date(NIGHT.getTime() - minutes * 60_000)]);
        await f.fire(1);
        return f;
      };
      const reply = await wrote(14);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await reply.row()).toMatchObject({ status: 'completed' });
      expect(await ledger(reply.p)).toEqual(['campaign']);
      const later = await wrote(16);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await later.limits()).toEqual(['quiet_hours']);
    });

    it('a worker that died after the send runs the step again at night: answered by its own intent, never sent twice', async () => {
      at(new Date(NIGHT.getTime() - 2 * 3_600_000));
      const f = await waiting('promo');
      await f.fire(1);
      expect(h.template).toHaveBeenCalledOnce();
      await q("UPDATE flow_runs SET status='active',current_node_key='offer',transition_seq=2,delay_until=NULL,ended_at=NULL,end_reason=NULL WHERE id=$1", [f.run]);
      at(NIGHT);
      expect(await f.fire(1)).toBe('fired');
      expect(await f.limits()).toEqual([]);
      expect(await f.row()).toMatchObject({ status: 'completed' });
      expect(h.template).toHaveBeenCalledOnce();
      expect(await intents(`flow:${f.run}:%`)).toEqual(['accepted']);
    });

    it('goes past the step over the limit, and ends without a next step', async () => {
      at(OPEN);
      const more = await waiting('promo'), last = await waiting('promo', null);
      for (const f of [more, last]) { await full(f.p); await f.fire(1); }
      expect(h.template).not.toHaveBeenCalled();
      expect(await more.row()).toMatchObject({ status: 'completed', end_reason: 'end_node' });
      expect(await last.row()).toMatchObject({ status: 'completed', end_reason: 'marketing_limit' });
      expect(await last.limits()).toEqual(['marketing_limit']);
      expect(await intents(`flow:${last.run}:%`)).toEqual([]);
    });

    it('sends a utility template at night, and marketing with the switch off', async () => {
      at(NIGHT);
      await (await waiting('notice')).fire(1);
      expect(h.template).toHaveBeenCalledTimes(1);
      vi.stubEnv('SEND_GUARD_ENABLED', '');
      await (await waiting('promo')).fire(1);
      expect(h.template).toHaveBeenCalledTimes(2);
    });

    it('frees the slot when Meta refuses and keeps it when the outcome is unclear', async () => {
      await limit(1);
      at(OPEN);
      const refused = await waiting('promo'), unclear = await waiting('promo');
      h.template.mockRejectedValueOnce(refusal());
      await refused.fire(1);
      expect(await ledger(refused.p)).toEqual([]);
      h.template.mockRejectedValueOnce(new Error('socket hang up'));
      await unclear.fire(1);
      expect(await ledger(unclear.p)).toEqual(['flow']);
      expect(await intents(`flow:${unclear.run}:%`)).toEqual(['unknown']);
    });
  });

  describe('flows stopped before Meta', () => {
    it.each([['a paused chat', () => new BotRepliesPausedError()], ['a suspended workspace', () => new WorkspaceSuspendedError()]])('%s frees the slot; the intent still waits for review', async (_name, error) => {
      await limit(1);
      at(OPEN);
      const f = await waiting('promo');
      h.template.mockRejectedValueOnce(error());
      await f.fire(1);
      expect(await ledger(f.p)).toEqual([]);
      expect(await intents(`flow:${f.run}:%`)).toEqual(['unknown']);
    });

    it('frees the slot when the step fails before its send', async () => {
      await limit(1);
      at(OPEN);
      const f = await waiting('promo');
      const broken = vi.spyOn(formSend, 'templateFlowTokens').mockRejectedValueOnce(new Error('form lookup failed'));
      await f.fire(1);
      expect(broken).toHaveBeenCalledOnce();
      broken.mockRestore();
      expect(h.template).not.toHaveBeenCalled();
      expect(await f.row()).toMatchObject({ status: 'failed' });
      expect(await ledger(f.p)).toEqual([]);
    });
  });

  describe('rules', () => {
    /** Runs one rule (the template, then a field update) for a new person; `inBranch` puts both inside a condition. */
    const ruleRun = async (template: string, p: Person, inBranch = false) => {
      await q('DELETE FROM automations WHERE account_id=$1', [A]);
      const id = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
        VALUES($1,$2,'Guard','new_message_received','{}',true) RETURNING id`, [A, user]))[0].id;
      const step = async (type: string, config: unknown, position: number, parent: string | null) => (await q(
        'INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position,parent_step_id,branch) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [A, id, type, JSON.stringify(config), position, parent, parent ? 'yes' : null]))[0].id as string;
      const parent = inBranch ? await step('condition', { subject: 'message_content', operand: '', value: 'hi' }, 0, null) : null;
      const offer = await step('send_template', { template_name: template, language: 'en' }, 0, parent);
      await step('update_contact_field', { field: 'company', value: 'after' }, 1, parent);
      await withJobScope({ accountId: A, role: 'owner' }, () => runAutomationsForTrigger({
        accountId: A, channel: 'whatsapp', triggerType: 'new_message_received', contactId: p.id, context: { message_text: 'hi', conversation_id: p.conversation },
      }));
      return offer;
    };
    const pending = (p: Person) => q('SELECT id,status,next_step_position,parked_step_id,run_at FROM automation_pending_executions WHERE contact_id=$1', [p.id]);
    const log = async (p: Person) => (await q('SELECT id,status,steps_executed FROM automation_logs WHERE contact_id=$1', [p.id]))[0];
    const company = async (p: Person) => (await q('SELECT company FROM contacts WHERE id=$1', [p.id]))[0].company;
    const resume = (pendingId: string) => handleJob({ id: randomUUID(), type: 'automation.resume', tenant_id: A, payload: { pendingId },
      attempts: 1, max_attempts: 5, lease_token: randomUUID() });

    it.each([false, true])('parks on the template step at night, then sends it once and carries on (in a branch: %s)', async (inBranch) => {
      await limit(1);
      const p = await person();
      at(NIGHT);
      const offer = await ruleRun('promo', p, inBranch);
      const [parked, ...others] = await pending(p);
      expect(others).toEqual([]);
      expect(parked).toMatchObject({ status: 'pending', next_step_position: 0, parked_step_id: null, run_at: OPEN });
      expect(h.template).not.toHaveBeenCalled();
      expect(await intents('automation:%')).toEqual([]);
      expect(await company(p)).toBeNull();
      at(OPEN);
      await resume(parked.id);
      await resume(parked.id);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await intents(`automation:${(await log(p)).id}:${offer}`)).toEqual(['accepted']);
      expect(await company(p)).toBe('after');
      expect(await ledger(p)).toEqual(['automation']);
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:automation:%'", [A]);
    });

    it('frees the slot when the chat is paused or the step fails before its send, and keeps it when unclear', async () => {
      await limit(1);
      at(OPEN);
      const paused = await person(), unclear = await person(), broken = await person();
      h.template.mockRejectedValueOnce(new BotRepliesPausedError());
      await ruleRun('promo', paused);
      expect(await ledger(paused)).toEqual([]);
      h.template.mockRejectedValueOnce(new Error('socket hang up'));
      await ruleRun('promo', unclear);
      expect(await ledger(unclear)).toEqual(['automation']);
      // The guard reads consent first, then the step itself.
      const calls = h.template.mock.calls.length;
      const consent = vi.spyOn(actionSend, 'templateConsentRefusal').mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('lookup failed'));
      await ruleRun('promo', broken);
      expect((await log(broken)).steps_executed[0]).toMatchObject({ step_type: 'send_template', status: 'failed' });
      expect(await ledger(broken)).toEqual([]);
      // A STOP that arrived after the slot was taken: the step sends nothing.
      const stopped = await person();
      consent.mockResolvedValueOnce(null).mockResolvedValueOnce('CONTACT_OPTED_OUT');
      await ruleRun('promo', stopped);
      expect(await ledger(stopped)).toEqual([]);
      consent.mockRestore();
      expect(h.template).toHaveBeenCalledTimes(calls);
    });

    it('skips only the template over the limit', async () => {
      const p = await person();
      await full(p);
      at(OPEN);
      await ruleRun('promo', p);
      expect(h.template).not.toHaveBeenCalled();
      const row = await log(p);
      expect(row.status).toBe('success');
      expect(row.steps_executed[0]).toMatchObject({ step_type: 'send_template', status: 'skipped', detail: 'template skipped: weekly marketing limit' });
      expect(await company(p)).toBe('after');
    });

    it('sends a utility template at night, and marketing with the switch off', async () => {
      at(NIGHT);
      await ruleRun('notice', await person());
      expect(h.template).toHaveBeenCalledTimes(1);
      vi.stubEnv('SEND_GUARD_ENABLED', '');
      await ruleRun('promo', await person());
      expect(h.template).toHaveBeenCalledTimes(2);
    });
  });

  describe('store-event rules', () => {
    const event = async (source: 'shopify' | 'woocommerce', p: Person) => (await withTenant({ accountId: A, role: 'owner' }, (tx) => recordCommerceEvent(tx, {
      accountId: A, source, event: 'order_paid', payload: {}, dedupeKey: randomUUID(), phone: `+${p.phone}`, marketingConsent: true,
    }), getWorkerPrisma())).eventId;
    const row = async (id: string) => (await q('SELECT status,reason,scheduled_for FROM commerce_events WHERE id=$1', [id]))[0];
    const send = (eventId: string) => handleCommerceEventJob(A, { eventId });

    it('queues a marketing message for the opening time, then sends it once', async () => {
      await limit(1);
      const p = await person(), id = await event('woocommerce', p);
      at(NIGHT);
      await send(id);
      await send(id);
      expect(await row(id)).toEqual({ status: 'scheduled', reason: null, scheduled_for: OPEN });
      expect(await q('SELECT payload, run_at FROM jobs WHERE tenant_id=$1 AND dedupe_key LIKE $2', [A, `commerce:${id}:%`])).toEqual([{ payload: { eventId: id }, run_at: OPEN }]);
      expect(await intents(`commerce:${id}`)).toEqual([]);
      expect(await ledger(p)).toEqual([]);
      at(OPEN);
      await send(id);
      await send(id);
      expect(h.template).toHaveBeenCalledOnce();
      expect(await row(id)).toMatchObject({ status: 'sent', reason: null });
      expect(await ledger(p)).toEqual(['store_rule']);
    });

    it('queues another job when the wake-up itself runs before the opening time (a slow worker clock)', async () => {
      const id = await event('woocommerce', await person());
      const jobs = () => q('SELECT id, payload, run_at FROM jobs WHERE tenant_id=$1 AND dedupe_key LIKE $2 ORDER BY run_at, id', [A, `commerce:${id}:%:guard:%`]);
      at(NIGHT);
      await handleCommerceEventJob(A, { eventId: id }, randomUUID());
      const [first] = await jobs();
      const early = new Date(OPEN.getTime() - 2_000);
      at(early);
      await handleCommerceEventJob(A, first.payload, first.id);
      expect((await jobs()).filter((j) => j.id !== first.id)).toEqual([{ id: expect.any(String), payload: { eventId: id }, run_at: new Date(early.getTime() + 5_000) }]);
    });

    it('skips over the limit, frees a refused slot and keeps an unclear one', async () => {
      at(OPEN);
      const over = await person(), overId = await event('woocommerce', over);
      await full(over);
      await send(overId);
      expect(await row(overId)).toMatchObject({ status: 'skipped', reason: 'marketing_limit' });
      const refused = await person(), refusedId = await event('woocommerce', refused);
      h.template.mockRejectedValueOnce(refusal());
      await send(refusedId);
      expect(await row(refusedId)).toMatchObject({ status: 'failed', reason: 'provider_rejected' });
      expect(await ledger(refused)).toEqual([]);
      const unclear = await person(), unclearId = await event('woocommerce', unclear);
      h.template.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(send(unclearId)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
      expect(await ledger(unclear)).toEqual(['store_rule']);
      const paused = await person(), pausedId = await event('woocommerce', paused);
      h.template.mockRejectedValueOnce(new BotRepliesPausedError());
      await expect(send(pausedId)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
      expect(await ledger(paused)).toEqual([]);
    });

    it('sends an order notice at night, and marketing with the switch off', async () => {
      at(NIGHT);
      const notice = await event('shopify', await person());
      await send(notice);
      expect(await row(notice)).toMatchObject({ status: 'sent' });
      vi.stubEnv('SEND_GUARD_ENABLED', '');
      const off = await event('woocommerce', await person());
      await send(off);
      expect(await row(off)).toMatchObject({ status: 'sent' });
    });
  });
});
