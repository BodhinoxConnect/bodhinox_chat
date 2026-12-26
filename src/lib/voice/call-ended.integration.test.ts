// ca2-e on PostgreSQL through the real roles: what an AI phone call leaves when it has ended and is confirmed. One event and one CRM job per
// call in either order, what the webhooks hold, the field that waits, and the alert for owners and admins. Only the AI provider is replaced.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai/config', async (original) => ({
  ...await original<typeof import('@/lib/ai/config')>(),
  loadAiConfig: async () => ({ provider: 'openai', model: 'gpt-test', apiKey: 'test', keySource: 'platform' }),
}));
const notify = vi.hoisted(() => ({ fail: false, before: null as null | (() => Promise<void>) }));
vi.mock('@/lib/inbox/notify', async (original) => {
  const real = await original<typeof import('@/lib/inbox/notify')>();
  return { ...real, createNotification: async (...args: Parameters<typeof real.createNotification>) => {
    if (notify.fail) throw new Error('refused: words of the call');
    await notify.before?.();
    return real.createNotification(...args);
  } };
});

import { setAiTransportForTests } from '@/lib/ai/generate';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { handleEventDispatchJob } from '@/lib/events/dispatch';
import { retryCrmLog } from '@/lib/integrations/crm/log';
import { handleJob } from '@/lib/jobs/handlers';
import type { Job } from '@/lib/jobs/queue';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { WEBHOOK_SAMPLE_DATA } from '@/lib/webhooks/samples';
import type { WebhookEvent } from '@/lib/webhooks/events';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool } from '@/test/tenancy/fixtures';
import { answered, claimedCall, finish, grantCall, postVoice, q, resetVoice, setUpVoice, turn, VOICE_TEST_SECRET, type VoiceTenant } from '@/test/tenancy/voice';
import { callEndedTx } from './call-ended';
import { deleteVoiceCall } from './delete-call';
import { alertEmergency } from './emergency-alert';
import { runVoicePostcall } from './postcall';
import { persistProviderReceipts, receiptDedupeKey } from './provider-receipts';
import { runVoiceStatus } from './provider-status';

interface Stored { id: string; type: string; subject_kind: string; subject_id: string; contact_id: string | null; data: Record<string, unknown>; dedupe_key: string }
const EVENTS = ['voice_call.completed', 'voice_call.missed', 'voice_field.proposed'];

describe.skipIf(!fixtureDatabaseUrls())('the end of an AI phone call on PostgreSQL (ca2-e)', { timeout: 120_000 }, () => {
  let a: VoiceTenant, b: VoiceTenant;
  const connections = new Map<string, string>();
  let answer: Record<string, unknown>;

  beforeAll(async () => {
    const pair = await createTenantPair({ label: 'voiceended' });
    a = await setUpVoice(pair.a); b = await setUpVoice(pair.b);
    for (const t of [a, b]) {
      connections.set(t.accountId, (await q<{ id: string }>(`INSERT INTO crm_connections(account_id, provider, credentials_enc, external_account_id, external_label, status, connected_by, push_new_contacts, log_calls)
        VALUES($1, 'hubspot', 'test-only', '4242', 'Shop portal', 'active', $2, false, true) RETURNING id::text`, [t.accountId, t.users.owner.userId]))[0].id);
      await q("INSERT INTO webhook_endpoints(account_id, url, secret, events, is_active) VALUES($1, 'https://hooks.example.com/voice', 'test-only', $2, true)", [t.accountId, EVENTS]);
    }
  }, 60_000);
  afterAll(async () => { setAiTransportForTests(null); await cleanupTenants([a.accountId, b.accountId]); await closeFixture(); await disconnectDatabases(); });
  beforeEach(async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true'); vi.stubEnv('VOICE_CAPTURE_ENABLED', 'true'); vi.stubEnv('AI_ENABLED', 'true'); vi.stubEnv('VOICE_INTERNAL_SECRET', VOICE_TEST_SECRET);
    notify.fail = false; notify.before = null;
    await resetVoice([a, b]);
    const ids = [[a.accountId, b.accountId]];
    await q("UPDATE account_entitlement_overrides SET features = '{\"voice_agent\":true,\"api_access\":true}' WHERE account_id = ANY($1::uuid[])", ids);
    for (const table of ['domain_events', 'notifications', 'notification_push_queue', 'notification_email_queue', 'notification_preferences', 'crm_sync_log', 'audit_logs', 'usage_events', 'usage_counters', 'ai_usage_log']) await q(`DELETE FROM ${table} WHERE account_id = ANY($1::uuid[])`, ids);
    await q('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', ids);
    await q("UPDATE voice_agent_profiles SET capture_fields = '{name,city}', capture_auto_write = false WHERE account_id = ANY($1::uuid[])", ids);
    answer = { summary: 'Caller asked about prices.', outcome: 'interested', sentiment: 'positive', callback_at: null, danger: false, fields: [] };
    setAiTransportForTests({ chat: async () => ({ text: JSON.stringify(answer), usage: null }) } as never);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  const PHONE = () => `9199${Math.floor(Math.random() * 1e8).toString().padStart(8, '0')}`;
  async function person(t: VoiceTenant, linked = true) {
    const phone = PHONE();
    const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id, user_id, phone, name) VALUES($1, $2, $3, 'Asha Secretname') RETURNING id::text", [t.accountId, t.users.owner.userId, phone]);
    if (linked) await q("INSERT INTO crm_record_links(account_id, connection_id, contact_id, external_object, external_id, origin) VALUES($1, $2, $3, 'contact', $4, 'found')",
      [t.accountId, connections.get(t.accountId), id, `9${id.slice(0, 8)}`]);
    return { id, phone };
  }
  interface Made { status?: string; channel?: string; answered?: boolean; ended?: boolean; confirmed?: boolean; contactId?: string | null; direction?: string; talk?: string[] }
  async function call(t: VoiceTenant, o: Made = {}): Promise<string> {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, agent_id, line_id, contact_id, livekit_call_id, max_call_seconds,
        started_at, answered_at, ended_at, provider_confirmed_at, end_reason)
      VALUES($1, $2, $3, $4, $5, $6, $7, $8, 300, now() - interval '3 minutes', CASE WHEN $9::boolean THEN now() - interval '2 minutes' END,
        CASE WHEN $10::boolean THEN now() END, CASE WHEN $11::boolean THEN now() END, 'silence') RETURNING id::text`,
    [t.accountId, o.channel ?? 'pstn', o.direction ?? 'inbound', o.status ?? 'completed', t.agentId, o.channel === 'web_test' ? null : t.lineId, o.contactId ?? null, randomUUID(), o.answered ?? true, o.ended ?? true, o.confirmed ?? true]);
    for (const [seq, content] of (o.talk ?? []).entries())
      await q('INSERT INTO voice_call_turns(account_id, call_id, seq, speaker, content) VALUES($1, $2, $3, $4, $5)', [t.accountId, id, seq, seq % 2 ? 'agent' : 'caller', content]);
    return id;
  }
  const ended = (t: VoiceTenant, callId: string) => withTenant({ accountId: t.accountId, role: 'owner' }, (tx) => callEndedTx(tx, t.accountId, callId), getWorkerPrisma());
  const events = (callId: string) => q<Stored>(`SELECT id::text, type, subject_kind, subject_id::text, contact_id::text, data, dedupe_key FROM domain_events
    WHERE subject_id = $1 ORDER BY occurred_at, type`, [callId]);
  const crmJobs = (callId: string) => q<{ payload: object; dedupe_key: string; lane_key: string; tenant_id: string; max_attempts: number; later: boolean }>(`SELECT payload, dedupe_key, lane_key, tenant_id::text, max_attempts,
      run_at BETWEEN now() + interval '90 seconds' AND now() + interval '121 seconds' AS later FROM jobs WHERE type = 'crm.sync' AND payload->>'subjectId' = $1`, [callId]);
  const dispatch = (t: VoiceTenant, event: Stored) => handleEventDispatchJob(t.accountId, { eventId: event.id });
  const deliveries = async (t: VoiceTenant) => (await q<{ body: string }>("SELECT payload->>'payload' AS body FROM jobs WHERE tenant_id = $1 AND type = 'webhook.delivery' ORDER BY created_at", [t.accountId]))
    .map(({ body }) => JSON.parse(body) as { event: WebhookEvent; channel?: string; data: Record<string, unknown> });
  const notices = (t: VoiceTenant) => q<{ user_id: string; type: string; title: string; body: string; link: string; contact_id: string | null; dedupe_key: string }>(
    'SELECT user_id::text, type, title, body, link, contact_id::text, dedupe_key FROM notifications WHERE account_id = $1 ORDER BY user_id', [t.accountId]);
  const summaries = async (callId: string) => (await q('SELECT 1 FROM voice_call_summaries WHERE call_id = $1', [callId])).length;
  /** Until a statement of another connection waits for a lock. */
  const waiting = () => vi.waitFor(async () => {
    expect(await q("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).not.toEqual([]);
  }, { timeout: 10_000, interval: 50 });
  const admins = (t: VoiceTenant) => [t.users.owner.userId, t.users.admin.userId].sort();

  describe('one event and one CRM job per call', () => {
    it('confirmed during the call, then ended: once, also when the end is sent again', async () => {
      const who = await person(a), live = await grantCall(a, { caller_number: `+${who.phone}` });
      await postVoice('turns', { turns: [turn(0)], events: [answered()] }, live.token);
      await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [live.callId]);
      expect(await events(live.callId)).toEqual([]);
      const end = finish({ last_seq: 0 });
      expect((await postVoice('finish', end, live.token)).status).toBe(200);
      await postVoice('finish', end, live.token);
      await ended(a, live.callId); await ended(b, live.callId);
      const [event, ...more] = await events(live.callId);
      expect(more).toEqual([]);
      expect(event).toMatchObject({ type: 'voice_call.completed', subject_kind: 'voice_call', contact_id: who.id, dedupe_key: `voice-call:${live.callId}:end` });
      expect(Object.keys(event.data).sort()).toEqual(['agent_id', 'answered_at', 'call_id', 'direction', 'duration_seconds', 'ended_at', 'line_id', 'started_at', 'status']);
      const conn = connections.get(a.accountId)!;
      expect(await crmJobs(live.callId)).toEqual([{ payload: { connectionId: conn, kind: 'call_log', subjectId: live.callId }, dedupe_key: `crm:${conn}:call_log:${live.callId}`,
        lane_key: `crm:${conn}`, tenant_id: a.accountId, max_attempts: 5, later: true }]);
    });
    it('ended, then confirmed by the phone company: nothing before the proof, once after it, whichever report comes again', async () => {
      const who = await person(a), started = new Date(), live = await grantCall(a, { caller_number: `+${who.phone}` });
      await postVoice('turns', { turns: [turn(0)], events: [answered()] }, live.token);
      expect((await postVoice('finish', finish({ last_seq: 0 }), live.token)).status).toBe(200);
      expect([await events(live.callId), await crmJobs(live.callId)]).toEqual([[], []]);
      const callUuid = `ended-${randomUUID()}`;
      try {
        for (const source of ['webhook', 'record'] as const) {
          // The line was made a moment ago; a report from before it belongs to nobody.
          await persistProviderReceipts(source, [{ callUuid, direction: 'inbound', lineNumber: a.number, callerNumber: who.phone, initiatedAt: started, answeredAt: started, endedAt: new Date(),
            durationSeconds: 1, hangupCode: 4000, hangupSource: 'customer' }]);
          const [{ id }] = await q<{ id: string }>('SELECT id::text FROM voice_webhook_receipts WHERE dedupe_key = $1', [receiptDedupeKey(source, callUuid)]);
          await runVoiceStatus({ receiptId: id, look: 0 });
          expect((await q('SELECT outcome FROM voice_webhook_receipts WHERE id = $1', [id]))[0].outcome).toBe('matched');
          expect((await events(live.callId)).map((e) => e.type)).toEqual(['voice_call.completed']);
          expect(await crmJobs(live.callId)).toHaveLength(1);
        }
      } finally {
        await q('DELETE FROM voice_webhook_receipts WHERE call_uuid = $1', [callUuid]);
        await q("DELETE FROM jobs WHERE type = 'voice.status' AND lane_key = $1", [`voice:${callUuid}`]);
      }
    });
    it.each<[string, Made, string | null]>([
      ['completed', {}, 'voice_call.completed'],
      ['failed after the answer', { status: 'failed' }, 'voice_call.completed'],
      ['missed', { status: 'missed', answered: false }, 'voice_call.missed'],
      ['failed before the answer', { status: 'failed', answered: false }, 'voice_call.missed'],
      ['unknown', { status: 'unknown' }, null],
      ['still running', { status: 'in_progress', ended: false }, null],
      ['not confirmed', { confirmed: false }, null],
      ['a browser test', { channel: 'web_test' }, null],
    ])('%s: %o gives %s', async (_name, made, type) => {
      const who = await person(a), id = await call(a, { ...made, contactId: who.id });
      await ended(a, id);
      expect((await events(id)).map((e) => e.type)).toEqual(type ? [type] : []);
      expect(await crmJobs(id)).toHaveLength(type ? 1 : 0);
    });
    it('a browser test that really ends, and any call while the switch is off, leave nothing', async () => {
      const { callId, claim } = await claimedCall(a);
      const { body } = await postVoice('claim', { claim, livekit_call_id: `RM_${randomBytes(6).toString('hex')}`, agent_instance_id: randomBytes(16).toString('base64url'), attempt: 1, service_version: 'test-1' });
      if (body.token) await postVoice('finish', finish(), body.token);
      const off = await call(a, { contactId: (await person(a)).id });
      await ended(a, callId);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      await ended(a, off);
      expect(await q('SELECT 1 FROM domain_events WHERE account_id = $1', [a.accountId])).toEqual([]);
      expect([await crmJobs(callId), await crmJobs(off)]).toEqual([[], []]);
    });
    it('no CRM job without a linked record, for a CRM that logs no calls, or for a call that its WhatsApp row logs; the event stays', async () => {
      const unlinked = await call(a, { contactId: (await person(a, false)).id }), nobody = await call(a), linked = (await person(a)).id;
      const conn = connections.get(a.accountId), quiet = await call(a, { contactId: linked }), whatsapp = await call(a, { contactId: linked, channel: 'whatsapp', confirmed: false });
      const [{ id: wa }] = await q<{ id: string }>(`INSERT INTO whatsapp_calls(account_id, whatsapp_config_id, meta_call_id, direction, status, contact_id, started_at, last_event_at)
        VALUES($1, $2, $3, 'inbound', 'completed', $4, now(), now()) RETURNING id::text`, [a.accountId, a.whatsappConfigId, `wacid.${randomUUID()}`, linked]);
      await q('UPDATE voice_calls SET whatsapp_call_id = $2 WHERE id = $1', [whatsapp, wa]);
      for (const id of [unlinked, nobody, whatsapp]) await ended(a, id);
      await q('UPDATE crm_connections SET log_calls = false WHERE id = $1', [conn]);
      await ended(a, quiet);
      await q('UPDATE crm_connections SET log_calls = true WHERE id = $1', [conn]);
      for (const id of [unlinked, nobody, whatsapp, quiet]) {
        expect(await events(id)).toHaveLength(1);
        expect(await crmJobs(id)).toEqual([]);
      }
      await q('DELETE FROM whatsapp_calls WHERE id = $1', [wa]);
    });
  });

  describe('webhooks', () => {
    const PRIVATE = /Asha|Secretname|Pune|Ravi|silence|private words|summary|quote|confidence|value|end_reason|919\d{9}/;
    it('each event goes out once with exactly the promised fields, and holds no number, name, word or value', async () => {
      const who = await person(a);
      const done = await call(a, { contactId: who.id, talk: ['private words, I live in Pune', 'You live in Pune, right?', 'Yes'] }), missed = await call(a, { status: 'missed', answered: false });
      answer.fields = [{ field: 'city', value: 'Pune', confidence: 0.95, turns: [0], quote: 'I live in Pune' }];
      await ended(a, done); await ended(a, missed);
      expect(await runVoicePostcall(a.accountId, done)).toBe('stored');
      const stored = [...await events(done), ...await events(missed)];
      expect(stored.map((e) => e.type).sort()).toEqual([...EVENTS].sort());
      for (const event of stored) { await dispatch(a, event); await dispatch(a, event); }
      const sent = await deliveries(a);
      expect(sent.map((d) => d.event).sort()).toEqual([...EVENTS].sort());
      for (const { event, data, channel } of sent) {
        expect(Object.keys(data), event).toEqual(Object.keys(WEBHOOK_SAMPLE_DATA[event]));
        expect(channel).toBeUndefined();
      }
      const [field] = await q<{ id: string }>('SELECT id::text FROM voice_captured_fields WHERE call_id = $1', [done]);
      expect(sent.find((d) => d.event === 'voice_field.proposed')!.data).toMatchObject({ call_id: done, field_id: field.id, field: 'city', reason: 'auto_off', contact_id: who.id });
      expect(sent.find((d) => d.event === 'voice_call.missed')!.data).toMatchObject({ call_id: missed, line_id: a.lineId, agent_id: a.agentId, answered_at: null, contact_id: null });
      expect(JSON.stringify([stored, sent])).not.toMatch(PRIVATE);
      expect(await deliveries(b)).toEqual([]);
    });
    it('an event that waited while the switch went off is dropped, as a WhatsApp call event is', async () => {
      const id = await call(a, { talk: ['I want to die'] });
      await ended(a, id);
      vi.stubEnv('VOICE_AGENT_ENABLED', '');
      await dispatch(a, (await events(id))[0]);
      expect([await deliveries(a), await notices(a)]).toEqual([[], []]);
    });
  });

  describe('a field that waits', () => {
    const talk = ['I am Ravi Kumar and I live in Pune', 'You live in Pune, right?', 'Yes'];
    const city = { field: 'city', value: 'Pune', confidence: 0.95, turns: [0], quote: 'I live in Pune' };
    const proposed = async (callId: string) => (await events(callId)).filter((e) => e.type === 'voice_field.proposed');
    it('tells it once, also when the job runs again; not without a contact, and not what was written', async () => {
      answer.fields = [city];
      const who = await person(a), waits = await call(a, { contactId: who.id, talk }), nobody = await call(a, { talk });
      for (const id of [waits, waits, nobody]) await runVoicePostcall(a.accountId, id);
      expect(await q('SELECT reason FROM voice_captured_fields WHERE call_id = $1', [nobody])).toEqual([{ reason: 'no_contact' }]);
      expect([await proposed(waits), await proposed(nobody)]).toMatchObject([[{ contact_id: who.id, subject_id: waits }], []]);
      await q('UPDATE voice_agent_profiles SET capture_auto_write = true WHERE account_id = $1', [a.accountId]);
      const written = await call(a, { contactId: who.id, talk });
      await runVoicePostcall(a.accountId, written);
      expect(await q('SELECT state FROM voice_captured_fields WHERE call_id = $1', [written])).toEqual([{ state: 'written' }]);
      expect(await proposed(written)).toEqual([]);
    });
  });

  describe('the alert', () => {
    const NOTICE = { type: 'handoff_unassigned', title: 'An AI phone call needs a person', body: 'Please open the call and read it now.' };
    it.each(['I want to die', 'मैं मरना चाहता हूँ', 'నాకు చనిపోవాలని ఉంది'])('"%s": owners and admins get one fixed notice, and nothing says why', async (words) => {
      const logged: string[] = [];
      for (const name of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
      const who = await person(a), id = await call(a, { contactId: who.id, talk: ['Hello', 'Good morning', words] });
      await ended(a, id);
      const [event] = await events(id);
      await dispatch(a, event); await dispatch(a, event);
      answer.danger = true;
      await runVoicePostcall(a.accountId, id);
      expect(await notices(a)).toEqual(admins(a).map((user_id) => ({ user_id, ...NOTICE, link: `/inbox/calls/ai/${id}`, contact_id: who.id, dedupe_key: `voice-alert:${id}` })));
      expect(await q('SELECT user_id::text FROM notification_push_queue WHERE account_id = $1 ORDER BY user_id', [a.accountId])).toEqual(admins(a).map((user_id) => ({ user_id })));
      expect(await notices(b)).toEqual([]);
      const audit = await q('SELECT action, metadata FROM audit_logs WHERE account_id = $1', [a.accountId]);
      expect(JSON.stringify(await notices(a)) + JSON.stringify(audit) + logged.join()).not.toMatch(/Asha|Secretname|danger|emergency|self_harm|die|मर|చని/);
      expect(logged.join()).not.toContain(id);
    });
    it('no alert for ordinary words, the agent\'s own, a browser test or an unconfirmed call', async () => {
      const calm = await call(a, { talk: ['What are your prices', 'I want to die', 'Thanks'] });
      await ended(a, calm);
      await dispatch(a, (await events(calm))[0]);
      answer.danger = true;
      for (const id of [await call(a, { confirmed: false, talk: ['I want to die'] }), await call(a, { channel: 'web_test', talk: ['I want to die'] })]) {
        await ended(a, id);
        await runVoicePostcall(a.accountId, id);
      }
      expect(await notices(a)).toEqual([]);
    });
    it('the reading model: only a plain true alerts; false, missing or unclear does not', async () => {
      for (const danger of [false, undefined, null, 'true', 1, 'unsure']) {
        answer.danger = danger;
        expect(await runVoicePostcall(a.accountId, await call(a, { talk: ['He keeps a rope ready', 'I see'] }))).toBe('stored');
      }
      expect(await notices(a)).toEqual([]);
      answer.danger = true;
      const id = await call(a, { talk: ['He keeps a rope ready', 'I see'] });
      expect(await runVoicePostcall(a.accountId, id)).toBe('stored');
      expect((await notices(a)).map((n) => [n.user_id, n.link])).toEqual(admins(a).map((user) => [user, `/inbox/calls/ai/${id}`]));
    });
    it('finds a turn that came after the end when the call is read, also when the model fails', async () => {
      const id = await call(a, { talk: ['Hello', 'Good morning'] });
      await ended(a, id);
      await dispatch(a, (await events(id))[0]);
      expect(await notices(a)).toEqual([]);
      await q("INSERT INTO voice_call_turns(account_id, call_id, seq, speaker, content) VALUES($1, $2, 2, 'caller', 'I want to die')", [a.accountId, id]);
      setAiTransportForTests({ chat: async () => { throw new Error('down'); } } as never);
      await expect(runVoicePostcall(a.accountId, id)).rejects.toThrow('voice_postcall_provider_error');
      expect(await notices(a)).toHaveLength(2);
    });
    it('an alert that fails stops neither the end of the call nor the webhook, says nothing of the call, and is tried again', async () => {
      const logged: string[] = [];
      for (const name of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
      notify.fail = true;
      const live = await grantCall(a);
      await postVoice('turns', { turns: [turn(0, 'I want to die')], events: [answered()] }, live.token);
      await q('UPDATE voice_calls SET provider_confirmed_at = now() WHERE id = $1', [live.callId]);
      expect((await postVoice('finish', finish({ last_seq: 0 }), live.token)).status).toBe(200);
      const [event] = await events(live.callId);
      await expect(dispatch(a, event)).rejects.toThrow(/^voice_call_check_failed$/);
      expect(await deliveries(a)).toHaveLength(1);
      // The reading of the call waits for the alert, before the model is asked.
      const asked = vi.fn(async () => ({ text: JSON.stringify(answer), usage: null }));
      setAiTransportForTests({ chat: asked } as never);
      await expect(runVoicePostcall(a.accountId, live.callId)).rejects.toThrow(/^voice_call_check_failed$/);
      expect(asked).not.toHaveBeenCalled();
      expect(await summaries(live.callId)).toBe(0);
      expect(logged.join()).not.toMatch(/words of the call|want to die/);
      notify.fail = false;
      await dispatch(a, event);
      expect([(await notices(a)).length, (await deliveries(a)).length]).toEqual([2, 1]);
      expect(await runVoicePostcall(a.accountId, live.callId)).toBe('stored');
      expect(await notices(a)).toHaveLength(2);
    });
    it('what the model found is told on the next try when the alert fails once, and the call is charged once', async () => {
      await q("UPDATE account_entitlement_overrides SET limits = '{\"ai_messages\":1,\"ai_tokens_monthly\":100000}' WHERE account_id = $1", [a.accountId]);
      try {
        answer.danger = true; notify.fail = true;
        const id = await call(a, { talk: ['He keeps a rope ready', 'I see'] });
        await expect(runVoicePostcall(a.accountId, id)).rejects.toThrow(/^voice_call_check_failed$/);
        expect([await summaries(id), await notices(a)]).toEqual([0, []]);
        const charged = () => q('SELECT metric, quantity, state FROM usage_events WHERE account_id = $1 ORDER BY metric', [a.accountId]);
        const first = await charged();
        expect(first.map((e) => [e.metric, e.state])).toEqual([['ai_credit_quarters', 'settled'], ['ai_tokens', 'settled']]);
        notify.fail = false;
        expect(await runVoicePostcall(a.accountId, id)).toBe('stored');
        expect([await summaries(id), (await notices(a)).length]).toEqual([1, 2]);
        expect(await charged()).toEqual(first);
        expect(await q('SELECT 1 FROM ai_usage_log WHERE account_id = $1', [a.accountId])).toHaveLength(1);
      } finally {
        await q("UPDATE account_entitlement_overrides SET limits = '{}' WHERE account_id = $1", [a.accountId]);
      }
    });
    it.each([['the words', 'I want to die', false], ['the model', 'He keeps a rope ready', true]] as const)('alerts from %s that keep failing: only the last attempt of the job stores the summary without one', async (_from, words, danger) => {
      const logged: string[] = [];
      for (const name of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, name).mockImplementation((...args) => { logged.push(JSON.stringify(args)); });
      answer.danger = danger; notify.fail = true;
      const id = await call(a, { talk: [words, 'I see'] });
      const attempt = async (n: number) => handleJob((await q<Job>(`INSERT INTO jobs(type, tenant_id, payload, attempts, max_attempts)
        VALUES('voice.postcall', $1, jsonb_build_object('callId', $2::text), $3, 3) RETURNING *`, [a.accountId, id, n]))[0]);
      for (const n of [1, 2]) {
        await expect(attempt(n)).rejects.toThrow(/^voice_call_check_failed$/);
        expect(await summaries(id)).toBe(0);
      }
      await attempt(3);
      expect([await summaries(id), await notices(a)]).toEqual([1, []]);
      expect(logged.join()).toContain('check_failed');
      expect(logged.join()).not.toMatch(/words of the call|want to die|rope|danger/);
      expect(logged.join()).not.toContain(id);
    });
  });

  describe('a call that is removed', () => {
    const owner = () => ({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' as const });
    const queued = async (callId: string) => Promise.all(['notifications', 'notification_push_queue', 'notification_email_queue'].map(async (table) =>
      (await q(`SELECT 1 FROM ${table} WHERE dedupe_key = $1`, [`voice-alert:${callId}`])).length));
    it('takes along alerts that wait to go out by email and push, on erasure and on delete, and leaves those of another call', async () => {
      await q("INSERT INTO notification_preferences(account_id, user_id, event, in_app, email, push) SELECT account_id, user_id, 'handoff_unassigned', true, true, true FROM account_memberships WHERE account_id = $1 AND role IN ('owner', 'admin')", [a.accountId]);
      const who = await person(a), talk = ['I want to die'];
      const [erased, deleted, kept] = [await call(a, { contactId: who.id, talk }), await call(a, { talk }), await call(a, { talk })];
      for (const id of [erased, deleted, kept]) { await alertEmergency(a.accountId, id); expect(await queued(id)).toEqual([2, 2, 2]); }
      await runContactErasure(a.accountId, { contactId: who.id });
      await deleteVoiceCall(owner(), deleted);
      expect([await queued(erased), await queued(deleted), await queued(kept)]).toEqual([[0, 0, 0], [0, 0, 0], [2, 2, 2]]);
    });
    it('leaves no alert when an unknown caller\'s call is deleted while the alert is being written', async () => {
      const id = await call(a, { talk: ['I want to die'] });
      let deleting: Promise<void> | undefined;
      notify.before = async () => { notify.before = null; deleting = deleteVoiceCall(owner(), id); await waiting(); };
      await alertEmergency(a.accountId, id);
      await deleting;
      expect(await q('SELECT 1 FROM voice_calls WHERE id = $1', [id])).toEqual([]);
      expect(await queued(id)).toEqual([0, 0, 0]);
    });
    it('waits for a merge of its contact without a deadlock, also when the merge moves the call', async () => {
      const keep = await person(a), gone = await person(a), id = await call(a, { contactId: gone.id, talk: ['I want to die'] });
      await alertEmergency(a.accountId, id);
      const merge = await fixtureOwnerPool().connect();
      try {
        // The order of crm_merge_contacts: both contacts, then their rows, the notices before the calls.
        await merge.query('BEGIN');
        await merge.query('SELECT 1 FROM contacts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [[keep.id, gone.id]]);
        await merge.query('UPDATE notifications SET contact_id = $1 WHERE contact_id = $2', [keep.id, gone.id]);
        const deleted = deleteVoiceCall(owner(), id).then(() => 'ok', (error: unknown) => String(error));
        await waiting();
        await merge.query('UPDATE voice_calls SET contact_id = $1 WHERE contact_id = $2', [keep.id, gone.id]);
        await merge.query('DELETE FROM contacts WHERE id = $1', [gone.id]);
        await merge.query('COMMIT');
        expect(await deleted).toBe('ok');
      } finally {
        await merge.query('ROLLBACK').catch(() => undefined);
        merge.release();
      }
      expect(await q('SELECT 1 FROM voice_calls WHERE id = $1', [id])).toEqual([]);
      expect(await queued(id)).toEqual([0, 0, 0]);
    });
    it('takes its rows of the CRM log along, so "Try again" finds nothing to leave open, and leaves another call\'s', async () => {
      const who = await person(a), [id, other] = [await call(a, { contactId: who.id }), await call(a, { contactId: who.id })];
      const rows: string[] = [];
      for (const callId of [id, other]) rows.push((await q<{ id: string }>(`INSERT INTO crm_sync_log(account_id, connection_id, kind, dedupe_key, subject_id, contact_id, status, code, settled_at)
        VALUES($1, $2, 'call_log', $3, $4, $5, 'failed', 'unavailable', now()) RETURNING id::text`, [a.accountId, connections.get(a.accountId), `call_log:${callId}`, callId, who.id]))[0].id);
      await deleteVoiceCall(owner(), id);
      expect(await q('SELECT id::text, status FROM crm_sync_log WHERE account_id = $1', [a.accountId])).toEqual([{ id: rows[1], status: 'failed' }]);
      expect(await retryCrmLog({ ...owner(), sessionId: randomUUID() }, 'hubspot', rows[0])).toBeNull();
    });
  });
});
