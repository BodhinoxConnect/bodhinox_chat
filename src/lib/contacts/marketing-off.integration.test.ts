// S10b on PostgreSQL: with marketing switched off no marketing template reaches Meta by any path, a utility one always does,
// a campaign that was already queued pauses with everyone pending and goes on after Resume, and a save that leaves the two
// choices out keeps them. A template without a local row is refused too while marketing is off, an API campaign paused by it takes
// nobody, and the send guard holds and counts nothing for a message that marketing off stops. Meta is the only fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const meta = vi.hoisted(() => ({ send: vi.fn() }));
/** Runs during the wait for the number's shared rate: after a sender's first checks, before its last one. */
const pacing = vi.hoisted(() => ({ during: async () => {} }));
vi.mock('@/lib/whatsapp/send-pacing', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/send-pacing')>()), paceBulkSend: () => pacing.during(),
}));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/whatsapp/meta-api', async (original) => ({
  ...(await original<typeof import('@/lib/whatsapp/meta-api')>()), sendTemplateMessage: meta.send,
}));

import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { engineSendTemplate } from '@/lib/automations/meta-send';
import { handleCommerceEventJob, recordCommerceEvent } from '@/lib/commerce/event-rules';
import { withTenant } from '@/lib/db/tenant';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { handleFlowTimer } from '@/lib/flows/engine';
import { handleJob } from '@/lib/jobs/handlers';
import { withJobScope } from '@/lib/jobs/scope';
import { checkSendGuard } from '@/lib/send-guard/guard';
import { addMessage, createSequence } from '@/lib/sequences/store';
import { sequenceSubscriptions } from '@/lib/sequences/subscriptions';
import { runDueSequences } from '@/lib/sequences/worker';
import { createBroadcast } from '@/lib/whatsapp/broadcast-core';
import { pauseForMarketingOff } from '@/lib/broadcasts/workspace-pause';
import { addApiCampaignRecipients, createApiCampaign } from '@/lib/broadcasts/api-campaign';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
const seed = String(Date.now()).slice(-6);
let phones = 0;
const phone = () => `9198${seed}${String(phones++).padStart(2, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('marketing off and API opt-outs (S10b)', { timeout: 120_000 }, () => {
  let pair: TenantPair, A: string, promo: string, notice: string;
  const owner = () => pair.a.users.owner;
  const choose = (marketing: boolean, api = false, account = A) => q(`INSERT INTO consent_settings(account_id,marketing_enabled,api_opt_out_enabled) VALUES($1,$2,$3)
    ON CONFLICT(account_id) DO UPDATE SET marketing_enabled=$2, api_opt_out_enabled=$3`, [account, marketing, api]);
  const person = async (optedOut = false) => {
    const id = (await q('INSERT INTO contacts(account_id,user_id,name,phone,opted_out_at) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [A, owner().userId, 'Asha', phone(), optedOut ? new Date() : null]))[0].id as string;
    const conversation = (await q("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id",
      [A, owner().userId, id, pair.a.whatsappConfigId]))[0].id as string;
    return { id, conversation, phone: (await q('SELECT phone FROM contacts WHERE id=$1', [id]))[0].phone as string };
  };
  const campaign = async (templateName: string, people = 2) => (await createBroadcast(createAdminClient({ accountId: A, role: 'owner' }), A, owner().userId,
    { name: 'Offer', templateName, recipients: Array.from({ length: people }, () => ({ to: `+${phone()}` })) })).broadcastId;
  const pass = (id: string, payload: Record<string, unknown> = {}) => handleJob({ id: randomUUID(), type: 'broadcast.dispatch', tenant_id: A,
    payload: { broadcastId: id, ...payload }, attempts: 1, max_attempts: 5, lease_token: randomUUID() });
  const state = async (id: string) => (await q('SELECT status, pause_reason FROM broadcasts WHERE id=$1', [id]))[0];
  const people = async (id: string) => (await q('SELECT status FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY status', [id])).map((r) => r.status);
  const resume = async (id: string, body: unknown = {}) => {
    const { POST } = await import('@/app/api/whatsapp/broadcast/[id]/resume/route');
    return callRoute(POST, await signedRequest(owner(), 'POST', `/api/whatsapp/broadcast/${id}/resume`, body), { id });
  };
  /** A run of start > template step > end, taken up at the template step. */
  const flowRun = async (p: { id: string; conversation: string }) => {
    const flow = randomUUID(), run = randomUUID();
    await q("INSERT INTO flows(id,account_id,user_id,name,status,trigger_type,entry_node_id) VALUES($1,$2,$3,'Offer','active','manual','start')", [flow, A, owner().userId]);
    for (const [key, type, cfg] of [['start', 'start', { next_node_key: 'offer' }], ['offer', 'send_template', { template_name: 'promo', language: 'en_US', next_node_key: 'done' }], ['done', 'end', {}]] as const)
      await q('INSERT INTO flow_nodes(account_id,flow_id,node_key,node_type,config) VALUES($1,$2,$3,$4,$5)', [A, flow, key, type, JSON.stringify(cfg)]);
    await q(`INSERT INTO flow_runs(id,account_id,flow_id,user_id,contact_id,conversation_id,status,current_node_key,transition_seq,delay_until,started_at,last_advanced_at)
      VALUES($1,$2,$3,$4,$5,$6,'active','offer',1,now(),now(),now())`, [run, A, flow, owner().userId, p.id, p.conversation]);
    await withJobScope({ accountId: A, role: 'owner' }, () => handleFlowTimer({ accountId: A, runId: run, nodeKey: 'offer', seq: 1, kind: 'delay' }));
    return {
      run: (await q('SELECT status, end_reason FROM flow_runs WHERE id=$1', [run]))[0],
      events: await q("SELECT event_type, payload->>'reason' AS reason FROM flow_run_events WHERE flow_run_id=$1 AND event_type IN ('limit_reached','error')", [run]),
    };
  };
  const SKIPPED_FLOW = { run: { status: 'completed', end_reason: 'end_node' }, events: [{ event_type: 'limit_reached', reason: 'marketing_off' }] };
  const wizard = async (path: 'create' | 'test', body: Record<string, unknown>) => {
    const { POST } = path === 'create' ? await import('@/app/api/broadcasts/create/route') : await import('@/app/api/broadcasts/test/route');
    return callRoute(POST, await signedRequest(owner(), 'POST', `/api/broadcasts/${path}`, body));
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'marketing-off' });
    A = pair.a.accountId;
    for (const [name, category] of [['promo', 'Marketing'], ['notice', 'Utility']])
      for (const t of [pair.a, pair.b]) {
        const [row] = await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
          VALUES($1,$2,$3,'en_US',$4,'APPROVED','Hello') RETURNING id`, [t.accountId, t.users.owner.userId, name, category]);
        if (t === pair.a) { if (name === 'promo') promo = row.id; else notice = row.id; }
      }
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    meta.send.mockReset().mockImplementation(async () => ({ messageId: `wamid.${randomUUID()}` }));
    await choose(false);
  });
  afterEach(() => { pacing.during = async () => {}; vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      const ids = [pair.a.accountId, pair.b.accountId];
      await q('DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[])', [ids]);
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [ids]);
      await cleanupTenants(ids);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('keeps both choices when a save leaves them out, refuses anything but true or false, and records them', async () => {
    const { GET, PUT } = await import('@/app/api/account/consent-settings/route');
    const path = '/api/account/consent-settings';
    const put = async (body: unknown) => callRoute(PUT, await signedRequest(pair.a.users.admin, 'PUT', path, body));
    expect((await (await put({ marketing_enabled: false, api_opt_out_enabled: true })).json()).settings).toMatchObject({ marketing_enabled: false, api_opt_out_enabled: true });
    // An older app, or a website tab opened before: only what it knows.
    expect((await put({ opt_out_keywords: ['basta'] })).status).toBe(200);
    expect((await (await callRoute(GET, await signedRequest(pair.a.users.viewer, 'GET', path))).json()).settings)
      .toMatchObject({ opt_out_keywords: ['basta'], marketing_enabled: false, api_opt_out_enabled: true });
    expect((await put({ marketing_enabled: null })).status).toBe(400);
    expect((await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='consent_settings.updated' ORDER BY created_at DESC LIMIT 1", [A]))[0].metadata)
      .toMatchObject({ marketing_enabled: false, api_opt_out_enabled: true });
    // Never saved: as every workspace was before.
    const b = await callRoute(PUT, await signedRequest(pair.b.users.owner, 'PUT', path, { opt_out_keywords: ['fin'] }));
    expect((await b.json()).settings).toMatchObject({ marketing_enabled: true, api_opt_out_enabled: false });
  });

  it('refuses a new marketing campaign and a test send with the code, and takes a utility one', async () => {
    const input = (templateId: string) => ({ name: `Offer ${randomUUID()}`, templateId, audience: { type: 'all' }, variables: {} });
    const refused = await wizard('create', input(promo));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'marketing_off', error: expect.any(String) });
    expect((await wizard('create', input(notice))).status).toBe(202);
    const test = (templateId: string) => wizard('test', { templateId, phones: [`+${phone()}`], variables: {} });
    const refusedTest = await test(promo);
    expect(refusedTest.status).toBe(409);
    expect(await refusedTest.json()).toMatchObject({ code: 'marketing_off' });
    expect(meta.send).not.toHaveBeenCalled();
    expect((await test(notice)).status).toBe(200);
    expect(meta.send).toHaveBeenCalledOnce();
  });

  it('pauses a queued campaign, refuses Resume while off, and sends to each person once afterwards', async () => {
    await choose(true);
    const id = await campaign('promo'), utility = await campaign('notice');
    await choose(false);
    await pass(id);
    await pass(id);
    await pass(utility);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await people(utility)).toEqual(['sent', 'sent']);
    expect(await state(id)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
    expect(await people(id)).toEqual(['pending', 'pending']);
    expect(await q('SELECT 1 FROM outbound_intents WHERE idempotency_key LIKE $1', [`${A}:broadcast:${id}:%`])).toEqual([]);
    expect(await q("SELECT metadata->>'reason' AS reason FROM audit_logs WHERE action='campaigns.paused_by_setting' AND resource_id=$1", [id])).toEqual([{ reason: 'marketing_off' }]);
    expect((await q('SELECT count(*)::int AS n FROM notifications WHERE link=$1 AND user_id=$2', [`/broadcasts/${id}`, owner().userId]))[0].n).toBe(1);
    const refused = await resume(id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'marketing_off' });
    await choose(true);
    expect((await resume(id)).status).toBe(202);
    expect(await state(id)).toEqual({ status: 'sending', pause_reason: null });
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(4);
    expect(await people(id)).toEqual(['sent', 'sent']);
  });

  it('stops a campaign that is already sending at the next person', async () => {
    await choose(true);
    const id = await campaign('promo', 3);
    meta.send.mockImplementationOnce(async () => { await choose(false); return { messageId: `wamid.${randomUUID()}` }; });
    await pass(id);
    expect(meta.send).toHaveBeenCalledOnce();
    expect(await state(id)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
    expect(await people(id)).toEqual(['pending', 'pending', 'sent']);
  });

  it('refuses Send now for a scheduled campaign and leaves its time', async () => {
    await choose(true);
    const id = await campaign('promo');
    const at = new Date(Date.now() + 3_600_000);
    await q("UPDATE broadcasts SET status='scheduled', scheduled_at=$2 WHERE id=$1", [id, at]);
    await choose(false);
    const { startScheduledNow } = await import('@/lib/broadcasts/schedule');
    await expect(startScheduledNow(owner().context, id)).rejects.toMatchObject({ status: 409, code: 'marketing_off' });
    expect((await q('SELECT status, scheduled_at FROM broadcasts WHERE id=$1', [id]))[0]).toEqual({ status: 'scheduled', scheduled_at: at });
  });

  it('refuses the public API campaigns before anyone is stored', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [A]))[0].n;
    await expect(campaign('promo')).rejects.toMatchObject({ code: 'marketing_off', status: 409 });
    const api = await createApiCampaign(owner().context, { name: 'API', templateId: promo });
    await expect(addApiCampaignRecipients(createAdminClient({ accountId: A, role: 'owner' }), A, owner().userId, api.id, [{ to: `+${phone()}` }]))
      .rejects.toMatchObject({ code: 'marketing_off', status: 409 });
    expect((await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [A]))[0].n).toBe(before);
  });

  it('refuses a marketing template from the chat and the public API, never a utility one', async () => {
    const p = await person();
    const { POST: chat } = await import('@/app/api/whatsapp/send/route');
    const { POST: api } = await import('@/app/api/v1/messages/route');
    const fromChat = async (name: string) => callRoute(chat, await signedRequest(owner(), 'POST', '/api/whatsapp/send',
      { conversation_id: p.conversation, message_type: 'template', template_name: name, template_language: 'en_US' }));
    const fromApi = (name: string) => callRoute(api, apiKeyRequest(pair.a.apiKey, 'POST', '/api/v1/messages',
      { to: `+${p.phone}`, type: 'template', template: { name, language: 'en_US' } }));
    const refused = await fromChat('promo');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'marketing_off' });
    const refusedApi = await fromApi('promo');
    expect(refusedApi.status).toBe(409);
    expect(await refusedApi.json()).toMatchObject({ error: { code: 'marketing_off' } });
    expect(meta.send).not.toHaveBeenCalled();
    expect((await fromChat('notice')).status).toBe(200);
    expect((await fromApi('notice')).status).toBeLessThan(300);
    expect(meta.send).toHaveBeenCalledTimes(2);
  });

  it('skips a rule, sequence, flow and store step and carries on; the shared sender itself refuses too', async () => {
    const p = await person();
    const args = { accountId: A, userId: owner().userId, conversationId: p.conversation, contactId: p.id, language: 'en_US', params: [] };
    await expect(engineSendTemplate({ ...args, templateName: 'promo' })).rejects.toMatchObject({ name: 'ConsentSuppressedError', message: expect.stringContaining('switched off') });

    await q('DELETE FROM automations WHERE account_id=$1', [A]);
    const rule = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
      VALUES($1,$2,'Offer','new_message_received','{}',true) RETURNING id`, [A, owner().userId]))[0].id;
    for (const [i, [type, config]] of [['send_template', { template_name: 'promo', language: 'en_US' }], ['update_contact_field', { field: 'company', value: 'after' }]].entries())
      await q('INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,$3,$4,$5)', [A, rule, type, JSON.stringify(config), i]);
    await withJobScope({ accountId: A, role: 'owner' }, () => runAutomationsForTrigger({
      accountId: A, channel: 'whatsapp', triggerType: 'new_message_received', contactId: p.id, context: { message_text: 'hi', conversation_id: p.conversation } }));
    expect((await q('SELECT steps_executed FROM automation_logs WHERE automation_id=$1', [rule]))[0].steps_executed)
      .toMatchObject([{ status: 'skipped', detail: 'template skipped: marketing messages are switched off' }, { status: 'success' }]);
    expect((await q('SELECT company FROM contacts WHERE id=$1', [p.id]))[0].company).toBe('after');

    const sequence = await createSequence(owner().context, `Offer ${randomUUID().slice(0, 6)}`, 'whatsapp');
    await addMessage(owner().context, sequence.id, { kind: 'whatsapp', step: { text: null, media: null, template: { name: 'promo', language: 'en_US', params: [] } } });
    await sequenceSubscriptions.subscribe(A, p.id, sequence.id);
    await runDueSequences(A, new Date(Date.now() + 60_000));
    expect(await q('SELECT status, reason FROM sequence_message_sends WHERE contact_id=$1', [p.id])).toEqual([{ status: 'skipped', reason: 'marketing_off' }]);

    expect(await flowRun(p)).toEqual(SKIPPED_FLOW);

    await q(`INSERT INTO commerce_event_rules(account_id,source,event,enabled,template_name,template_language,delay_minutes,variable_map)
      VALUES($1,'woocommerce','order_paid',true,'promo','en_US',0,'{}')`, [A]);
    const { eventId } = await withTenant({ accountId: A, role: 'owner' }, (tx) => recordCommerceEvent(tx, {
      accountId: A, source: 'woocommerce', event: 'order_paid', payload: {}, dedupeKey: randomUUID(), phone: `+${p.phone}`, marketingConsent: true,
    }), getWorkerPrisma());
    await handleCommerceEventJob(A, { eventId });
    expect((await q('SELECT status, reason FROM commerce_events WHERE id=$1', [eventId]))[0]).toEqual({ status: 'skipped', reason: 'marketing_off' });
    expect(meta.send).not.toHaveBeenCalled();
  });

  it('refuses a public API marketing message to a contact who opted out only when the workspace asked for it', async () => {
    const p = await person(true);
    const { POST } = await import('@/app/api/v1/messages/route');
    const send = (name: string) => callRoute(POST, apiKeyRequest(pair.a.apiKey, 'POST', '/api/v1/messages', { to: `+${p.phone}`, type: 'template', template: { name, language: 'en_US' } }));
    await choose(true, true);
    const refused = await send('promo');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'contact_opted_out' } });
    expect(meta.send).not.toHaveBeenCalled();
    expect((await send('notice')).status).toBeLessThan(300);
    // As before the setting existed.
    await choose(true, false);
    expect((await send('promo')).status).toBeLessThan(300);
    expect(meta.send).toHaveBeenCalledTimes(2);
    // Its own campaigns leave them out either way.
    await expect(createBroadcast(createAdminClient({ accountId: A, role: 'owner' }), A, owner().userId,
      { name: 'Offer', templateName: 'promo', recipients: [{ to: `+${p.phone}` }] })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('refuses a template that is not synced here while marketing is off, asks to sync it, and sends it as before when it is on', async () => {
    // 'ghost' was never synced; of 'regional' only another language was, and that one is a utility template.
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text)
      VALUES($1,$2,'regional','hi','Utility','APPROVED','Hello')`, [A, owner().userId]);
    // A teammate's message pauses the bot in that chat, so the automatic send has its own.
    const p = await person(), other = await person();
    const { POST: chat } = await import('@/app/api/whatsapp/send/route');
    const { POST: api } = await import('@/app/api/v1/messages/route');
    const { POST: apiCampaign } = await import('@/app/api/v1/broadcasts/route');
    const fromChat = async (name: string) => callRoute(chat, await signedRequest(owner(), 'POST', '/api/whatsapp/send',
      { conversation_id: p.conversation, message_type: 'template', template_name: name, template_language: 'en_US' }));
    const fromApi = (name: string) => callRoute(api, apiKeyRequest(pair.a.apiKey, 'POST', '/api/v1/messages',
      { to: `+${p.phone}`, type: 'template', template: { name, language: 'en_US' } }));
    const fromApiCampaign = (name: string) => callRoute(apiCampaign, apiKeyRequest(pair.a.apiKey, 'POST', '/api/v1/broadcasts',
      { name: 'Offer', template_name: name, template_language: 'en_US', recipients: [{ to: `+${phone()}` }] }));
    const automatic = (templateName: string) => withJobScope({ accountId: A, role: 'owner' }, () => engineSendTemplate({ accountId: A, userId: owner().userId, conversationId: other.conversation,
      contactId: other.id, language: 'en_US', params: [], templateName }));
    const contacts = async () => (await q('SELECT count(*)::int AS n FROM contacts WHERE account_id=$1', [A]))[0].n;
    const before = await contacts();
    for (const name of ['ghost', 'regional']) {
      const refused = await fromChat(name);
      expect(refused.status, name).toBe(409);
      expect(await refused.json()).toMatchObject({ code: 'template_not_synced', error: expect.stringContaining('Sync this template') });
      for (const send of [fromApi, fromApiCampaign]) {
        const answer = await send(name);
        expect(answer.status, name).toBe(409);
        expect(await answer.json()).toMatchObject({ error: { code: 'template_not_synced', message: expect.stringContaining('Sync this template') } });
      }
      await expect(automatic(name)).rejects.toMatchObject({ reason: 'marketing_off', message: expect.stringContaining('Sync this template') });
    }
    expect(await contacts()).toBe(before);
    expect(meta.send).not.toHaveBeenCalled();

    await choose(true);
    for (const name of ['ghost', 'regional']) {
      expect((await fromChat(name)).status, name).toBe(200);
      expect((await fromApi(name)).status, name).toBeLessThan(300);
      expect((await fromApiCampaign(name)).status, name).toBe(202);
      await automatic(name);
    }
    expect(meta.send).toHaveBeenCalledTimes(6);
  });

  it('skips a flow step when marketing goes off between its check and its send: the flow goes on and nobody is alerted', async () => {
    await choose(true);
    const p = await person();
    const alerts = async () => (await q('SELECT count(*)::int AS n FROM notifications WHERE account_id=$1', [A]))[0].n;
    const before = await alerts();
    pacing.during = async () => { await choose(false); };
    expect(await flowRun(p)).toEqual(SKIPPED_FLOW);
    expect(meta.send).not.toHaveBeenCalled();
    expect(await q('SELECT 1 FROM messages WHERE conversation_id=$1', [p.conversation])).toEqual([]);
    expect(await alerts()).toBe(before);
  });

  it('pauses nothing when marketing is on again by the time the pause runs', async () => {
    await choose(true);
    const id = await campaign('promo'), other = await campaign('promo');
    expect(await pauseForMarketingOff(A, id)).toBe(false);
    for (const c of [id, other]) expect(await state(c)).toEqual({ status: 'sending', pause_reason: null });
    await choose(false);
    expect(await pauseForMarketingOff(A, id)).toBe(true);
    for (const c of [id, other]) expect(await state(c)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
  });

  it('skips a rule step whose template is not synced and carries on', async () => {
    const p = await person();
    await q('DELETE FROM automations WHERE account_id=$1', [A]);
    const rule = (await q(`INSERT INTO automations(account_id,user_id,name,trigger_type,trigger_config,is_active)
      VALUES($1,$2,'Offer','new_message_received','{}',true) RETURNING id`, [A, owner().userId]))[0].id;
    for (const [i, [type, config]] of [['send_template', { template_name: 'ghost', language: 'en_US' }], ['update_contact_field', { field: 'company', value: 'after' }]].entries())
      await q('INSERT INTO automation_steps(account_id,automation_id,step_type,step_config,position) VALUES($1,$2,$3,$4,$5)', [A, rule, type, JSON.stringify(config), i]);
    await withJobScope({ accountId: A, role: 'owner' }, () => runAutomationsForTrigger({
      accountId: A, channel: 'whatsapp', triggerType: 'new_message_received', contactId: p.id, context: { message_text: 'hi', conversation_id: p.conversation } }));
    expect((await q('SELECT steps_executed FROM automation_logs WHERE automation_id=$1', [rule]))[0].steps_executed)
      .toMatchObject([{ status: 'skipped', detail: expect.stringContaining('sync it from Meta first') }, { status: 'success' }]);
    expect(meta.send).not.toHaveBeenCalled();
  });

  it('pauses a running campaign whose template is not synced, and Resume and Send now ask to sync it', async () => {
    await choose(true);
    const id = await campaign('ghost'), later = await campaign('ghost');
    await q("UPDATE broadcasts SET status='scheduled', scheduled_at=now() + interval '1 hour' WHERE id=$1", [later]);
    await choose(false);
    await pass(id);
    expect(meta.send).not.toHaveBeenCalled();
    expect(await state(id)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
    const refused = await resume(id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'template_not_synced', error: expect.stringContaining('Sync this template') });
    const { startScheduledNow } = await import('@/lib/broadcasts/schedule');
    await expect(startScheduledNow(owner().context, later)).rejects.toMatchObject({ status: 409, code: 'template_not_synced' });
    // Synced, and it is a utility template: it goes although marketing is still off.
    await q(`INSERT INTO message_templates(account_id,user_id,name,language,category,status,body_text) VALUES($1,$2,'ghost','en','Utility','APPROVED','Hello')`, [A, owner().userId]);
    expect((await resume(id)).status).toBe(202);
    await pass(id);
    expect(await people(id)).toEqual(['sent', 'sent']);
    await q("DELETE FROM message_templates WHERE account_id=$1 AND name='ghost'", [A]);
  });

  it('pauses every campaign that is sending marketing together, with one alert', async () => {
    await q("UPDATE broadcasts SET status='cancelled' WHERE account_id=$1 AND status='sending'", [A]);
    await q('DELETE FROM notifications WHERE account_id=$1', [A]);
    await choose(true);
    const first = await campaign('promo'), second = await campaign('promo'), utility = await campaign('notice'), api = await campaign('promo');
    await q("UPDATE broadcasts SET kind='api' WHERE id=$1", [api]);
    await choose(false);
    await pass(first);
    await pass(second);
    for (const id of [first, second]) expect(await state(id)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
    // Idle API campaigns need no Resume later: their batches are refused while marketing is off.
    for (const id of [utility, api]) expect(await state(id)).toEqual({ status: 'sending', pause_reason: null });
    const told = await q("SELECT link, body FROM notifications WHERE account_id=$1 AND user_id=$2 AND title LIKE 'Campaign paused%'", [A, owner().userId]);
    expect(told).toEqual([{ link: '/broadcasts', body: expect.stringContaining('2 campaigns paused') }]);
    await q("UPDATE broadcasts SET status='cancelled' WHERE id=ANY($1::uuid[])", [[first, second, utility, api]]);
  });

  const apiCampaign = async () => {
    const { POST } = await import('@/app/api/v1/broadcasts/[id]/recipients/route');
    const { id } = await createApiCampaign(owner().context, { name: 'API', templateId: promo });
    const add = async (to = `+${phone()}`) => callRoute(POST, apiKeyRequest(pair.a.apiKey, 'POST', `/api/v1/broadcasts/${id}/recipients`, { recipients: [{ to }] }), { id });
    const stored = async () => (await q(`SELECT (SELECT count(*)::int FROM contacts WHERE account_id=$1) AS contacts,
      (SELECT count(*)::int FROM broadcast_recipients WHERE broadcast_id=$2) AS recipients,
      (SELECT count(*)::int FROM jobs WHERE tenant_id=$1 AND payload->>'broadcastId'=$2::text) AS jobs`, [A, id]))[0];
    const pauseFor = (reason: string | null) => q("UPDATE broadcasts SET status='paused', pause_reason=$2, paused_at=now() WHERE id=$1", [id, reason]);
    return { id, add, stored, pauseFor };
  };

  it('refuses people for an API campaign paused by the workspace\'s own setting, and stores nothing', async () => {
    await choose(true);
    const { id, add, stored, pauseFor } = await apiCampaign();
    const before = await stored();
    for (const reason of ['marketing_off', 'category_changed']) {
      await pauseFor(reason);
      const refused = await add();
      expect(refused.status, reason).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: 'campaign_paused', message: expect.stringContaining('Resume it') } });
    }
    expect(await stored()).toEqual(before);
    expect((await resume(id)).status).toBe(202);
    expect((await add()).status).toBe(202);
    await pass(id);
    expect(meta.send).toHaveBeenCalledOnce();
  });

  it('refuses a batch when the setting pauses the API campaign while the batch is being added', async () => {
    await choose(true);
    const { id, add } = await apiCampaign();
    const client = await fixtureOwnerPool().connect();
    try {
      await client.query('BEGIN');
      await client.query("UPDATE broadcasts SET status='paused', pause_reason='marketing_off', paused_at=now() WHERE id=$1", [id]);
      // The batch still reads the campaign as open, and then waits for its row.
      const adding = add();
      await vi.waitFor(async () => expect(await q("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%total_recipients AS total%'")).toHaveLength(1), { timeout: 20_000, interval: 50 });
      await client.query('COMMIT');
      const refused = await adding;
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: 'campaign_paused' } });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await people(id)).toEqual([]);
  });

  it('keeps taking people for an API campaign paused for any other reason, and sends to them after Resume', async () => {
    // The same with the switch on or off.
    for (const flag of ['true', '']) {
      vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', flag);
      await choose(true);
      const { id, add, pauseFor } = await apiCampaign();
      const reasons = ['spam_limit', 'payment_issue', 'template_unavailable', 'cost_cap'];
      for (const reason of reasons) {
        await pauseFor(reason);
        const answer = await add();
        expect(answer.status, reason).toBe(202);
        expect(await answer.json()).toMatchObject({ data: { accepted: 1 } });
      }
      meta.send.mockClear();
      await pauseFor('spam_limit');
      await pass(id);
      expect(meta.send).not.toHaveBeenCalled();
      expect(await people(id)).toEqual(reasons.map(() => 'pending'));
      expect((await resume(id)).status).toBe(202);
      await pass(id);
      expect(meta.send).toHaveBeenCalledTimes(reasons.length);
      expect(await people(id)).toEqual(reasons.map(() => 'sent'));
    }
  });

  it('with the send guard on: nothing waits for quiet hours, and no weekly slot is used or kept', async () => {
    vi.stubEnv('SEND_GUARD_ENABLED', 'true');
    await q(`INSERT INTO send_guard_settings(account_id,weekly_marketing_limit,quiet_hours_enabled) VALUES($1,1,false)
      ON CONFLICT(account_id) DO UPDATE SET weekly_marketing_limit=1, quiet_hours_enabled=false`, [A]);
    const slots = async () => (await q('SELECT count(*)::int AS n FROM send_guard_ledger WHERE account_id=$1', [A]))[0].n;
    await choose(true);
    const id = await campaign('promo');
    await choose(false);
    const p = await person();
    const guarded = (category?: string) => checkSendGuard({ accountId: A, contactId: p.id, category, key: randomUUID(), source: 'automation' });
    await pass(id);
    expect(await state(id)).toEqual({ status: 'paused', pause_reason: 'marketing_off' });
    expect(await guarded('Marketing')).toEqual({ kind: 'skip', reason: 'marketing_off' });
    expect(await guarded()).toEqual({ kind: 'skip', reason: 'marketing_off', unsynced: true });
    expect(await guarded('Utility')).toEqual({ kind: 'allow', reserved: false });
    // Quiet the whole day but one minute: marketing off still answers first, so no step waits for a send that cannot happen.
    const now = new Date();
    const minute = (now.getUTCHours() * 60 + now.getUTCMinutes() + 720) % 1440;
    await q("UPDATE send_guard_settings SET quiet_hours_enabled=true, quiet_start=$2, quiet_end=$3 WHERE account_id=$1", [A, (minute + 1) % 1440, minute]);
    expect(await guarded('Marketing')).toEqual({ kind: 'skip', reason: 'marketing_off' });
    await q('UPDATE send_guard_settings SET quiet_hours_enabled=false WHERE account_id=$1', [A]);
    expect(await slots()).toBe(0);
    expect(meta.send).not.toHaveBeenCalled();
    // On again: each person's one slot is still free.
    await choose(true);
    expect((await resume(id)).status).toBe(202);
    await pass(id);
    expect(await people(id)).toEqual(['sent', 'sent']);
    expect(await slots()).toBe(2);
    await q('DELETE FROM send_guard_settings WHERE account_id=$1', [A]);
  });

  it('leaves another workspace alone, and everything as before with the switch off', async () => {
    const other = await createBroadcast(createAdminClient({ accountId: pair.b.accountId, role: 'owner' }), pair.b.accountId, pair.b.users.owner.userId,
      { name: 'Offer', templateName: 'promo', recipients: [{ to: `+${phone()}` }] });
    expect(other.broadcastId).toBeTruthy();
    vi.stubEnv('WHATSAPP_CONSENT_SETTINGS_ENABLED', '');
    const id = await campaign('promo');
    await pass(id);
    expect(meta.send).toHaveBeenCalledTimes(2);
    expect(await people(id)).toEqual(['sent', 'sent']);
  });
});
