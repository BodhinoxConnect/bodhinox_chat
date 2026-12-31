// v2.3-d on a real PostgreSQL: the backup SMS of a flow's "Send template" step, a store rule and the built-in order messages, from the route that
// saves the rule to the one SMS. Meta and Exotel are stand-ins; nothing leaves this process. What the engine does with a backup: ./fallback.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), whatsapp: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/automations/meta-send', async (original) => ({ ...(await original<typeof import('@/lib/automations/meta-send')>()), engineSendTemplate: h.whatsapp, engineSendText: h.whatsapp }));
vi.mock('@/lib/webhooks/deliver', () => ({ dispatchWebhookEvent: vi.fn(async () => {}) }));

import { GET as ORDER_VIEW, PUT as ORDER_SAVE } from '@/app/api/commerce/order-fallbacks/route';
import { POST as ACTIVATE } from '@/app/api/flows/[id]/activate/route';
import { POST as DUPLICATE } from '@/app/api/flows/[id]/duplicate/route';
import { PUT as FLOW_SAVE } from '@/app/api/flows/[id]/route';
import { PUT as RULE_SAVE } from '@/app/api/integrations/commerce-rules/route';
import { handleCommerceEventJob, recordCommerceEvent, type CommerceEventName } from '@/lib/commerce/event-rules';
import { stopFollowupsTx } from '@/lib/commerce/event-followups';
import { handleOrderFollowupJob, type OrderFollowupKind } from '@/lib/commerce/order-followup';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleFlowTimer } from '@/lib/flows/engine';
import { ReplayError, replayFlowRun } from '@/lib/flows/replay';
import { saveShopifyRule } from '@/lib/integrations/shopify/rules';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { withJobScope } from '@/lib/jobs/scope';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { armFallback } from './arm';
import { handleFallbackRunJob } from './run';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const CANNOT = 131026, LIMIT = 131049;
const refuse = (code = CANNOT, httpStatus = 400) => new MetaApiError('Refused', { httpStatus, code });

describe.skipIf(!fixtureDatabaseUrls())('backup SMS of flows, store rules and order messages (v2.3-d, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, numbers = 0;
  let sent: { to: string; text: string }[] = [], wamids: string[] = [];
  const ids = {} as Record<'service' | 'promo' | 'noStop' | 'untested' | 'foreign', string>;

  const insert = async (table: string, all: Record<string, unknown>) => (await q<{ id: string }>(
    `INSERT INTO ${table}(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  const smsTemplate = async (t: TenantFixture, extra: Record<string, unknown> = {}) => {
    const category = (extra.category as string) ?? 'service_implicit';
    const sender = await insert('sms_senders', { account_id: t.accountId, header: `S${randomUUID().slice(0, 8)}`, '"use"': category === 'promotional' ? 'promotional' : 'service' });
    return insert('sms_templates', { account_id: t.accountId, name: `Backup ${randomUUID().slice(0, 8)}`, body: 'Hi {#alphanumeric#}, your order is on its way', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }]),
      dlt_template_id: `11071600000${String(30_000 + numbers++)}`, category, sender_id: sender, tested_at: new Date(), ...extra });
  };
  const rule = (template_id: string, values: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ steps: [{ channel: 'sms', template_id, values }], on_marketing_limit: false, ...extra });
  const NAME = { who: { type: 'field', value: 'customer_name' } };
  const contact = async (extra: Record<string, unknown> = {}) => {
    const phone = `9198767${String(10_000 + numbers++)}`;
    const id = await insert('contacts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone, ...extra });
    const chat = await insert('conversations', { account_id: a.accountId, user_id: a.users.owner.userId, contact_id: id, whatsapp_config_id: a.whatsappConfigId });
    return { id, phone, chat };
  };
  const call = async (route: unknown, method: string, path: string, body: unknown, role: FixtureRole = 'admin', params?: Record<string, string>, t = a) => {
    const response = await callRoute(route as never, await signedRequest(t.users[role], method, path, body), params as never) as Response;
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const report = (wamid: string, status: string, code?: number) => applyProviderStatus(a.accountId, { id: wamid, status, timestamp: String(Math.floor(Date.now() / 1000)), ...(code ? { errors: [{ code, title: 'refused' }] } : {}) });
  const backups = (sourceId: string) => q<{ id: string; state: string; source_kind: string; source_key: string; rule: Record<string, unknown> }>(
    'SELECT id, state, source_kind, source_key, rule FROM message_fallbacks WHERE source_id=$1 ORDER BY created_at', [sourceId]);
  const states = async (sourceId: string) => (await backups(sourceId)).map((row) => row.state);
  /** The jobs of the source's backups, as the worker runs them. */
  const runBackups = async (sourceId: string) => {
    for (const { id } of await backups(sourceId)) {
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE type='fallback.run' AND payload->>'fallbackId'=$1", [id]);
      if (job) await withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
    }
  };
  const worker = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: a.accountId, role: 'owner' }, work, getWorkerPrisma());
  /** At noon in India, when a promotional SMS may go; only the clock of this process. */
  const atNoon = async (work: () => Promise<void>) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}T12:00:00+05:30`) });
    try { await work(); } finally { vi.useRealTimers(); }
  };
  const reasons = (sourceId: string) => q<{ r: string | null }>('SELECT stop_reason AS r FROM message_fallbacks WHERE source_id=$1 ORDER BY created_at', [sourceId]).then((all) => all.map((row) => row.r));
  const adminOf = () => ({ accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const });
  const switches = (...names: string[]) => names.forEach((name) => vi.stubEnv(name, ''));

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23dp' }));
    for (const [name, category] of [['order_ok', 'Utility'], ['big_sale', 'Marketing']])
      await insert('message_templates', { account_id: a.accountId, user_id: a.users.owner.userId, name, language: 'en', body_text: 'Hello', category, status: 'APPROVED' });
    await insert('sms_connections', { account_id: a.accountId, provider: 'exotel', credentials_enc: encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' })), account_sid: 'acme1', region: 'in', dlt_entity_id: '1234567890123' });
    ids.service = await smsTemplate(a);
    ids.promo = await smsTemplate(a, { category: 'promotional', body: 'Sale for {#alphanumeric#}. Stop: {#url#}', url_host: 'app.test', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]) });
    ids.noStop = await smsTemplate(a, { category: 'promotional' });
    ids.untested = await smsTemplate(a, { tested_at: null });
    ids.foreign = await smsTemplate(b);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('APP_URL', 'https://app.test');
    for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED', 'COMMERCE_FOLLOWUPS_ENABLED', 'WOOCOMMERCE_CART_ENABLED', 'FLOW_SEND_FAILURE_PATH_ENABLED']) vi.stubEnv(name, 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await q('DELETE FROM auth_rate_limits');
    await q('DELETE FROM order_message_fallbacks WHERE account_id=$1', [a.accountId]);
    sent = []; wamids = [];
    // Meta takes the message, and the chat keeps it, as the real sender does.
    h.whatsapp.mockReset().mockImplementation(async ({ conversationId }: { conversationId: string }) => {
      const id = `wamid.${randomUUID()}`;
      await insert('messages', { account_id: a.accountId, conversation_id: conversationId, sender_type: 'bot', content_type: 'template', message_id: id, status: 'sent' });
      wamids.push(id);
      return { whatsapp_message_id: id };
    });
    h.safeFetch.mockReset().mockImplementation(async (_url: string, init: { body: string }) => {
      const form = new URLSearchParams(init.body);
      sent.push({ to: form.get('To')!.slice(1), text: form.get('Body')! });
      return { ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } }) };
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('a flow', () => {
    const TEXT = { who: { type: 'static', value: '{{vars.who}}' } };
    /** start -> notify (template, waits for its delay) -> done; `failure` is where its Failed path leads. */
    const nodes = (fallback_rule: unknown, extra: Record<string, unknown> = {}) => [
      { node_key: 'start', node_type: 'start', config: { next_node_key: 'notify' } },
      { node_key: 'notify', node_type: 'send_template', config: { template_name: 'order_ok', language: 'en', next_node_key: 'done', delay_seconds: 60, ...(fallback_rule ? { fallback_rule } : {}), ...extra } },
      { node_key: 'done', node_type: 'end', config: {} }];
    const flow = async (fallback_rule: unknown, extra: Record<string, unknown> = {}) => {
      const id = await insert('flows', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Notify', status: 'draft', trigger_type: 'manual', entry_node_id: 'start', channel_scope: 'whatsapp' });
      for (const node of nodes(fallback_rule, extra)) await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, id, node.node_key, node.node_type, JSON.stringify(node.config)]);
      return id;
    };
    const publish = (id: string, role: FixtureRole = 'admin') => call(ACTIVATE, 'POST', `/api/flows/${id}/activate`, { status: 'active' }, role, { id });
    const save = (id: string, fallback_rule: unknown, extra?: Record<string, unknown>) => call(FLOW_SAVE, 'PUT', `/api/flows/${id}`, { nodes: nodes(fallback_rule, extra) }, 'agent', { id });
    const problems = (answer: { body: Record<string, unknown> }) => (answer.body.issues as { severity: string; field?: string; node_key?: string }[] ?? []).filter((i) => i.severity === 'error').map((i) => `${i.node_key}.${i.field}`);
    /** A run of the published flow, waiting at the step. */
    const start = async (flowId: string) => {
      const who = await contact();
      const [{ version }] = await q<{ version: string }>('SELECT published_version_id AS version FROM flows WHERE id=$1', [flowId]);
      const run = await insert('flow_runs', { account_id: a.accountId, flow_id: flowId, user_id: a.users.owner.userId, contact_id: who.id, conversation_id: who.chat, status: 'active', current_node_key: 'notify', transition_seq: 1,
        delay_until: new Date(), flow_version_id: version, vars: JSON.stringify({ who: 'Asha' }) });
      return { ...who, run };
    };
    const fire = (run: string) => withJobScope({ accountId: a.accountId, role: 'owner' }, () => handleFlowTimer({ accountId: a.accountId, runId: run, nodeKey: 'notify', seq: 1, kind: 'delay' }));
    const live = async (extra: Record<string, unknown> = {}, fallback: unknown = rule(ids.service, TEXT)) => {
      const id = await flow(fallback, extra);
      const answer = await publish(id);
      expect(problems(answer)).toEqual([]);
      expect(answer.status).toBe(200);
      return { flowId: id, ...(await start(id)) };
    };
    const runRow = async (id: string) => (await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [id]))[0];
    const replay = (flowId: string, runId: string) => withTenant(a.users.admin.context, (tx) => replayFlowRun(tx, { accountId: a.accountId, flowId, runId, userId: a.users.admin.userId }));

    it('a refused template: the run goes on and one SMS with the run\'s values goes', async () => {
      const { run, phone } = await live();
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(run);
      expect(await runRow(run)).toMatchObject({ status: 'completed' });
      expect(await backups(run)).toMatchObject([{ state: 'waiting', source_kind: 'flow', source_key: `flow:${run}:notify:2:0`, rule: { marketing: false } }]);
      expect(await q("SELECT payload FROM flow_run_events WHERE flow_run_id=$1 AND event_type='error'", [run])).toEqual([{ payload: { reason: 'send_failed_backup_sms', node_type: 'send_template' } }]);
      await runBackups(run);
      await runBackups(run);
      expect(sent).toEqual([{ to: phone, text: 'Hi Asha, your order is on its way' }]);
      expect(await states(run)).toEqual(['done']);
      expect(h.whatsapp).toHaveBeenCalledOnce();
    });

    it('a connected Failed path runs instead; a failure that is reported later can only start the backup', async () => {
      const refused = await live({ failure_next: 'done' });
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(refused.run);
      expect(await runRow(refused.run)).toMatchObject({ status: 'completed' });
      expect(await backups(refused.run)).toEqual([]);

      const later = await start(refused.flowId);
      await fire(later.run);
      expect(await states(later.run)).toEqual(['armed']);
      await report(wamids[0], 'failed', CANNOT);
      await runBackups(later.run);
      expect(sent).toHaveLength(1);

      // The path is connected but switched off, so it cannot act.
      switches('FLOW_SEND_FAILURE_PATH_ENABLED');
      const off = await start(refused.flowId);
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(off.run);
      expect(await states(off.run)).toEqual(['waiting']);
    });

    it('a delivered template needs no backup', async () => {
      const { run } = await live();
      await fire(run);
      await report(wamids[0], 'delivered');
      await report(wamids[0], 'failed', CANNOT);
      expect(await backups(run)).toEqual([]);
    });

    it.each([['another refusal', () => refuse(131042), 'failed'], ['the marketing limit without the tick', () => refuse(LIMIT), 'failed'], ['a Meta 500', () => refuse(CANNOT, 500), 'unknown']])(
      '%s starts nothing: the run fails as before', async (_name, error, intent) => {
        const { run } = await live();
        h.whatsapp.mockRejectedValueOnce(error());
        await fire(run);
        expect(await runRow(run)).toEqual({ status: 'failed', end_reason: 'send_template_failed' });
        expect(await backups(run)).toEqual([]);
        expect(await q('SELECT status FROM outbound_intents WHERE idempotency_key LIKE $1', [`%:flow:${run}:%`])).toEqual([{ status: intent }]);
      });

    it('a worker that died after the backup was written goes the same way; WhatsApp is not asked again and no second SMS is made', async () => {
      const { run } = await live();
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(run);
      await q("UPDATE flow_runs SET status='active', current_node_key='notify', transition_seq=1, reprompt_count=0, delay_until=now(), ended_at=NULL, end_reason=NULL WHERE id=$1", [run]);
      await fire(run);
      expect(await runRow(run)).toMatchObject({ status: 'completed' });
      expect(h.whatsapp).toHaveBeenCalledOnce();
      await runBackups(run);
      expect(sent).toHaveLength(1);
      expect(await backups(run)).toHaveLength(1);
    });

    it('"Replay" is refused while the refused template has a backup, and allowed without one', async () => {
      const failedAgain = (run: string) => q("UPDATE flow_runs SET status='failed', end_reason='send_template_failed', ended_at=now(), transition_seq=2, current_node_key='notify' WHERE id=$1", [run]);
      const backed = await live();
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(backed.run);
      await insert('flow_run_events', { account_id: a.accountId, flow_run_id: backed.run, event_type: 'error', node_key: 'notify', payload: JSON.stringify({ reason: 'send_template_failed' }) });
      await failedAgain(backed.run);
      await expect(replay(backed.flowId, backed.run)).rejects.toEqual(new ReplayError('already_sent'));

      const bare = await start(backed.flowId);
      h.whatsapp.mockRejectedValueOnce(refuse(131042));
      await fire(bare.run);
      expect(await replay(backed.flowId, bare.run)).toMatchObject({ node_key: 'notify' });
      expect(h.whatsapp).toHaveBeenCalledTimes(2);
      expect(await backups(backed.run)).toHaveLength(1);
    });

    it('a run that was cancelled, or that an agent took over, while the backup waits: no SMS; one that ended by itself: the SMS goes', async () => {
      for (const [status, texts] of [['cancelled', 0], ['paused_by_agent', 0], ['completed', 1]] as const) {
        sent = [];
        const { run } = await live();
        h.whatsapp.mockRejectedValueOnce(refuse());
        await fire(run);
        await q('UPDATE flow_runs SET status=$2 WHERE id=$1', [run, status]);
        await runBackups(run);
        expect(sent).toHaveLength(texts);
        expect(await reasons(run)).toEqual([texts ? null : 'source_stopped']);
      }
    });

    it('an unclear template that an admin lets go again has no backup, by the same number or by "Replay": the run fails as without one', async () => {
      for (const seq of [2, 5]) {
        const { run } = await live();
        await q("INSERT INTO outbound_intents(account_id,idempotency_key,status) VALUES($1,$2,'failed')", [a.accountId, `${a.accountId}:flow:${run}:notify:${seq}:0#reviewed:${randomUUID()}`]);
        h.whatsapp.mockRejectedValueOnce(refuse());
        await fire(run);
        expect(await runRow(run)).toEqual({ status: 'failed', end_reason: 'send_template_failed' });
        expect(await backups(run)).toEqual([]);
      }
    });

    it('a refused template with buttons: with a timeout the run waits for it as always, so reminder steps stay apart; without one it ends at once as unanswered', async () => {
      const buttons = { buttons: [{ index: 0, reply_id: 'yes', next_node_key: 'done' }] };
      // notify -> (after an hour without an answer) again, a second template with its own backup.
      const id = await flow(rule(ids.service, TEXT), { ...buttons, timeout_minutes: 60, after_timeout: 'again' });
      const again = { ...nodes(rule(ids.service, TEXT), { ...buttons, timeout_minutes: 60, after_timeout: 'done' })[1].config, delay_seconds: undefined };
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [a.accountId, id, 'again', 'send_template', JSON.stringify(again)]);
      expect((await publish(id)).status).toBe(200);
      const { run } = await start(id);
      h.whatsapp.mockRejectedValueOnce(refuse()).mockRejectedValueOnce(refuse());
      await fire(run);
      expect(await q('SELECT status, current_node_key AS at, last_prompt_message_id AS prompt FROM flow_runs WHERE id=$1', [run])).toEqual([{ status: 'active', at: 'notify', prompt: null }]);
      expect(await states(run)).toEqual(['waiting']);
      expect(h.whatsapp).toHaveBeenCalledOnce();
      const timers = await q<{ minutes: number }>(`SELECT round(extract(epoch FROM run_at-now())/60)::int AS minutes FROM jobs WHERE type='flow.timer' AND status='pending' AND payload->>'runId'=$1 AND payload->>'kind'='timeout'`, [run]);
      expect(timers).toEqual([{ minutes: 60 }]);

      const bare = await live(buttons);
      h.whatsapp.mockReset().mockRejectedValueOnce(refuse());
      await fire(bare.run);
      expect(await runRow(bare.run)).toEqual({ status: 'timed_out', end_reason: 'timed_out_on_reply' });
      expect(await states(bare.run)).toEqual(['waiting']);
    });

    it('goes live only with an own, tested template that fits the message; the server decides that it is marketing', async () => {
      const refused = async (fallback: unknown, field: string, extra: Record<string, unknown> = {}, role: FixtureRole = 'admin') => {
        const id = await flow(fallback, extra);
        const answer = await publish(id, role);
        expect(answer.status).toBe(422);
        expect(problems(answer)).toEqual([`notify.${field}`]);
        expect((await q('SELECT status FROM flows WHERE id=$1', [id]))[0].status).toBe('draft');
      };
      await refused(rule(ids.foreign, TEXT), 'fallback_rule.template_id');
      await refused(rule(ids.untested, TEXT), 'fallback_rule.template_id');
      await refused(rule(ids.service, {}), 'fallback_rule.values.who');
      await refused(rule(ids.service, NAME), 'fallback_rule.values.who');
      await refused(rule(ids.service, TEXT), 'fallback_rule.template_id', { template_name: 'big_sale' });
      await refused(rule(ids.service, TEXT, { marketing: false }), 'fallback_rule', { template_name: 'big_sale' });
      await refused({ steps: [] }, 'fallback_rule');
      const promo = rule(ids.promo, { ...TEXT, stop: { type: 'stop_link' } }, { on_marketing_limit: true });
      expect((await publish(await flow(promo, { template_name: 'big_sale' }))).status).toBe(200);
      // Without a stop link only an admin may answer for the approved text, as for a Send SMS step.
      await refused(rule(ids.noStop, TEXT), 'fallback_rule.values', { template_name: 'big_sale' }, 'agent');
      expect((await publish(await flow(rule(ids.noStop, TEXT), { template_name: 'big_sale' }))).status).toBe(200);
    });

    it('a copy of the flow keeps the rule, which is judged again when the copy goes live', async () => {
      const copy = async (fallback: unknown) => {
        const id = await flow(fallback);
        const { status, body } = await call(DUPLICATE, 'POST', `/api/flows/${id}/duplicate`, {}, 'agent', { id });
        expect(status).toBe(201);
        return (body.flow as { id: string }).id;
      };
      expect((await publish(await copy(rule(ids.service, TEXT)))).status).toBe(200);
      expect((await publish(await copy(rule(ids.foreign, TEXT)))).status).toBe(422);
    });

    it('switched off: a stored rule survives a save and going live and does nothing; none can be added or changed', async () => {
      const kept = rule(ids.service, TEXT), id = await flow(kept), bare = await flow(null);
      switches('SEND_FALLBACK_ENABLED');
      expect(await save(id, kept, { body_params: ['x'] })).toMatchObject({ status: 200 });
      expect(await save(id, { ...kept, on_marketing_limit: true })).toMatchObject({ status: 400, body: { code: 'fallback_off' } });
      expect(await save(bare, kept)).toMatchObject({ status: 400, body: { code: 'fallback_off' } });
      expect(await save(bare, null)).toMatchObject({ status: 200 });
      expect((await publish(id)).status).toBe(200);
      // A template that is archived by now does not block the live flow, whose builder does not show the rule.
      await q('UPDATE sms_templates SET archived_at=now() WHERE id=$1', [ids.service]);
      try {
        expect(await save(id, kept)).toMatchObject({ status: 200 });
        expect((await publish(id)).status).toBe(200);
      } finally { await q('UPDATE sms_templates SET archived_at=NULL WHERE id=$1', [ids.service]); }
      const { run } = await start(id);
      h.whatsapp.mockRejectedValueOnce(refuse());
      await fire(run);
      expect(await runRow(run)).toEqual({ status: 'failed', end_reason: 'send_template_failed' });
      const accepted = await start(id);
      await fire(accepted.run);
      expect([...await backups(run), ...await backups(accepted.run)]).toEqual([]);
    });
  });

  describe('a store rule', () => {
    const save = (body: Record<string, unknown>, role: FixtureRole = 'admin') => call(RULE_SAVE, 'PUT', '/api/integrations/commerce-rules',
      { source: 'woocommerce', event: 'order_created', enabled: true, templateName: 'order_ok', templateLanguage: 'en', delayMinutes: 0, ...body }, role);
    const stored = async (event = 'order_created') => (await q<{ rule: unknown }>('SELECT fallback_rule AS rule FROM commerce_event_rules WHERE account_id=$1 AND event=$2', [a.accountId, event]))[0]?.rule;
    const event = async (name: CommerceEventName = 'order_created', extra: Record<string, unknown> = {}) => {
      const who = await contact(extra);
      const made = await worker((tx) => recordCommerceEvent(tx, { accountId: a.accountId, source: 'woocommerce', event: name, dedupeKey: `woo:${randomUUID()}`, externalId: randomUUID(), phone: `+${who.phone}`, name: 'Asha',
        marketingConsent: true, payload: { order_number: '1042', checkout_token: randomUUID() } }));
      expect(made.status).toBe('scheduled');
      return { ...who, contactId: who.id, id: made.eventId };
    };
    const run = (id: string, step?: number) => handleCommerceEventJob(a.accountId, { eventId: id, ...(step ? { step } : {}) }, randomUUID());
    const row = async (id: string) => (await q('SELECT status, reason FROM commerce_events WHERE id=$1', [id]))[0];
    const PROMO = { who: { type: 'field', value: 'customer_name' }, stop: { type: 'stop_link' } };
    /** A cart reminder with reminder 2, whose backup is a promotional SMS. */
    const cart = async () => {
      expect(await save({ event: 'checkout_abandoned', delayMinutes: 30, templateName: 'big_sale', fallback: { rule: rule(ids.promo, PROMO, { on_marketing_limit: true }) } })).toMatchObject({ status: 200 });
      await q("UPDATE commerce_event_rules SET followups=$2 WHERE account_id=$1 AND event='checkout_abandoned'", [a.accountId, JSON.stringify([{ template_name: 'big_sale', template_language: 'en', delay_minutes: 60, variable_map: {} }])]);
      return event('checkout_abandoned', { sms_opted_in_at: new Date('2026-01-01') });
    };
    beforeEach(() => q('DELETE FROM commerce_event_rules WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]));

    it('a refused notice stays failed and one SMS with the event\'s values goes, also when the job runs again', async () => {
      const answer = await save({ fallback: { rule: rule(ids.service, NAME) } });
      expect(answer).toMatchObject({ status: 200, body: { rule: { fallback: { rule: rule(ids.service, NAME) } } } });
      expect(await stored()).toEqual({ ...rule(ids.service, NAME), marketing: false });
      const e = await event();
      h.whatsapp.mockRejectedValueOnce(refuse());
      await run(e.id);
      await run(e.id);
      expect(await row(e.id)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await backups(e.id)).toMatchObject([{ state: 'waiting', source_kind: 'store_rule', source_key: `commerce:${e.id}` }]);
      await runBackups(e.id);
      expect(sent).toEqual([{ to: e.phone, text: 'Hi Asha, your order is on its way' }]);
      expect(h.whatsapp).toHaveBeenCalledOnce();
    });

    it('an accepted notice arms its backup; the delivery report decides', async () => {
      await save({ fallback: { rule: rule(ids.service, NAME) } });
      const [failed, arrived, other] = [await event(), await event(), await event()];
      for (const e of [failed, arrived, other]) { await run(e.id); expect(await states(e.id)).toEqual(['armed']); }
      await report(wamids[0], 'failed', CANNOT);
      await report(wamids[1], 'delivered');
      await report(wamids[2], 'failed', 131042);
      for (const e of [failed, arrived, other]) await runBackups(e.id);
      expect(sent.map((s) => s.to)).toEqual([failed.phone]);
      expect(await row(failed.id)).toEqual({ status: 'sent', reason: null });
    });

    it('every reminder of a cart has its own backup, a marketing one', async () => {
      const e = await cart();
      await run(e.id);
      expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
      h.whatsapp.mockRejectedValueOnce(refuse(LIMIT));
      await run(e.id, 2);
      expect(await backups(e.id)).toMatchObject([{ state: 'armed', source_key: `commerce:${e.id}`, rule: { marketing: true } }, { state: 'waiting', source_key: `commerce:${e.id}:step:2`, rule: { marketing: true } }]);
      expect(await q('SELECT status, reason FROM commerce_event_followups WHERE event_id=$1 AND step=2', [e.id])).toEqual([{ status: 'failed', reason: 'provider_rejected' }]);
    });

    it('an unclear notice has no backup, also when it is sent again by hand: the first one may have arrived', async () => {
      await save({ fallback: { rule: rule(ids.service, NAME) } });
      const e = await event();
      h.whatsapp.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(e.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(await backups(e.id)).toEqual([]);
      const again = async (id: string) => resolveNeedsReview(adminOf(), (await listNeedsReview(adminOf(), { kind: 'store_event' })).items[0].id, 'send_again').then(() => run(id));
      await again(e.id);
      expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
      await report(wamids[0], 'failed', CANNOT);
      expect(await backups(e.id)).toEqual([]);

      const c = await cart();
      h.whatsapp.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(c.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      h.whatsapp.mockRejectedValueOnce(refuse(LIMIT));
      await again(c.id);
      expect(await row(c.id)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await backups(c.id)).toEqual([]);
    });

    it.each<[string, string, (e: Awaited<ReturnType<typeof cart>>) => Promise<unknown>]>([
      ['the message was turned off', 'source_stopped', () => save({ event: 'checkout_abandoned', enabled: false, delayMinutes: 30, templateName: 'big_sale' })],
      ['turned off and on again', 'source_stopped', async () => { for (const enabled of [false, true]) await save({ event: 'checkout_abandoned', enabled, delayMinutes: 30, templateName: 'big_sale' }); }],
      ['its backup was removed', 'source_stopped', () => save({ event: 'checkout_abandoned', delayMinutes: 30, templateName: 'big_sale', fallback: null })],
      ['the cart was emptied', 'source_stopped', (e) => worker((tx) => stopFollowupsTx(tx, a.accountId, [e.id], 'cart_emptied'))],
      ['the same checkout became an order with another phone', 'ordered', async (e) => q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,status,payload) SELECT $1,'woocommerce','order_created',$2,'received',jsonb_build_object('checkout_token',payload->>'checkout_token') FROM commerce_events WHERE id=$3", [a.accountId, randomUUID(), e.id])],
      ['the person ordered', 'ordered', (e) => q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,status) VALUES($1,'woocommerce','order_created',$2,$3,'received')", [a.accountId, randomUUID(), e.contactId])],
      ['the person was archived', 'source_stopped', (e) => q('UPDATE contacts SET archived_at=now() WHERE id=$1', [e.contactId])],
      ['the person said no to marketing at a newer checkout', 'source_stopped', (e) => q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,status,reason,marketing_consent,payload) VALUES($1,'shopify','checkout_abandoned',$2,$3,'skipped','no_marketing_consent',false,jsonb_build_object('consent_at',now()))", [a.accountId, randomUUID(), e.contactId])],
      ['an agent took over the chat', 'source_stopped', (e) => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [e.chat])],
      ['a pause of the chat that is over', '', async (e) => { for (const set of ['bot_paused=true', "bot_paused_until=now() - interval '1 minute'"]) await q(`UPDATE conversations SET ${set} WHERE id=$1`, [e.chat]); }],
      ['nothing changed', '', async () => {}],
    ])('a cart backup that waits for the morning, and %s', async (_name, reason, change) => {
      const e = await cart();
      await run(e.id);
      await report(wamids[0], 'failed', CANNOT);
      expect(await states(e.id)).toEqual(['waiting']);
      await change(e);
      await atNoon(() => runBackups(e.id));
      expect(sent).toHaveLength(reason ? 0 : 1);
      expect(await reasons(e.id)).toEqual([reason || null]);
    });

    it('two reminders of one cart, or two carts of one person, wait for the morning: only the newest goes', async () => {
      const e = await cart();
      await run(e.id);
      await run(e.id, 2);
      for (const id of wamids) await report(id, 'failed', CANNOT);
      await atNoon(() => runBackups(e.id));
      expect(await reasons(e.id)).toEqual(['newer_reminder', null]);
      expect(sent).toHaveLength(1);

      const [first, second] = [await cart(), await cart()];
      await q('UPDATE commerce_events SET contact_id=$2 WHERE id=$1', [second.id, first.contactId]);
      await q('UPDATE contacts SET phone=$2 WHERE id=$1', [second.contactId, `9198768${String(10_000 + numbers++)}`]);
      await q('UPDATE contacts SET phone=$2 WHERE id=$1', [first.contactId, second.phone]);
      const before = wamids.length;
      h.whatsapp.mockRejectedValueOnce(refuse()).mockRejectedValueOnce(refuse());
      await run(first.id);
      await q('UPDATE message_fallbacks SET contact_id=$2 WHERE source_id=$1', [first.id, first.contactId]);
      await run(second.id);
      expect(wamids).toHaveLength(before);
      await atNoon(async () => { await runBackups(first.id); await runBackups(second.id); });
      expect([await reasons(first.id), await reasons(second.id)]).toEqual([['newer_reminder'], [null]]);
      expect(sent).toHaveLength(2);
    });

    it('a worker that died before the backup was armed: the next run arms it and sends nothing', async () => {
      await save({ fallback: { rule: rule(ids.service, NAME) } });
      const e = await event(), id = `wamid.${randomUUID()}`;
      await insert('messages', { account_id: a.accountId, conversation_id: e.chat, sender_type: 'bot', content_type: 'template', message_id: id, status: 'sent' });
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3)", [a.accountId, `${a.accountId}:commerce:${e.id}`, JSON.stringify({ whatsapp_message_id: id })]);
      await run(e.id);
      expect(h.whatsapp).not.toHaveBeenCalled();
      expect(await row(e.id)).toEqual({ status: 'sent', reason: null });
      expect(await states(e.id)).toEqual(['armed']);
      await report(id, 'failed', CANNOT);
      await runBackups(e.id);
      expect(sent).toEqual([{ to: e.phone, text: 'Hi Asha, your order is on its way' }]);
    });

    it('an order number of ten digits is no phone number of the customer: the SMS goes', async () => {
      await save({ fallback: { rule: rule(ids.service, { who: { type: 'field', value: 'order_number' } }) } });
      const e = await event();
      await q(`UPDATE commerce_events SET payload=payload || '{"order_number":"ORD-8123456789"}' WHERE id=$1`, [e.id]);
      h.whatsapp.mockRejectedValueOnce(refuse());
      await run(e.id);
      await runBackups(e.id);
      expect(sent.map((s) => s.text)).toEqual(['Hi ORD-8123456789, your order is on its way']);
    });

    it('refuses what a campaign refuses, each with its code and field, and keeps the rule that was there', async () => {
      await save({ fallback: { rule: rule(ids.service, NAME) } });
      const before = await stored();
      const refused = async (body: Record<string, unknown>, code: string, field: string | null, status = 400) => {
        expect(await save(body)).toMatchObject({ status, body: { code, field } });
        expect(await stored()).toEqual(before);
      };
      await refused({ fallback: { rule: rule(ids.foreign, NAME) } }, 'smsTemplateMissing', 'template_id');
      await refused({ fallback: { rule: rule(ids.untested, NAME) } }, 'smsTemplateUntested', 'template_id');
      await refused({ fallback: { rule: rule(ids.service, {}) } }, 'smsNeedsValue', 'values.who');
      await refused({ fallback: { rule: rule(ids.service, { who: { type: 'static', value: 'Hi {{vars.who}}' } }) } }, 'smsValueDoesNotFit', 'values.who');
      await refused({ fallback: { rule: rule(ids.service, { who: { type: 'field', value: 'Not A Field' } }) } }, 'invalid_rule', 'values.who');
      await refused({ fallback: { rule: { ...rule(ids.service, NAME), marketing: false } } }, 'invalid_rule', null);
      await refused({ templateName: 'big_sale', fallback: { rule: rule(ids.service, NAME) } }, 'smsNotPromotional', 'template_id');
      await refused({ templateName: 'big_sale', fallback: { rule: rule(ids.noStop, NAME) } }, 'sms_opt_out_missing', 'values');
      await refused({ templateName: null, templateLanguage: null, smsTemplateId: ids.service, variableMap: { '1': 'customer_name' }, fallback: { rule: rule(ids.service, NAME) } }, 'invalid_rule', null);
      expect((await save({ fallback: { rule: rule(ids.service, NAME) } }, 'agent')).status).toBe(403);
      await q("UPDATE sms_connections SET status='key_invalid' WHERE account_id=$1", [a.accountId]);
      try { await refused({ fallback: { rule: rule(ids.service, NAME) } }, 'sms_not_connected', null, 409); } finally { await q("UPDATE sms_connections SET status='active' WHERE account_id=$1", [a.accountId]); }
      expect(await save({ templateName: 'big_sale', fallback: { rule: rule(ids.noStop, NAME), optOutInText: true } })).toMatchObject({ status: 200 });
      expect(await q("SELECT user_id FROM audit_logs WHERE account_id=$1 AND action='commerce.sms_opt_out_in_text'", [a.accountId])).toEqual([{ user_id: a.users.admin.userId }]);
    });

    it('left out it stays, null removes it, and a notice that goes by SMS itself has none', async () => {
      const mine = { rule: rule(ids.service, NAME) };
      await save({ fallback: mine });
      expect(await save({ delayMinutes: 5 })).toMatchObject({ body: { rule: { delay_minutes: 5, fallback: mine } } });
      expect(await save({ fallback: null })).toMatchObject({ body: { rule: { fallback: null } } });
      await save({ fallback: mine });
      expect(await save({ templateName: null, templateLanguage: null, smsTemplateId: ids.service, variableMap: { '1': 'customer_name' } })).toMatchObject({ status: 200, body: { rule: { fallback: null } } });
    });

    it('can be turned off with its rule although the SMS template is archived by now', async () => {
      const own = await smsTemplate(a), fallback = { rule: rule(own, NAME) };
      await save({ fallback });
      await q('UPDATE sms_templates SET archived_at=now() WHERE id=$1', [own]);
      expect(await save({ fallback })).toMatchObject({ status: 400, body: { code: 'smsTemplateArchived' } });
      expect(await save({ enabled: false, fallback })).toMatchObject({ status: 200, body: { rule: { enabled: false, fallback } } });
    });

    it('switched off: the stored rule survives a save and does nothing; none can be added', async () => {
      const fallback = { rule: rule(ids.service, NAME) };
      await save({ fallback });
      switches('SMS_CAMPAIGNS_ENABLED');
      expect(await save({ delayMinutes: 0 })).toMatchObject({ status: 200, body: { rule: { fallback } } });
      expect(await save({ fallback })).toMatchObject({ status: 200, body: { rule: { fallback } } });
      expect(await save({ fallback: { rule: rule(ids.service, NAME, { on_marketing_limit: true }) } })).toMatchObject({ status: 400, body: { code: 'fallback_off' } });
      const refused = await event(), accepted = await event();
      h.whatsapp.mockRejectedValueOnce(refuse());
      await run(refused.id);
      await run(accepted.id);
      expect([await row(refused.id), await row(accepted.id)]).toEqual([{ status: 'failed', reason: 'provider_rejected' }, { status: 'sent', reason: null }]);
      expect([...await backups(refused.id), ...await backups(accepted.id)]).toEqual([]);
    });

    it('Shopify\'s own form saves it too, with Shopify\'s fields only', async () => {
      const shopify = (fallback?: unknown) => withTenant(a.users.admin.context, (tx) => saveShopifyRule(tx, a.accountId, { event: 'order_paid', enabled: true, template_name: 'order_ok', template_language: 'en', delay_minutes: 0, variable_map: {}, fallback }));
      const fallback = { rule: rule(ids.service, NAME) };
      expect(await shopify(fallback)).toMatchObject({ fallback });
      expect(await shopify()).toMatchObject({ fallback });
      await expect(shopify({ rule: rule(ids.service, { who: { type: 'field', value: 'odd_field' } }) })).rejects.toMatchObject({ code: 'invalid_rule', field: 'values.who' });
      await expect(shopify({ rule: rule(ids.foreign, NAME) })).rejects.toMatchObject({ code: 'smsTemplateMissing' });
      expect(await shopify(null)).toMatchObject({ fallback: null });
    });
  });

  describe('an order message', () => {
    const save = (body: Record<string, unknown>, role: FixtureRole = 'admin', t = a) => call(ORDER_SAVE, 'PUT', '/api/commerce/order-fallbacks', { kind: 'delivered', ...body }, role, undefined, t);
    const of = (answer: { body: Record<string, unknown> }, kind = 'delivered') => (answer.body.fallbacks as { messages: { kind: string; fallback: unknown }[] }).messages.find((m) => m.kind === kind);
    const mine = () => ({ rule: rule(ids.service, NAME) });
    /** A delivered order; the customer wrote `ago` ms ago, so a text or the kind's template goes. */
    const order = async (ago = 60_000) => {
      const who = await contact();
      await q("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,created_at) VALUES($1,$2,'customer','text','hi',$3,$4)", [a.accountId, who.chat, `in.${randomUUID()}`, new Date(Date.now() - ago)]);
      const id = await insert('orders', { account_id: a.accountId, source: 'storefront', contact_id: who.id, conversation_id: who.chat, whatsapp_config_id: a.whatsappConfigId, currency: 'INR', subtotal_minor: 49900, shipping_minor: 0, tax_minor: 0,
        tax_inclusive: true, total_minor: 49900, status: 'fulfilled', priced_at: new Date(), paid_at: new Date(), amount_paid_minor: 49900 });
      return { ...who, order: id };
    };
    const run = (id: string, kind: OrderFollowupKind = 'delivered', attempts = 1) => handleOrderFollowupJob(a.accountId, { orderId: id, kind }, { attempts, maxAttempts: 5 });

    it('a refused message stays failed and one SMS with the order\'s values goes; a text in the open chat has one too', async () => {
      expect(of(await save({ fallback: mine() }))).toEqual({ kind: 'delivered', marketing: false, fields: ['customer_name', 'product_name', 'order_number'], fallback: mine() });
      const o = await order();
      h.whatsapp.mockRejectedValueOnce(refuse());
      expect(await run(o.order)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await run(o.order)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await backups(o.order)).toMatchObject([{ state: 'waiting', source_kind: 'order_message', source_key: `order:${o.order}:delivered`, rule: { marketing: false } }]);
      await runBackups(o.order);
      expect(sent).toEqual([{ to: o.phone, text: 'Hi Asha, your order is on its way' }]);
      expect(h.whatsapp).toHaveBeenCalledOnce();
    });

    it('a template outside the window is armed and its failure report starts the SMS; another kind has no rule', async () => {
      await save({ fallback: mine() });
      for (const kind of ['delivered', 'feedback']) await q('INSERT INTO order_notice_templates(account_id,kind,template_name,language) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING', [a.accountId, kind, 'order_ok', 'en']);
      const o = await order(48 * 3_600_000);
      expect(await run(o.order)).toEqual({ status: 'sent', reason: null });
      await run(o.order, 'feedback');
      expect(await backups(o.order)).toMatchObject([{ state: 'armed', source_key: `order:${o.order}:delivered` }]);
      await report(wamids[0], 'failed', CANNOT);
      await runBackups(o.order);
      expect(sent).toHaveLength(1);
    });

    const no = (contactId: string) => q("INSERT INTO commerce_events(account_id,source,event,dedupe_key,contact_id,status,marketing_consent,payload) VALUES($1,'shopify','checkout_abandoned',$2,$3,'skipped',false,jsonb_build_object('consent_at',now()))", [a.accountId, randomUUID(), contactId]);
    /** Makes it an order of a connected Shopify store, with the reorder reminder on. */
    const storeOrder = async (id: string) => {
      const shop = `v23dp-${a.accountId}.myshopify.com`;
      await q("INSERT INTO shopify_stores(account_id,shop_domain,access_token_enc,scopes) VALUES($1,$2,'x','read_orders') ON CONFLICT DO NOTHING", [a.accountId, shop]);
      await q('INSERT INTO shop_marketing_settings(account_id,external_reorder_after_days) VALUES($1,30) ON CONFLICT (account_id) DO UPDATE SET external_reorder_after_days=30', [a.accountId]);
      await q("UPDATE orders SET source='shopify', external_store_id=$2, external_id=$3 WHERE id=$1", [id, shop, randomUUID()]);
    };
    it.each<[string, OrderFollowupKind, string, (o: { id: string; chat: string; order: string }) => Promise<unknown>]>([
      ['the order was refunded', 'repeat_purchase', 'source_stopped', (o) => q("UPDATE orders SET refund_state='full' WHERE id=$1", [o.order])],
      ['the customer ordered again', 'repeat_purchase', 'ordered', (o) => insert('orders', { account_id: a.accountId, source: 'storefront', contact_id: o.id, currency: 'INR', subtotal_minor: 100, shipping_minor: 0, tax_minor: 0, tax_inclusive: true, total_minor: 100, status: 'paid', priced_at: new Date() })],
      ['the rule was removed', 'delivered', 'source_stopped', () => save({ fallback: null })],
      ['an agent took over the chat', 'repeat_purchase', 'source_stopped', (o) => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [o.chat])],
      ['an agent took over the chat', 'delivered', '', (o) => q('UPDATE conversations SET bot_paused=true WHERE id=$1', [o.chat])],
      ['the person said no to marketing in a store', 'repeat_purchase', 'source_stopped', (o) => no(o.id)],
      ['a store order, still with a yes', 'repeat_purchase', '', async (o) => { await storeOrder(o.order); await q('UPDATE contacts SET opted_in_at=now() WHERE id=$1', [o.id]); }],
      ['a store order, with a no after the yes', 'repeat_purchase', 'source_stopped', async (o) => { await storeOrder(o.order); await q("UPDATE contacts SET opted_in_at=now() - interval '1 day' WHERE id=$1", [o.id]); await no(o.id); }],
      ['a store order, and the person stopped WhatsApp', 'repeat_purchase', 'source_stopped', async (o) => { await storeOrder(o.order); await q('UPDATE contacts SET opted_in_at=now(), opted_out_at=now() WHERE id=$1', [o.id]); }],
      ['nothing changed', 'repeat_purchase', '', async () => {}],
    ])('a backup that waits, and %s (%s)', async (_name, kind, reason, change) => {
      const marketing = kind === 'repeat_purchase';
      expect((await save({ kind, fallback: marketing ? { rule: rule(ids.promo, { ...NAME, stop: { type: 'stop_link' } }) } : mine() })).status).toBe(200);
      const o = await order();
      await q("UPDATE contacts SET sms_opted_in_at='2026-01-01' WHERE id=$1", [o.id]);
      await armFallback({ accountId: a.accountId, kind: 'order_message', sourceKey: `order:${o.order}:${kind}`, sourceId: o.order, contactId: o.id, rule: { ...rule(marketing ? ids.promo : ids.service, {}), marketing } as never,
        values: { values: { who: 'Asha' }, stop_links: marketing ? ['stop'] : [], customer_values: ['who'] } }, await (async () => { await h.whatsapp({ conversationId: o.chat }); return wamids[0]; })());
      await report(wamids[0], 'failed', CANNOT);
      await change(o);
      await atNoon(() => runBackups(o.order));
      expect(await reasons(o.order)).toEqual([reason || null]);
      expect(sent).toHaveLength(reason ? 0 : 1);
    });

    it('unclear and sent again by hand: no backup; a worker that died before the arming: armed by the next run', async () => {
      await save({ fallback: mine() });
      const o = await order();
      h.whatsapp.mockRejectedValueOnce(new Error('socket hang up'));
      await expect(run(o.order)).rejects.toBeInstanceOf(UncertainDispatchError);
      await resolveNeedsReview(adminOf(), (await listNeedsReview(adminOf(), { kind: 'order' })).items[0].id, 'send_again');
      h.whatsapp.mockRejectedValueOnce(refuse());
      expect(await run(o.order)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await backups(o.order)).toEqual([]);

      const died = await order(), id = `wamid.${randomUUID()}`, calls = h.whatsapp.mock.calls.length;
      await insert('messages', { account_id: a.accountId, conversation_id: died.chat, sender_type: 'bot', content_type: 'text', message_id: id, status: 'sent' });
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3)", [a.accountId, `${a.accountId}:order:${died.order}:delivered`, JSON.stringify({ whatsapp_message_id: id })]);
      expect(await run(died.order)).toEqual({ status: 'sent', reason: null });
      expect(h.whatsapp).toHaveBeenCalledTimes(calls);
      expect(await states(died.order)).toEqual(['armed']);
      await report(id, 'failed', CANNOT);
      await runBackups(died.order);
      expect(sent).toEqual([{ to: died.phone, text: 'Hi Asha, your order is on its way' }]);
    });

    it('sent again by hand, a message never gets a second backup', async () => {
      await save({ fallback: mine() });
      const o = await order(), admin = { accountId: a.accountId, userId: a.users.admin.userId, role: 'admin' as const };
      h.whatsapp.mockRejectedValueOnce(refuse());
      await run(o.order);
      await runBackups(o.order);
      // The same message is unclear once more, for example after an old worker; an admin chooses "Send again" and Meta refuses again.
      await q("UPDATE outbound_intents SET status='unknown', updated_at=now() WHERE idempotency_key=$1", [`${a.accountId}:order:${o.order}:delivered`]);
      const [item] = (await listNeedsReview(admin, { kind: 'order' })).items;
      await resolveNeedsReview(admin, item.id, 'send_again');
      h.whatsapp.mockRejectedValueOnce(refuse());
      await run(o.order);
      expect(h.whatsapp).toHaveBeenCalledTimes(2);
      await runBackups(o.order);
      expect(await states(o.order)).toEqual(['done']);
      expect(sent).toHaveLength(1);
    });

    it('refuses with a code and a field; agents read, admins write, and another workspace sees nothing', async () => {
      const refused = async (body: Record<string, unknown>, code: string, field: string | null) => expect(await save(body)).toMatchObject({ status: 400, body: { code, field } });
      await refused({ fallback: { rule: rule(ids.foreign, NAME) } }, 'smsTemplateMissing', 'template_id');
      await refused({ fallback: { rule: rule(ids.service, { who: { type: 'field', value: 'link' } }) } }, 'invalid_rule', 'values.who');
      await refused({ kind: 'repeat_purchase', fallback: mine() }, 'smsNotPromotional', 'template_id');
      await refused({ kind: 'cod_confirm', fallback: mine() }, 'invalid_rule', null);
      await refused({}, 'invalid_rule', null);
      expect((await save({ fallback: mine() }, 'agent')).status).toBe(403);
      expect(await q('SELECT 1 FROM order_message_fallbacks WHERE account_id=$1', [a.accountId])).toEqual([]);
      await save({ fallback: mine() });
      expect(of(await call(ORDER_VIEW, 'GET', '/api/commerce/order-fallbacks', undefined, 'agent'))).toMatchObject({ fallback: mine() });
      expect((await call(ORDER_VIEW, 'GET', '/api/commerce/order-fallbacks', undefined, 'viewer')).status).toBe(403);
      expect(of(await call(ORDER_VIEW, 'GET', '/api/commerce/order-fallbacks', undefined, 'admin', undefined, b))).toMatchObject({ fallback: null });
      expect(await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='commerce.order_fallback_updated' ORDER BY created_at DESC LIMIT 1", [a.accountId])).toEqual([{ metadata: { kind: 'delivered', cleared: false } }]);
    });

    it('switched off: the stored rule does nothing and can only be removed', async () => {
      await save({ fallback: mine() });
      switches('SEND_FALLBACK_ENABLED');
      expect(await save({ kind: 'dispatched', fallback: mine() })).toMatchObject({ status: 400, body: { code: 'fallback_off' } });
      const o = await order(), other = await order();
      h.whatsapp.mockRejectedValueOnce(refuse());
      expect(await run(o.order)).toEqual({ status: 'failed', reason: 'provider_rejected' });
      expect(await run(other.order)).toEqual({ status: 'sent', reason: null });
      expect([...await backups(o.order), ...await backups(other.order)]).toEqual([]);
      const view = await call(ORDER_VIEW, 'GET', '/api/commerce/order-fallbacks', undefined, 'agent');
      expect(view.body).toMatchObject({ fallbacks: { enabled: false } });
      expect(of(view)).toMatchObject({ fallback: mine() });
      expect(of(await save({ fallback: null }))).toMatchObject({ fallback: null });
    });
  });
});
