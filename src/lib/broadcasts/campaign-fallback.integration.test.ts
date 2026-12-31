// v2.3-d on a real PostgreSQL: the backup SMS of a WhatsApp campaign, from the routes (create, draft, reach, the campaign's page) through the send
// pass to the one SMS. Meta and Exotel are stand-ins; nothing leaves this process. What the engine does with a backup: lib/fallback.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), stored: null as null | ((messageId: string) => Promise<void>) }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
// The moment between the chat message and the person's row, for a report that is faster than the pass.
vi.mock('./thread-message', async (original) => {
  const real = await original<typeof import('./thread-message')>();
  return { ...real, recordBroadcastThreadMessage: async (m: Parameters<typeof real.recordBroadcastThreadMessage>[0]) => {
    const done = await real.recordBroadcastThreadMessage(m);
    await h.stored?.(m.messageId);
    return done;
  } };
});

import { GET as VIEW } from '@/app/api/broadcasts/[id]/fallback/route';
import { POST as CREATE } from '@/app/api/broadcasts/create/route';
import { GET as DRAFT, PUT as REPLACE } from '@/app/api/broadcasts/drafts/[id]/route';
import { POST as SAVE } from '@/app/api/broadcasts/drafts/route';
import { POST as REACH } from '@/app/api/broadcasts/reach/route';
import { createAdminClient } from '@/lib/data/admin';
import { disconnectDatabases } from '@/lib/db/prisma';
import { handleFallbackRunJob } from '@/lib/fallback/run';
import { withLeaseScope } from '@/lib/jobs/lease';
import { deliverBroadcast, type BroadcastPlan } from '@/lib/whatsapp/broadcast-core';
import { encrypt } from '@/lib/whatsapp/encryption';
import { applyProviderStatus } from '@/lib/whatsapp/ingest';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];

describe.skipIf(!fixtureDatabaseUrls())('backup SMS of a campaign (v2.3-d, real database)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture, numbers = 0, sent: string[] = [];
  const ids = {} as Record<'utility' | 'marketing' | 'service' | 'promo' | 'noStop' | 'foreign', string>;

  const insert = async (table: string, all: Record<string, unknown>) => (await q<{ id: string }>(
    `INSERT INTO ${table}(${Object.keys(all).join(',')}) VALUES(${Object.keys(all).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(all)))[0].id;
  const smsTemplate = async (t: TenantFixture, extra: Record<string, unknown> = {}) => {
    const category = (extra.category as string) ?? 'service_implicit';
    const sender = await insert('sms_senders', { account_id: t.accountId, header: `S${randomUUID().slice(0, 8)}`, '"use"': category === 'promotional' ? 'promotional' : 'service' });
    return insert('sms_templates', { account_id: t.accountId, name: `Backup ${randomUUID().slice(0, 8)}`, body: 'Hi {#alphanumeric#}, your order is on its way', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }]),
      dlt_template_id: `11071600000${String(20_000 + numbers++)}`, category, sender_id: sender, tested_at: new Date(), ...extra });
  };
  const whatsappTemplate = (category: string, name = `wa_${randomUUID().slice(0, 8)}`) => insert('message_templates', { account_id: a.accountId, user_id: a.users.owner.userId, name, language: 'en_US', body_text: 'Hello', category, status: 'APPROVED' });
  const NAME = { who: { type: 'field', value: 'name' } };
  const backup = (template_id: string, values: Record<string, unknown> = NAME, extra: Record<string, unknown> = {}) => ({ rule: { steps: [{ channel: 'sms', template_id, values }] }, ...extra });

  const call = async (route: unknown, method: string, path: string, body: unknown, role: FixtureRole, t: TenantFixture, params?: Record<string, string>) => {
    const response = await callRoute(route as never, await signedRequest(t.users[role], method, path, body), params as never) as Response;
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const create = (body: Record<string, unknown>, role: FixtureRole = 'agent') =>
    call(CREATE, 'POST', '/api/broadcasts/create', { name: 'News', templateId: ids.utility, audience: { type: 'all' }, variables: {}, ...body }, role, a);
  const save = (body: Record<string, unknown>, id?: string) => call(id ? REPLACE : SAVE, id ? 'PUT' : 'POST', `/api/broadcasts/drafts${id ? `/${id}` : ''}`,
    { name: 'News', channel: 'whatsapp', templateId: ids.utility, audience: { type: 'all' }, ...body }, 'agent', a, id ? { id } : undefined);
  const draft = async (id: string) => (await call(DRAFT, 'GET', `/api/broadcasts/drafts/${id}`, undefined, 'agent', a, { id })).body.draft as Record<string, unknown>;
  const view = (id: string, t = a, role: FixtureRole = 'viewer') => call(VIEW, 'GET', `/api/broadcasts/${id}/fallback`, undefined, role, t, { id });
  const reach = (body: Record<string, unknown>) => call(REACH, 'POST', '/api/broadcasts/reach', { audience: { type: 'all' }, ...body }, 'agent', a);
  const stored = async (id: unknown) => (await q('SELECT fallback_rule AS rule, fallback_max AS max FROM broadcasts WHERE id=$1', [id]))[0];
  const campaigns = async () => (await q<{ n: number }>("SELECT count(*)::int AS n FROM broadcasts WHERE account_id=$1 AND status<>'draft'", [a.accountId]))[0].n;
  const refused = async (body: Record<string, unknown>, code: string, field: string | null, status = 400, role: FixtureRole = 'agent') => {
    const before = await campaigns();
    expect(await create(body, role)).toMatchObject({ status, body: { code, field } });
    expect(await campaigns()).toBe(before);
  };
  const contact = async () => {
    const phone = `9198766${String(10_000 + numbers++)}`;
    const id = await insert('contacts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'Asha', phone });
    return { id, phone };
  };

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    ({ a, b } = await createTenantPair({ label: 'v23dc' }));
    ids.utility = await whatsappTemplate('Utility');
    // The template of the send pass: a backup asks for its category again.
    await whatsappTemplate('Utility', 'promo');
    ids.marketing = await whatsappTemplate('Marketing');
    ids.service = await smsTemplate(a);
    ids.promo = await smsTemplate(a, { category: 'promotional', body: 'Sale for {#alphanumeric#}. Stop: {#url#}', url_host: 'crm.tenancy.test', variables: JSON.stringify([{ name: 'who', tag: 'alphanumeric' }, { name: 'stop', tag: 'url' }]) });
    ids.noStop = await smsTemplate(a, { category: 'promotional' });
    ids.foreign = await smsTemplate(b);
    await insert('sms_connections', { account_id: a.accountId, provider: 'exotel', credentials_enc: encrypt(JSON.stringify({ apiKey: 'exotelkey12345', apiToken: 'exoteltoken12345' })), account_sid: 'acme1', region: 'in', dlt_entity_id: '1234567890123' });
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv('APP_URL', 'https://crm.tenancy.test');
    for (const name of ['SMS_ENABLED', 'SMS_CAMPAIGNS_ENABLED', 'SEND_FALLBACK_ENABLED']) vi.stubEnv(name, 'true');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = [];
    h.stored = null;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (_url: string, init: { body: string }) => {
      sent.push(new URLSearchParams(init.body).get('To')!.slice(1));
      return { ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: `sid${randomUUID().slice(0, 8)}`, Status: 'queued' } }) };
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('create', () => {
    it('stores the rule and the maximum, 1,000 and without the marketing limit when nothing is said; without a rule both stay empty', async () => {
      const made = await create({ fallback: backup(ids.service) });
      expect(made.status).toBe(202);
      expect(await stored(made.body.id)).toEqual({ rule: { steps: [{ channel: 'sms', template_id: ids.service, values: NAME }], on_marketing_limit: false, marketing: false }, max: 1000 });
      const own = await create({ fallback: { ...backup(ids.service), max: 25 } });
      expect(await stored(own.body.id)).toMatchObject({ max: 25 });
      expect(await stored((await create({})).body.id)).toEqual({ rule: null, max: null });
    });

    it('the server decides that the message is marketing; its backup is then a promotional SMS', async () => {
      const values = { ...NAME, stop: { type: 'stop_link' } };
      const made = await create({ templateId: ids.marketing, fallback: { rule: { ...backup(ids.promo, values).rule, on_marketing_limit: true } } });
      expect(await stored(made.body.id)).toMatchObject({ rule: { on_marketing_limit: true, marketing: true } });
      await refused({ templateId: ids.marketing, fallback: backup(ids.service) }, 'smsNotPromotional', 'template_id');
      await refused({ templateId: ids.marketing, fallback: { rule: { ...backup(ids.service).rule, marketing: false } } }, 'invalid_rule', null);
    });

    it('a promotional text without a stop link needs an admin who confirms it, as an SMS campaign does', async () => {
      const without = backup(ids.noStop);
      await refused({ fallback: without }, 'sms_opt_out_missing', 'values', 400, 'admin');
      await refused({ fallback: { ...without, optOutInText: true } }, 'sms_opt_out_missing', 'values');
      const made = await create({ fallback: { ...without, optOutInText: true } }, 'admin');
      expect(made.status).toBe(202);
      expect(await q("SELECT user_id FROM audit_logs WHERE action='campaigns.sms_opt_out_in_text' AND resource_id=$1", [made.body.id])).toEqual([{ user_id: a.users.admin.userId }]);
    });

    it('refuses a template of another workspace, wrong values, a bad maximum and a missing connection, and creates nothing', async () => {
      await refused({ fallback: backup(ids.foreign) }, 'smsTemplateMissing', 'template_id');
      await refused({ fallback: backup(ids.service, {}) }, 'smsNeedsValue', 'values.who');
      await refused({ fallback: backup(ids.service, { who: { type: 'static', value: '{{name}}' } }) }, 'smsValueDoesNotFit', 'values.who');
      await refused({ fallback: backup(ids.service, { who: { type: 'field', value: 'order_total' } }) }, 'invalid_rule', 'values.who');
      await refused({ fallback: backup(ids.service, Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`v${i}`, { type: 'static', value: 'x'.repeat(1024) }]))) }, 'invalid_rule', null);
      for (const max of [0, 100_001, 1.5]) await refused({ fallback: { ...backup(ids.service), max } }, 'invalid_rule', 'max');
      // A custom field of another workspace: refused with the campaign's own ones.
      const before = await campaigns();
      expect((await create({ fallback: backup(ids.service, { who: { type: 'custom_field', value: b.ids.custom_fields } }) })).status).toBe(400);
      expect((await create({ fallback: backup(ids.service) }, 'viewer')).status).toBe(403);
      expect(await campaigns()).toBe(before);
      // No connection at all, as in a workspace that never set one up.
      const [{ status }] = await q<{ status: string }>('SELECT status FROM sms_connections WHERE account_id=$1', [a.accountId]);
      await q("UPDATE sms_connections SET account_id=$2 WHERE account_id=$1", [a.accountId, b.accountId]);
      try { await refused({ fallback: backup(ids.service) }, 'sms_not_connected', null, 409); } finally { await q('UPDATE sms_connections SET account_id=$2 WHERE account_id=$1', [b.accountId, a.accountId]); }
      expect(status).toBe('active');
    });

    it.each(['SEND_FALLBACK_ENABLED', 'SMS_CAMPAIGNS_ENABLED'])('refuses a rule while %s is off, and a campaign without one is as before', async (name) => {
      vi.stubEnv(name, '');
      await refused({ fallback: backup(ids.service) }, 'fallback_off', null);
      expect((await create({})).status).toBe(202);
    });
  });

  describe('drafts', () => {
    it('keeps an unfinished rule, changes it and gives it back; the campaign made from it has it', async () => {
      const first = await save({ fallback: backup(ids.service, {}, { max: 50 }) });
      expect(first.status).toBe(201);
      const id = first.body.id as string;
      expect((await draft(id)).fallback).toEqual({ rule: { steps: [{ channel: 'sms', template_id: ids.service, values: {} }], on_marketing_limit: false }, max: 50 });
      expect(await stored(id)).toEqual({ rule: null, max: null });
      expect((await save({ fallback: backup(ids.service, NAME, { max: 60 }) }, id)).status).toBe(200);
      const { fallback } = await draft(id);
      expect(fallback).toMatchObject({ max: 60, rule: { steps: [{ values: NAME }] } });
      expect(await stored((await create({ fallback })).body.id)).toMatchObject({ max: 60 });
      expect((await save({}, id)).status).toBe(200);
      expect(await draft(id)).not.toHaveProperty('fallback');
    });

    it('refuses the SMS template of another workspace; the rule leaves with its switch and never blocks the draft', async () => {
      expect(await save({ fallback: backup(ids.foreign) })).toMatchObject({ status: 400, body: { code: 'smsTemplateMissing', field: 'template_id' } });
      const id = (await save({ fallback: backup(ids.service) })).body.id as string;
      vi.stubEnv('SEND_FALLBACK_ENABLED', '');
      expect(await draft(id)).not.toHaveProperty('fallback');
      expect((await save({ fallback: backup(ids.service) }, id)).status).toBe(200);
      vi.stubEnv('SEND_FALLBACK_ENABLED', 'true');
      expect(await draft(id)).not.toHaveProperty('fallback');
    });
  });

  it('before the start: how many people may get one is the audience, capped by the maximum; only when asked and switched on', async () => {
    await contact(); await contact();
    const { body: { count } } = await reach({}) as unknown as { body: { count: number } };
    expect(count).toBeGreaterThan(1);
    expect((await reach({ fallbackMax: 1000 })).body).toMatchObject({ count, fallbackPeople: count });
    expect((await reach({ fallbackMax: 1 })).body).toMatchObject({ count, fallbackPeople: 1 });
    expect((await reach({ fallbackMax: 0 })).status).toBe(400);
    expect((await reach({})).body).not.toHaveProperty('fallbackPeople');
    vi.stubEnv('SEND_FALLBACK_ENABLED', '');
    expect((await reach({ fallbackMax: 1 })).body).not.toHaveProperty('fallbackPeople');
  });

  describe('the send pass', () => {
    /** One pass over a campaign with a rule: `answers` is Meta's status and code per person, null when it takes the message. */
    const pass = async (answers: ([number, number] | null)[], rule: unknown = { ...backup(ids.service).rule, on_marketing_limit: false, marketing: false }) => {
      const broadcastId = await insert('broadcasts', { account_id: a.accountId, user_id: a.users.owner.userId, name: 'C', template_name: 'promo', template_language: 'en_US', status: 'sending', channel: 'whatsapp',
        whatsapp_config_id: a.whatsappConfigId, fallback_rule: rule && JSON.stringify(rule), fallback_max: rule ? 10 : null });
      const people: { id: string; phone: string; recipient: string }[] = [];
      for (let i = 0; i < answers.length; i++) {
        const who = await contact();
        people.push({ ...who, recipient: await insert('broadcast_recipients', { account_id: a.accountId, broadcast_id: broadcastId, contact_id: who.id, status: 'pending' }) });
      }
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
        const answer = answers[people.findIndex((who) => (init?.body ?? '').includes(who.phone))];
        const [status, body] = answer ? [answer[0], { error: { message: 'refused', type: 'OAuthException', code: answer[1] } }] : [200, { messages: [{ id: `wamid.${randomUUID()}`, ...(process.env.CAMPAIGN_HELD_ENABLED ? { message_status: 'held_for_quality_assessment' } : {}) }] }];
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      }));
      const plan = { accountId: a.accountId, broadcastId, phoneNumberId: 'p15-pass', whatsappConfigId: a.whatsappConfigId, accessToken: 'test-only-token', templateName: 'promo', templateLanguage: 'en_US', templateRow: null,
        planned: people.map((who) => ({ recipientRowId: who.recipient, phone: who.phone, params: [], contactId: who.id })) } as unknown as BroadcastPlan;
      await deliverBroadcast(createAdminClient({ accountId: a.accountId, role: 'owner' }), plan, { accountId: a.accountId, assertLease: () => {}, attemptId: randomUUID() });
      return { broadcastId, people };
    };
    const persons = (broadcastId: string) => q('SELECT status, error_code, error_message, outcome_uncertain_at IS NOT NULL AS unclear FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY created_at, id', [broadcastId]);
    const backups = (broadcastId: string) => q<{ id: string; contact_id: string; state: string; reason_code: number; provider_message_id: string | null }>(
      'SELECT id, contact_id, state, reason_code, provider_message_id FROM message_fallbacks WHERE source_id=$1', [broadcastId]);
    const run = async (id: string) => {
      const [job] = await q<{ id: string; payload: Record<string, unknown> }>("SELECT id, payload FROM jobs WHERE type='fallback.run' AND payload->>'fallbackId'=$1", [id]);
      return withLeaseScope(() => {}, () => handleFallbackRunJob(a.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
    };
    const report = (id: string, code: number) => applyProviderStatus(a.accountId, { id, status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ code, title: 'Undeliverable', error_data: { details: 'no WhatsApp' } }] });

    it.each([['on', 'true'], ['off', '']])('failure tag %s: a clear refusal starts one backup, another code or an unclear answer none; the SMS goes once and the page counts it', async (_name, tag) => {
      vi.stubEnv('CAMPAIGN_FAILURE_TAG_ENABLED', tag);
      const { broadcastId, people } = await pass([[400, 131026], [400, 131050], [500, 131026]]);
      expect(await persons(broadcastId)).toMatchObject([
        { status: 'failed', error_code: 131026, unclear: false }, { status: 'failed', error_code: 131050, unclear: false }, { status: 'failed', error_code: null, unclear: true }]);
      const started = await backups(broadcastId);
      expect(started).toMatchObject([{ contact_id: people[0].id, state: 'waiting', reason_code: 131026 }]);
      expect((await view(broadcastId)).body).toMatchObject({ counts: { waiting: 1, sent: 0 } });
      await run(started[0].id);
      await run(started[0].id);
      expect(sent).toEqual([people[0].phone]);
      expect((await view(broadcastId)).body).toEqual({
        fallback: { rule: { steps: [{ channel: 'sms', template_id: ids.service, values: NAME }], on_marketing_limit: false }, max: 10 }, marketing: false,
        counts: { waiting: 0, sent: 1, delivered: 0, failed: 0, needs_review: 0, not_sent: 0 }, email_counts: null,
      });
      expect((await q('SELECT failed_count FROM broadcasts WHERE id=$1', [broadcastId]))[0]).toEqual({ failed_count: 3 });
    });

    it('the failure and its backup commit together: when the person cannot be recorded, there is no backup either', async () => {
      const count = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM message_fallbacks WHERE account_id=$1', [a.accountId]))[0].n;
      const before = await count();
      await q(`CREATE FUNCTION v23dc_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='failed' AND NEW.account_id='${a.accountId}' THEN RAISE EXCEPTION 'test'; END IF; RETURN NEW; END $$`);
      await q('CREATE CONSTRAINT TRIGGER v23dc_refuse AFTER UPDATE ON broadcast_recipients DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION v23dc_refuse()');
      try { await expect(pass([[400, 131026]])).rejects.toThrow('Broadcast recipient persistence failed'); } finally {
        await q('DROP TRIGGER v23dc_refuse ON broadcast_recipients');
        await q('DROP FUNCTION v23dc_refuse()');
      }
      expect(await count()).toBe(before);
    });

    it('no rule, or the switch off: nothing starts, and the person fails as before', async () => {
      const none = await pass([[400, 131026], null], null);
      expect(await backups(none.broadcastId)).toEqual([]);
      expect(await persons(none.broadcastId)).toMatchObject([{ status: 'failed' }, { status: 'sent', error_code: null }]);
      expect((await view(none.broadcastId)).status).toBe(404);
      vi.stubEnv('SEND_FALLBACK_ENABLED', '');
      const off = await pass([[400, 131026], null]);
      expect(await backups(off.broadcastId)).toEqual([]);
      expect(await persons(off.broadcastId)).toMatchObject([{ status: 'failed', error_code: 131026 }, { status: 'sent', error_code: null }]);
    });

    it('a "failed" report between the chat message and the person\'s row: the person fails with its reason and gets one backup', async () => {
      h.stored = (id) => report(id, 131026);
      const { broadcastId, people } = await pass([null]);
      expect(await persons(broadcastId)).toEqual([{ status: 'failed', error_code: 131026, error_message: '[131026] Undeliverable: no WhatsApp', unclear: false }]);
      const [started, ...more] = await backups(broadcastId);
      expect([started.state, more]).toEqual(['waiting', []]);
      await report(started.provider_message_id!, 131026);
      expect(await backups(broadcastId)).toHaveLength(1);
      await run(started.id);
      expect(sent).toEqual([people[0].phone]);
      // Another reason: the person fails too, without a backup.
      h.stored = (id) => report(id, 131000);
      const other = await pass([null]);
      expect(await persons(other.broadcastId)).toMatchObject([{ status: 'failed', error_code: 131000 }]);
      expect(await backups(other.broadcastId)).toEqual([]);
    });

    it('Meta held the message (backlog 70 b) and its drop is that fast: the person fails as dropped, without a backup', async () => {
      vi.stubEnv('CAMPAIGN_HELD_ENABLED', 'true');
      h.stored = (id) => report(id, 132015);
      const { broadcastId } = await pass([null]);
      expect(await persons(broadcastId)).toMatchObject([{ status: 'failed', error_code: -132015 }]);
      expect(await backups(broadcastId)).toEqual([]);
      expect(await q('SELECT held_at FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId])).toEqual([{ held_at: null }]);
    });

    it('the same report while it is still being recorded is waited for', async () => {
      const other = await fixtureOwnerPool().connect();
      let committed: Promise<unknown> = Promise.resolve();
      h.stored = async (id) => {
        await other.query('BEGIN');
        await other.query("UPDATE messages SET status='failed', error_code=131026, error_title='Undeliverable' WHERE message_id=$1", [id]);
        committed = new Promise((resolve) => setTimeout(resolve, 600)).then(() => other.query('COMMIT'));
      };
      try {
        const { broadcastId } = await pass([null]);
        expect(await persons(broadcastId)).toMatchObject([{ status: 'failed', error_code: 131026, error_message: '[131026] Undeliverable' }]);
        expect(await backups(broadcastId)).toHaveLength(1);
      } finally { await committed; other.release(); }
    });

    it('a report after the pass, and no report at all: the person is sent, and fails when the report comes', async () => {
      const { broadcastId } = await pass([null]);
      expect(await persons(broadcastId)).toMatchObject([{ status: 'sent', error_code: null, error_message: null }]);
      const [{ id }] = await q<{ id: string }>('SELECT whatsapp_message_id AS id FROM broadcast_recipients WHERE broadcast_id=$1', [broadcastId]);
      await report(id, 131026);
      expect(await persons(broadcastId)).toMatchObject([{ status: 'failed', error_code: 131026 }]);
      expect(await backups(broadcastId)).toHaveLength(1);
    });
  });

  it('the page of another workspace finds nothing; the counts stay visible after the switch goes off', async () => {
    const id = (await create({ fallback: backup(ids.service) })).body.id as string;
    expect((await view(id, b, 'owner')).status).toBe(404);
    expect((await view('nope')).status).toBe(404);
    vi.stubEnv('SEND_FALLBACK_ENABLED', '');
    expect(await view(id)).toMatchObject({ status: 200, body: { counts: { waiting: 0, sent: 0 } } });
  });
});
