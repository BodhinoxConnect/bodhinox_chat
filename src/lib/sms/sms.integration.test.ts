/// <reference types="vite/client" />
// v2.3-a on a real PostgreSQL, with a stand-in for Exotel behind safeFetch: the routes (switch, roles, no key in an answer), sending at most
// once, delivery reports, the daily limit, needs review and tenancy. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import * as CONNECTION from '@/app/api/sms/connection/route';
import * as MESSAGES from '@/app/api/sms/messages/route';
import * as SENDERS from '@/app/api/sms/senders/route';
import * as TEMPLATE from '@/app/api/sms/templates/[id]/route';
import * as TEMPLATES from '@/app/api/sms/templates/route';
import * as TEST from '@/app/api/sms/test/route';
import { POST as REPORT } from '@/app/api/integrations/sms/webhook/[connectionId]/route';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { AREAS } from '@/lib/auth/route-areas';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleSmsReportJob, signSmsReport } from './reports';
import { handleSmsSendJob, sendSms } from './send';

const KEY = 'exotelkey12345', TOKEN = 'exoteltoken12345';
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const state = { onSend: null as null | (() => Promise<Reply> | Reply), sends: 0 };
const accepted = (): Reply => ({ ok: true, status: 200, body: JSON.stringify({ SMSMessage: { Sid: `sid${state.sends}`, Status: 'queued' } }) });
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const turn = { attempts: 1, maxAttempts: 5 };

describe.skipIf(!fixtureDatabaseUrls())('SMS foundation (v2.3-a, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  const req = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) => signedRequest(t.users[role], method, `/api/sms/${path}`, body, options);
  const connect = async (t: TenantFixture, extra = {}) => CONNECTION.POST(await req(t, 'admin', 'POST', 'connection',
    { account_sid: 'acme1', region: 'in', api_key: KEY, api_token: TOKEN, dlt_entity_id: '1234567890123', ...extra }));
  const template = (sender_id: string, extra = {}) => ({ name: 'Order', body: 'Order {#numeric#} is ready', variables: [{ name: 'no', tag: 'numeric' }],
    dlt_template_id: '1107160000000012345', category: 'service_implicit', sender_id, ...extra });
  /** A connected workspace with one template; returns its id. */
  const ready = async (t: TenantFixture, extra = {}): Promise<string> => {
    expect((await connect(t, extra)).status).toBe(200);
    const sender = (await (await SENDERS.POST(await req(t, 'admin', 'POST', 'senders', { header: 'BODHNX', use: 'service' }))).json()).sender.id;
    return (await (await TEMPLATES.POST(await req(t, 'admin', 'POST', 'templates', template(sender)))).json()).template.id;
  };
  const queue = async (t: TenantFixture, id: string, values: unknown = { no: '42' }): Promise<{ id: string; payload: Record<string, unknown> }> => {
    const response = await TEST.POST(await req(t, 'admin', 'POST', 'test', { template_id: id, to: '98765 43210', values }));
    expect(response.status).toBe(202);
    const messageId = (await response.json()).message_id;
    return { id: messageId, payload: (await q<{ payload: Record<string, unknown> }>('SELECT payload FROM jobs WHERE dedupe_key=$1', [`sms:${messageId}`]))[0].payload };
  };
  const row = async (id: string) => (await q('SELECT status, reason_code, provider_message_id, dispatched_at, accepted_at, delivered_at, body, parts FROM sms_messages WHERE id=$1', [id]))[0];
  const intents = (id: string) => q<{ id: string; status: string }>('SELECT id, status FROM outbound_intents WHERE idempotency_key LIKE $1', [`%:sms:${id}%`]);
  const connectionId = async (t: TenantFixture) => (await q<{ id: string }>('SELECT id FROM sms_connections WHERE account_id=$1', [t.accountId]))[0].id;
  const report = (connection: string, m: string, fields: Record<string, string>, options: { s?: string; body?: string } = {}) => REPORT(
    new Request(`https://app.test/api/integrations/sms/webhook/${connection}?m=${m}&s=${options.s ?? signSmsReport(connection, m)}`,
      { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: options.body ?? new URLSearchParams(fields).toString() }),
    { params: Promise.resolve({ connectionId: connection }) });
  const reportJobs = (m: string) => q<{ tenant_id: string; payload: Record<string, unknown> }>("SELECT tenant_id, payload FROM jobs WHERE type='sms.report' AND payload->>'messageId'=$1", [m]);
  const deliver = async (m: string) => { for (const job of await reportJobs(m)) await handleSmsReportJob(job.tenant_id, job.payload); };

  beforeAll(async () => { pair = await createTenantPair({ label: 'v23a' }); ({ a, b } = pair); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('SMS_ENABLED', 'true');
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    state.onSend = null; state.sends = 0;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(async (url: string, init: { method: string }) => {
      if (init.method === 'GET') return { ok: true, status: 200, body: 'No matching results' };
      state.sends += 1;
      return state.onSend ? state.onSend() : accepted();
    });
    const both = [[a.accountId, b.accountId]];
    for (const sql of ['DELETE FROM sms_messages WHERE account_id=ANY($1::uuid[])', 'DELETE FROM sms_templates WHERE account_id=ANY($1::uuid[])', 'DELETE FROM sms_senders WHERE account_id=ANY($1::uuid[])',
      'DELETE FROM sms_connections WHERE account_id=ANY($1::uuid[])', "DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type LIKE 'sms.%'", "DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:sms:%'"]) await q(sql, both);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('stores the key encrypted, never answers it, and changes the settings without it', async () => {
    const text = await (await connect(a)).text();
    const got = await (await CONNECTION.GET(await req(a, 'admin', 'GET', 'connection'))).text();
    for (const answer of [text, got]) { expect(answer).not.toContain(KEY); expect(answer).not.toContain(TOKEN); }
    expect(JSON.parse(got).connection).toMatchObject({ provider: 'exotel', status: 'active', daily_limit: 1000 });
    const [stored] = await q<{ id: string; credentials_enc: string }>('SELECT id, credentials_enc FROM sms_connections WHERE account_id=$1', [a.accountId]);
    expect(stored.credentials_enc).not.toContain(KEY);
    expect(JSON.parse(decrypt(stored.credentials_enc))).toEqual({ apiKey: KEY, apiToken: TOKEN });
    const changed = await CONNECTION.POST(await req(a, 'admin', 'POST', 'connection', { dlt_entity_id: '9999999999999', daily_limit: 5 }));
    expect((await changed.json()).connection).toMatchObject({ dlt_entity_id: '9999999999999', daily_limit: 5, account_sid: 'acme1' });
    await connect(a);
    expect(await connectionId(a)).toBe(stored.id);
    expect((await CONNECTION.POST(await req(b, 'admin', 'POST', 'connection', { dlt_entity_id: '9999999999999' }))).status).toBe(409);
  });

  it('answers 404 while the switch is off, but still removes a connection', async () => {
    const id = await ready(a);
    vi.stubEnv('SMS_ENABLED', 'TRUE');
    const open = [CONNECTION.GET(await req(a, 'admin', 'GET', 'connection')), connect(a), SENDERS.GET(await req(a, 'admin', 'GET', 'senders')), TEMPLATES.GET(await req(a, 'admin', 'GET', 'templates')),
      MESSAGES.GET(await req(a, 'admin', 'GET', 'messages')), TEST.POST(await req(a, 'admin', 'POST', 'test', { template_id: id, to: '9876543210' })), report(await connectionId(a), randomUUID(), {})];
    for (const response of await Promise.all(open)) expect(response.status).toBe(404);
    expect((await CONNECTION.DELETE(await req(a, 'admin', 'DELETE', 'connection'))).status).toBe(200);
    expect(await q('SELECT 1 FROM sms_connections WHERE account_id=$1', [a.accountId])).toEqual([]);
  });

  it('refuses agents and viewers, and a change without a CSRF proof; an agent only reads the live templates', async () => {
    const id = await ready(a);
    for (const role of ['agent', 'viewer'] as const) {
      const all = [CONNECTION.GET(await req(a, role, 'GET', 'connection')), CONNECTION.POST(await req(a, role, 'POST', 'connection', {})), CONNECTION.DELETE(await req(a, role, 'DELETE', 'connection')),
        SENDERS.GET(await req(a, role, 'GET', 'senders')), SENDERS.POST(await req(a, role, 'POST', 'senders', {})), SENDERS.PATCH(await req(a, role, 'PATCH', 'senders', {})),
        TEMPLATES.POST(await req(a, role, 'POST', 'templates', {})), TEMPLATE.DELETE(await req(a, role, 'DELETE', `templates/${id}`), { params: Promise.resolve({ id }) }),
        TEST.POST(await req(a, role, 'POST', 'test', {})), MESSAGES.GET(await req(a, role, 'GET', 'messages'))];
      for (const response of await Promise.all(all)) expect(response.status, role).toBe(403);
    }
    expect((await TEMPLATES.GET(await req(a, 'viewer', 'GET', 'templates'))).status).toBe(403);
    expect((await (await TEMPLATES.GET(await req(a, 'agent', 'GET', 'templates'))).json()).templates.map((t: { id: string }) => t.id)).toEqual([id]);
    const bare = await req(a, 'admin', 'DELETE', 'connection');
    const headers = new Headers(bare.headers);
    headers.delete('x-csrf-token');
    expect((await CONNECTION.DELETE(new Request(bare.url, { method: 'DELETE', headers }))).status).toBe(403);
  });

  it('custom roles: each route follows its area; no channels, no connection; no chats, no SMS sent or read; masked names', async () => {
    const id = await ready(a);
    const member = a.users.agent;
    /** Based on admin, Manage everywhere except what is named. */
    const give = async (but: CustomRole['access'], masked = false) => {
      const access = { ...Object.fromEntries(AREAS.map((area) => [area, 'admin'])), ...but } as CustomRole['access'];
      const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id,name,base_role,access)
        VALUES(${a.accountId}::uuid,${`SMS ${randomUUID().slice(0, 8)}`},'admin',${JSON.stringify(access)}::jsonb) RETURNING id::text AS id`;
      await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role=${standingRole({ baseRole: 'admin', access })},custom_role_id=${role.id}::uuid,mask_phone_numbers=${masked}
        WHERE account_id=${a.accountId}::uuid AND user_id=${member.userId}::uuid`;
      clearSessionCacheForTests();
    };
    const statuses = async () => {
      const calls = {
        readConnection: async () => CONNECTION.GET(await req(a, 'agent', 'GET', 'connection')),
        changeConnection: async () => CONNECTION.POST(await req(a, 'agent', 'POST', 'connection', { dlt_entity_id: '7777777777777' })),
        senders: async () => SENDERS.GET(await req(a, 'agent', 'GET', 'senders')),
        addSender: async () => SENDERS.POST(await req(a, 'agent', 'POST', 'senders', { header: '!', use: 'service' })),
        templates: async () => TEMPLATES.GET(await req(a, 'agent', 'GET', 'templates')),
        addTemplate: async () => TEMPLATES.POST(await req(a, 'agent', 'POST', 'templates', {})),
        test: async () => TEST.POST(await req(a, 'agent', 'POST', 'test', { template_id: id, to: '9876543210', values: { no: '42' } })),
        messages: async () => MESSAGES.GET(await req(a, 'agent', 'GET', 'messages')),
      };
      const got: Record<string, number> = {};
      for (const [name, run] of Object.entries(calls)) got[name] = (await run()).status;
      return got;
    };
    const sentRows = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM sms_messages WHERE account_id=$1', [a.accountId]))[0].n;
    const entity = async () => (await q<{ e: string }>('SELECT dlt_entity_id AS e FROM sms_connections WHERE account_id=$1', [a.accountId]))[0]?.e;
    const all = { readConnection: 200, changeConnection: 200, senders: 200, addSender: 400, templates: 200, addTemplate: 400, test: 202, messages: 200 };
    const noChannels = { ...all, readConnection: 403, changeConnection: 403, senders: 403, addSender: 403 };
    const noChats = { ...all, test: 403, messages: 403 };
    try {
      for (const level of ['none', 'viewer', 'agent'] as const) {
        await give({ channels: level });
        expect(await statuses(), `channels ${level}`).toEqual(noChannels);
        expect((await CONNECTION.DELETE(await req(a, 'agent', 'DELETE', 'connection'))).status).toBe(403);
      }
      expect(await entity()).toBe('1234567890123');
      const before = await sentRows();
      for (const level of ['none', 'viewer', 'agent'] as const) {
        await give({ chats: level });
        expect(await statuses(), `chats ${level}`).toEqual(noChats);
      }
      expect(await sentRows()).toBe(before);
      await give({ templates: 'none' });
      expect(await statuses()).toEqual({ ...all, templates: 403, addTemplate: 403 });
      await give({ templates: 'agent' });
      expect(await statuses()).toEqual({ ...all, addTemplate: 403 });

      // A contact saved under its number: masked for a masked member, also at Manage.
      await q('UPDATE contacts SET name=$2 WHERE id=$1', [a.contactId, '+919876512345']);
      await q("INSERT INTO sms_messages(account_id,template_id,contact_id,source,intent_key,status) VALUES($1,$2,$3,'campaign',$4,'accepted')", [a.accountId, id, a.contactId, `sms:${randomUUID()}`]);
      const list = async () => (await MESSAGES.GET(await req(a, 'agent', 'GET', 'messages'))).text();
      await give({});
      expect(await list()).toContain('+919876512345');
      await give({}, true);
      const masked = await list();
      expect(masked).not.toContain('9876512345');
      expect(masked).toContain('345');
      expect(await (await MESSAGES.GET(await req(a, 'admin', 'GET', 'messages'))).text()).toContain('+919876512345');
    } finally {
      await q("UPDATE account_memberships SET custom_role_id=NULL,role='agent',mask_phone_numbers=false WHERE account_id=$1 AND user_id=$2", [a.accountId, member.userId]);
      await q('DELETE FROM account_roles WHERE account_id=$1', [a.accountId]);
      clearSessionCacheForTests();
    }
  });

  it('checks a template against its text and sender, and keeps B\'s rows out of A', async () => {
    const id = await ready(a);
    const theirs = await ready(b);
    const [{ sender_id }] = await q<{ sender_id: string }>('SELECT sender_id FROM sms_templates WHERE id=$1', [id]);
    const [other] = await q<{ sender_id: string }>('SELECT sender_id FROM sms_templates WHERE id=$1', [theirs]);
    const add = async (body: unknown) => (await (await TEMPLATES.POST(await req(a, 'admin', 'POST', 'templates', body))).json()).code;
    expect(await add(template(sender_id))).toBe('template_exists');
    expect(await add(template(sender_id, { variables: [] }))).toBe('variables_mismatch');
    expect(await add(template(sender_id, { variables: [{ name: 'no', tag: 'url' }] }))).toBe('variables_mismatch');
    expect(await add(template(sender_id, { body: 'See {#url#}', variables: [{ name: 'l', tag: 'url' }] }))).toBe('url_host_required');
    expect(await add(template(sender_id, { category: 'promotional' }))).toBe('sender_wrong_use');
    expect(await add(template(other.sender_id))).toBe('sender_unknown');
    const on = { params: Promise.resolve({ id: theirs }) };
    expect((await TEMPLATE.PUT(await req(a, 'admin', 'PUT', `templates/${theirs}`, template(sender_id)), on)).status).toBe(404);
    expect((await TEMPLATE.DELETE(await req(a, 'admin', 'DELETE', `templates/${theirs}`), on)).status).toBe(404);
    expect((await TEST.POST(await req(a, 'admin', 'POST', 'test', { template_id: theirs, to: '9876543210', values: { no: '1' } }))).status).toBe(404);
    expect((await SENDERS.PATCH(await req(a, 'admin', 'PATCH', 'senders', { id: other.sender_id, archived: true }))).status).toBe(404);
    expect((await SENDERS.PATCH(await req(a, 'admin', 'PATCH', 'senders', { id: sender_id, archived: true }))).status).toBe(409);
    const sent = await queue(b, theirs);
    expect(await (await MESSAGES.GET(await req(a, 'admin', 'GET', `messages?id=${sent.id}`))).json()).toEqual({ messages: [] });
    expect(await sendSms({ accountId: a.accountId, messageId: sent.id, to: '9876543210', values: { no: '1' }, customerValues: [] }, turn)).toBeNull();
    expect(state.sends).toBe(0);
  });

  it('sends a test once: no number or text in the row or the job, and a second run sends nothing', async () => {
    const { id, payload } = await queue(a, await ready(a));
    expect(JSON.stringify(payload)).not.toMatch(/98765|"42"/);
    await handleSmsSendJob(a.accountId, payload, turn);
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(state.sends).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'accepted', provider_message_id: 'sid1', body: null, parts: 1 });
    const [listed] = (await (await MESSAGES.GET(await req(a, 'admin', 'GET', `messages?id=${id}`))).json()).messages;
    expect(listed).toMatchObject({ id, status: 'accepted', source: 'test', template: { name: 'Order' }, contact: null });
    const bad = await TEST.POST(await req(a, 'admin', 'POST', 'test', { template_id: listed.template.id, to: '9876543210', values: { no: 'x' } }));
    expect([bad.status, await bad.json()]).toEqual([400, { code: 'invalid_number_value', variable: 'no' }]);
  });

  it('never sends an unclear one again; a signed report settles it and takes it off Needs review', async () => {
    const { id, payload } = await queue(a, await ready(a));
    state.onSend = () => ({ ok: false, error: 'timeout' });
    await expect(handleSmsSendJob(a.accountId, payload, turn)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    state.onSend = null;
    // Even when it could no longer be sent for another reason, it stays unclear.
    await q('UPDATE sms_templates SET archived_at=now() WHERE account_id=$1', [a.accountId]);
    await expect(handleSmsSendJob(a.accountId, payload, turn)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect(state.sends).toBe(1);
    expect(await row(id)).toMatchObject({ status: 'unclear', reason_code: 'outcome_unknown' });
    const ctx = a.users.admin.context;
    expect((await listNeedsReview(ctx, { kind: 'sms' })).items).toMatchObject([{ kind: 'sms', reason: 'outcome_unknown', can_send_again: true }]);
    expect((await report(await connectionId(a), id, { SmsSid: 'late1', Status: 'sent', DetailedStatusCode: '20005' })).status).toBe(200);
    await deliver(id);
    expect(await row(id)).toMatchObject({ status: 'delivered', provider_message_id: 'late1', delivered_at: expect.any(Date) });
    expect((await listNeedsReview(ctx, { kind: 'sms' })).items).toEqual([]);
    expect((await intents(id)).map((i) => i.status)).toEqual(['unknown']);
  });

  it('Needs review: "was sent" closes the row, "send again" sends once more', async () => {
    const templateId = await ready(a), ctx = { ...a.users.admin.context, userId: a.users.admin.userId };
    state.onSend = () => ({ ok: true, status: 503, body: '' });
    const first = await queue(a, templateId), second = await queue(a, templateId);
    for (const sms of [first, second]) await expect(handleSmsSendJob(a.accountId, sms.payload, turn)).rejects.toThrow();
    state.onSend = null;
    await resolveNeedsReview(ctx, (await intents(first.id))[0].id, 'was_sent');
    await handleSmsSendJob(a.accountId, first.payload, turn);
    expect([state.sends, (await row(first.id)).status]).toEqual([2, 'accepted']);
    expect(await resolveNeedsReview(ctx, (await intents(second.id))[0].id, 'send_again')).toMatchObject({ requeued: true });
    await handleSmsSendJob(a.accountId, second.payload, turn);
    await handleSmsSendJob(a.accountId, second.payload, turn);
    expect([state.sends, (await row(second.id)).status]).toEqual([3, 'accepted']);
  });

  it('two workers on one row send once', async () => {
    const { id, payload } = await queue(a, await ready(a));
    state.onSend = async () => { await new Promise((done) => setTimeout(done, 300)); return accepted(); };
    const results = await Promise.allSettled([handleSmsSendJob(a.accountId, payload, turn), handleSmsSendJob(a.accountId, payload, turn)]);
    expect(state.sends).toBe(1);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBeGreaterThan(0);
    expect((await row(id)).status).toBe('accepted');
  });

  it('a worker that died after the send leaves it unclear, never a second SMS', async () => {
    const { id, payload } = await queue(a, await ready(a));
    await q("INSERT INTO outbound_intents(account_id, idempotency_key, status) VALUES($1, $2, 'dispatching')", [a.accountId, `${a.accountId}:sms:${id}`]);
    await expect(handleSmsSendJob(a.accountId, payload, turn)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect([state.sends, (await row(id)).status]).toEqual([0, 'unclear']);
    // Died between the provider's answer and our row: the stored answer settles it.
    await q("UPDATE outbound_intents SET status='accepted', result='{\"providerMessageId\":\"kept1\"}' WHERE idempotency_key=$1", [`${a.accountId}:sms:${id}`]);
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(await row(id)).toMatchObject({ status: 'accepted', provider_message_id: 'kept1' });
    expect(state.sends).toBe(0);
  });

  it('a definite refusal ends it; only "too many calls" is tried again; a refused key stops the connection', async () => {
    const templateId = await ready(a);
    const slow = await queue(a, templateId);
    state.onSend = () => ({ ok: true, status: 429, body: '{}' });
    await expect(handleSmsSendJob(a.accountId, slow.payload, turn)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await row(slow.id)).toMatchObject({ status: 'queued', reason_code: 'rate_limited', dispatched_at: null });
    state.onSend = null;
    await handleSmsSendJob(a.accountId, slow.payload, { attempts: 2, maxAttempts: 5 });
    expect([state.sends, (await row(slow.id)).status]).toEqual([2, 'accepted']);
    const refused = await queue(a, templateId);
    state.onSend = () => ({ ok: true, status: 401, body: '{}' });
    await handleSmsSendJob(a.accountId, refused.payload, turn);
    await handleSmsSendJob(a.accountId, refused.payload, turn);
    expect(state.sends).toBe(3);
    expect(await row(refused.id)).toMatchObject({ status: 'failed', reason_code: 'key_invalid', dispatched_at: null });
    expect((await TEST.POST(await req(a, 'admin', 'POST', 'test', { template_id: templateId, to: '9876543210', values: { no: '1' } }))).status).toBe(409);
  });

  it('holds the daily limit with two workers at once', async () => {
    const templateId = await ready(a, { daily_limit: 1 });
    const sms = [await queue(a, templateId), await queue(a, templateId)];
    await Promise.all(sms.map((s) => handleSmsSendJob(a.accountId, s.payload, turn)));
    expect(state.sends).toBe(1);
    expect((await Promise.all(sms.map((s) => row(s.id)))).map((r) => r.reason_code).sort()).toEqual(['daily_limit', null]);
  });

  it('sends nothing with the switch off, a paused workspace, or in staging to an unlisted number', async () => {
    const templateId = await ready(a);
    const run = async () => { const sms = await queue(a, templateId); return { ...sms, send: () => handleSmsSendJob(a.accountId, sms.payload, turn) }; };
    const off = await run(), paused = await run(), staging = await run();
    vi.stubEnv('SMS_ENABLED', 'false');
    await off.send();
    vi.stubEnv('SMS_ENABLED', 'true');
    await q("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'integration test','ops@example.invalid')", [a.accountId]);
    try { await paused.send(); } finally { await q('DELETE FROM account_lifecycle WHERE account_id=$1', [a.accountId]); }
    vi.stubEnv('APP_ENV', 'staging');
    vi.stubEnv('STAGING_ALLOWED_RECIPIENTS', '919999999999');
    await staging.send();
    expect(state.sends).toBe(0);
    expect((await Promise.all([off, paused, staging].map((s) => row(s.id)))).map((r) => r.reason_code)).toEqual(['sms_off', 'workspace_paused', 'staging_refused']);
  });

  it('takes only signed reports, each once, and never one for another workspace', async () => {
    const mine = await queue(a, await ready(a)), theirs = await queue(b, await ready(b));
    const [ca, cb] = [await connectionId(a), await connectionId(b)];
    const fields = { SmsSid: 'sid1', Status: 'failed', DetailedStatusCode: '23010', To: '+919876543210', Body: 'Order 42 is ready' };
    expect((await report(ca, mine.id, fields, { s: 'x' })).status).toBe(401);
    expect((await report(ca, mine.id, fields, { s: signSmsReport(cb, mine.id) })).status).toBe(401);
    expect((await report(ca, mine.id, fields, { body: 'x'.repeat(32 * 1024 + 1) })).status).toBe(413);
    expect(await reportJobs(mine.id)).toEqual([]);
    // A correct signature for a pair that does not belong together finds no row.
    expect((await report(ca, theirs.id, fields)).status).toBe(200);
    await deliver(theirs.id);
    expect((await row(theirs.id)).status).toBe('queued');
    await handleSmsSendJob(a.accountId, mine.payload, turn);
    for (let i = 0; i < 2; i += 1) expect((await report(ca, mine.id, fields)).status).toBe(200);
    const jobs = await reportJobs(mine.id);
    expect(jobs).toHaveLength(1);
    expect(JSON.stringify(jobs)).not.toMatch(/98765|Order/);
    await deliver(mine.id);
    expect(await row(mine.id)).toMatchObject({ status: 'failed', reason_code: 'invalid_number', delivered_at: null });
    // Late: "handed to the operator" changes nothing, "delivered" does.
    await report(ca, mine.id, { SmsSid: 'sid1', Status: 'sent', DetailedStatusCode: '20006' });
    await deliver(mine.id);
    expect((await row(mine.id)).status).toBe('failed');
    await report(ca, mine.id, { SmsSid: 'sid1', Status: 'sent', DetailedStatusCode: '20005' });
    await deliver(mine.id);
    expect(await row(mine.id)).toMatchObject({ status: 'delivered', reason_code: null });
  });

  it('keeps "delivered" when the report comes before the send is stored', async () => {
    const { id, payload } = await queue(a, await ready(a));
    state.onSend = async () => {
      await report(await connectionId(a), id, { SmsSid: 'sid1', Status: 'sent', DetailedStatusCode: '20005' });
      await deliver(id);
      return accepted();
    };
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(await row(id)).toMatchObject({ status: 'delivered', provider_message_id: 'sid1' });
  });

  it('erasing a contact takes the typed number out of every test: "send again" and a waiting test send nothing', async () => {
    const templateId = await ready(a), theirs = await queue(b, await ready(b)), ctx = { ...a.users.admin.context, userId: a.users.admin.userId };
    const unclear = await queue(a, templateId), waiting = await queue(a, templateId), running = await queue(a, templateId);
    state.onSend = () => ({ ok: false, error: 'timeout' });
    await expect(handleSmsSendJob(a.accountId, unclear.payload, turn)).rejects.toThrow();
    state.onSend = null;
    await q("UPDATE jobs SET status='failed' WHERE dedupe_key=$1", [`sms:${unclear.id}`]);
    await q("UPDATE jobs SET status='running', lease_until=now() + interval '1 minute' WHERE dedupe_key=$1", [`sms:${running.id}`]);
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Erase Me','919876543210') RETURNING id", [a.accountId, a.users.admin.userId]);
    await runContactErasure(a.accountId, { contactId: contact.id });
    const jobs = await q<{ dedupe_key: string; payload: Record<string, unknown> }>("SELECT dedupe_key, payload FROM jobs WHERE type='sms.send' AND tenant_id=$1", [a.accountId]);
    expect(jobs).toHaveLength(3);
    for (const { dedupe_key, payload } of jobs) expect(payload).toEqual({ messageId: dedupe_key.slice(4), erased: true });
    expect((await q<{ payload: unknown }>('SELECT payload FROM jobs WHERE dedupe_key=$1', [`sms:${theirs.id}`]))[0].payload).toEqual(theirs.payload);

    await handleSmsSendJob(a.accountId, { messageId: waiting.id, erased: true }, turn);
    expect(await row(waiting.id)).toMatchObject({ status: 'skipped', reason_code: 'number_removed' });
    const [item] = (await listNeedsReview(ctx, { kind: 'sms' })).items;
    expect(item.can_send_again).toBe(false);
    expect(await resolveNeedsReview(ctx, item.id, 'send_again')).toMatchObject({ requeued: false });
    const [copy] = await q<{ payload: Record<string, unknown> }>('SELECT payload FROM jobs WHERE dedupe_key=$1', [`needs-review:${item.id}`]);
    await handleSmsSendJob(a.accountId, copy.payload, turn);
    expect(await row(unclear.id)).toMatchObject({ status: 'skipped', reason_code: 'number_removed' });
    expect(state.sends).toBe(1);
    // The first attempt did reach the phone: its signed report still counts.
    await report(await connectionId(a), unclear.id, { SmsSid: 'late2', Status: 'failed', DetailedStatusCode: '23010' });
    await deliver(unclear.id);
    expect((await row(unclear.id)).status).toBe('skipped');
    await report(await connectionId(a), unclear.id, { SmsSid: 'late2', Status: 'sent', DetailedStatusCode: '20005' });
    await deliver(unclear.id);
    expect(await row(unclear.id)).toMatchObject({ status: 'delivered', reason_code: null, delivered_at: expect.any(Date) });
  });

  it('erasing a contact leaves the waiting SMS of other contacts whole: they still go out with their own values (v2.3-b)', async () => {
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    const templateId = await ready(a);
    const person = async (phone: string) => (await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Person',$3) RETURNING id", [a.accountId, a.users.admin.userId, phone]))[0].id;
    await q('UPDATE sms_templates SET tested_at=now() WHERE id=$1', [templateId]);
    const gone = await person('919876543211'), other = await person('919876543212');
    const theirs = await queue(a, templateId), own = await queue(a, templateId), test = await queue(a, templateId), typed = await queue(a, templateId);
    await q("UPDATE sms_messages SET contact_id=$2, source='flow' WHERE id=$1", [theirs.id, other]);
    await q("UPDATE sms_messages SET contact_id=$2, source='flow' WHERE id=$1", [own.id, gone]);
    // A code to a number somebody typed, without a contact: it can be the erased person's.
    await q("UPDATE sms_messages SET source='shop_code' WHERE id=$1", [typed.id]);
    await runContactErasure(a.accountId, { contactId: gone });
    const payload = async (id: string) => (await q<{ payload: Record<string, unknown> }>('SELECT payload FROM jobs WHERE dedupe_key=$1', [`sms:${id}`]))[0].payload;
    for (const { id } of [own, test, typed]) expect(await payload(id)).toEqual({ messageId: id, erased: true });
    expect(await payload(theirs.id)).toEqual(theirs.payload);
    await handleSmsSendJob(a.accountId, await payload(theirs.id), turn);
    expect((await row(theirs.id)).status).toBe('accepted');
  });

  it('an error of our own on the last turn ends the row: failed without a send record, unclear with an open one, accepted with an accepted one', async () => {
    const templateId = await ready(a), last = { attempts: 5, maxAttempts: 5 };
    const first = await queue(a, templateId), second = await queue(a, templateId);
    const broken = { messageId: first.id, sealed: 'not sealed' };
    await expect(handleSmsSendJob(a.accountId, broken, turn)).rejects.toThrow();
    expect((await row(first.id)).status).toBe('queued');
    await expect(handleSmsSendJob(a.accountId, broken, last)).rejects.toThrow();
    expect(await row(first.id)).toMatchObject({ status: 'failed', reason_code: 'internal_error' });
    await q("INSERT INTO outbound_intents(account_id, idempotency_key, status) VALUES($1, $2, 'dispatching')", [a.accountId, `${a.accountId}:sms:${second.id}`]);
    await expect(handleSmsSendJob(a.accountId, { ...broken, messageId: second.id }, last)).rejects.toThrow();
    expect(await row(second.id)).toMatchObject({ status: 'unclear', reason_code: 'outcome_unknown' });
    // The provider had taken it before the error: accepted, not failed.
    await q("UPDATE outbound_intents SET status='accepted', result='{\"providerMessageId\":\"kept3\"}' WHERE idempotency_key=$1", [`${a.accountId}:sms:${second.id}`]);
    await expect(handleSmsSendJob(a.accountId, { ...broken, messageId: second.id }, last)).rejects.toThrow();
    expect(await row(second.id)).toMatchObject({ status: 'accepted', reason_code: null, provider_message_id: 'kept3' });
    expect(state.sends).toBe(0);
  });

  it('the 400-day sweep takes a queued or unclear row without an open send record, and keeps one with it', async () => {
    const templateId = await ready(a);
    const rows = [await queue(a, templateId), await queue(a, templateId), await queue(a, templateId), await queue(a, templateId)];
    const [stuck, marked, open, fresh] = rows.map((r) => r.id);
    await q("UPDATE sms_messages SET status='unclear' WHERE id=ANY($1::uuid[])", [[marked, open]]);
    for (const [id, status] of [[marked, 'failed'], [open, 'unknown']]) await q('INSERT INTO outbound_intents(account_id, idempotency_key, status) VALUES($1, $2, $3)', [a.accountId, `${a.accountId}:sms:${id}`, status]);
    await q("UPDATE sms_messages SET created_at=now() - interval '401 days' WHERE id=ANY($1::uuid[])", [[stuck, marked, open]]);
    await runDataRetentionSweep();
    expect((await q<{ id: string }>('SELECT id FROM sms_messages WHERE account_id=$1', [a.accountId])).map((r) => r.id).sort()).toEqual([open, fresh].sort());
  });

  it('refuses an unsigned report without the database, and counts a signed one', async () => {
    const connection = randomUUID(), m = randomUUID();
    const counted = async () => (await q<{ n: number }>('SELECT count(*)::int AS n FROM auth_rate_limits'))[0].n;
    expect((await report(connection, m, {}, { s: 'x' })).status).toBe(401);
    expect(await counted()).toBe(0);
    expect((await report(connection, m, { SmsSid: 'sid1', Status: 'sent' })).status).toBe(200);
    expect(await counted()).toBe(1);
  });

  /** One attempt that ends unclear, then "send again" in Needs review: the next turn is the second attempt. */
  const secondAttempt = async () => {
    const sms = await queue(a, await ready(a)), ctx = { ...a.users.admin.context, userId: a.users.admin.userId };
    state.onSend = () => ({ ok: false, error: 'timeout' });
    await expect(handleSmsSendJob(a.accountId, sms.payload, turn)).rejects.toThrow();
    state.onSend = null;
    await resolveNeedsReview(ctx, (await intents(sms.id))[0].id, 'send_again');
    // Each report is handled once, as its job would be.
    const told = async (SmsSid: string, code: string) => {
      await report(await connectionId(a), sms.id, { SmsSid, Status: code.startsWith('23') ? 'failed' : 'sent', DetailedStatusCode: code });
      await deliver(sms.id);
      await q("DELETE FROM jobs WHERE type='sms.report' AND tenant_id=$1", [a.accountId]);
    };
    return { ...sms, ctx, told };
  };

  it('a refused "send again" does not hide that the first, unclear attempt arrived; a delivered row never goes back', async () => {
    const { id, payload, told } = await secondAttempt();
    state.onSend = () => ({ ok: true, status: 400, body: '{}' });
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(await row(id)).toMatchObject({ status: 'failed', reason_code: 'rejected', provider_message_id: null });
    await told('first1', '23010');
    expect(await row(id)).toMatchObject({ status: 'failed', reason_code: 'rejected', provider_message_id: null });
    await told('first1', '20006');
    expect(await row(id)).toMatchObject({ status: 'accepted', reason_code: null, provider_message_id: 'first1' });
    await told('first1', '20005');
    expect(await row(id)).toMatchObject({ status: 'delivered', provider_message_id: 'first1', delivered_at: expect.any(Date) });
    await told('first1', '23010');
    await told('first1', '20006');
    expect((await row(id)).status).toBe('delivered');
    // The job has nothing left to send.
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(state.sends).toBe(2);
  });

  it('a failed report of the first attempt during the second does not hide the second', async () => {
    const { id, payload, told } = await secondAttempt();
    state.onSend = async () => { await told('first1', '23010'); return accepted(); };
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(await row(id)).toMatchObject({ status: 'accepted', reason_code: null, provider_message_id: 'sid2' });
    await told('sid2', '20005');
    expect(await row(id)).toMatchObject({ status: 'delivered', provider_message_id: 'sid2' });
  });

  it.each(['before', 'after'])('the first attempt arrived, the second was accepted and fails: delivered, with the report %s the failure', async (when) => {
    const { id, payload, told } = await secondAttempt();
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(await row(id)).toMatchObject({ status: 'accepted', provider_message_id: 'sid2' });
    // Only "delivered" counts for another attempt.
    await told('first1', '23010');
    await told('first1', '20006');
    expect(await row(id)).toMatchObject({ status: 'accepted', provider_message_id: 'sid2' });
    if (when === 'before') await told('first1', '20005');
    await told('sid2', '23010');
    if (when === 'after') {
      // The other attempt handed to the operator only: no proof.
      await told('first1', '20006');
      expect(await row(id)).toMatchObject({ status: 'failed', reason_code: 'invalid_number', provider_message_id: 'sid2' });
      await told('first1', '20005');
    }
    const arrived = { status: 'delivered', reason_code: null, provider_message_id: 'first1', delivered_at: expect.any(Date) };
    expect(await row(id)).toMatchObject(arrived);
    for (const [sid, code] of [['sid2', '23010'], ['first1', '23010'], ['sid2', '20006'], ['sid2', '20005']]) await told(sid, code);
    expect(await row(id)).toMatchObject(arrived);
    await handleSmsSendJob(a.accountId, payload, turn);
    expect(state.sends).toBe(2);
  });

  it('a delivered report of the first attempt during the second stays; an unclear second goes to Needs review', async () => {
    const first = await secondAttempt();
    state.onSend = async () => { await first.told('first1', '20005'); return accepted(); };
    await handleSmsSendJob(a.accountId, first.payload, turn);
    expect(await row(first.id)).toMatchObject({ status: 'delivered', provider_message_id: 'first1' });
    for (const sql of ['DELETE FROM sms_messages WHERE account_id=$1', 'DELETE FROM sms_templates WHERE account_id=$1', 'DELETE FROM sms_senders WHERE account_id=$1']) await q(sql, [a.accountId]);
    const second = await secondAttempt();
    state.onSend = async () => { await second.told('first2', '23010'); return { ok: false, error: 'timeout' }; };
    await expect(handleSmsSendJob(a.accountId, second.payload, turn)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect(await row(second.id)).toMatchObject({ status: 'unclear', provider_message_id: null });
    expect((await listNeedsReview(second.ctx, { kind: 'sms' })).items).toHaveLength(1);
    await second.told('sid9', '20005');
    expect(await row(second.id)).toMatchObject({ status: 'delivered', provider_message_id: 'sid9' });
  });

  it('503 "throttle limit exceeded" is unclear and never sent again; 429 on the last turn ends as failed', async () => {
    const templateId = await ready(a), last = { attempts: 5, maxAttempts: 5 };
    const throttled = await queue(a, templateId), busy = await queue(a, templateId);
    state.onSend = () => ({ ok: true, status: 503, body: JSON.stringify({ RestException: { Code: 40405 } }) });
    for (let i = 0; i < 2; i += 1) await expect(handleSmsSendJob(a.accountId, throttled.payload, turn)).rejects.toMatchObject({ name: 'UncertainDispatchError' });
    expect([state.sends, (await row(throttled.id)).status]).toEqual([1, 'unclear']);
    state.onSend = () => ({ ok: true, status: 429, body: '{}' });
    await handleSmsSendJob(a.accountId, busy.payload, last);
    expect(await row(busy.id)).toMatchObject({ status: 'failed', reason_code: 'rate_limited', dispatched_at: null });
    await handleSmsSendJob(a.accountId, busy.payload, last);
    expect(state.sends).toBe(2);
  });

  it('the hourly sweep settles rows whose worker died in the last turn, and sends nothing', async () => {
    const templateId = await ready(a), theirs = await queue(b, await ready(b));
    const rows: { id: string }[] = [];
    for (let i = 0; i < 6; i += 1) rows.push(await queue(a, templateId));
    const [none, open, done, waiting, recent, gone] = rows.map((r) => r.id);
    const intent = (id: string, status: string, result: string | null) => q('INSERT INTO outbound_intents(account_id, idempotency_key, status, result, updated_at) VALUES($1, $2, $3, $4, now() - interval \'1 day\')',
      [a.accountId, `${a.accountId}:sms:${id}`, status, result]);
    await intent(open, 'dispatching', null);
    await intent(done, 'accepted', '{"providerMessageId":"kept2"}');
    await q("UPDATE jobs SET status='failed' WHERE dedupe_key=ANY($1::text[])", [[none, open, done, recent].map((id) => `sms:${id}`)]);
    await q('DELETE FROM jobs WHERE dedupe_key=$1', [`sms:${gone}`]);
    await q('ALTER TABLE sms_messages DISABLE TRIGGER set_updated_at');
    try { await q("UPDATE sms_messages SET updated_at=now() - interval '2 hours' WHERE id=ANY($1::uuid[])", [[none, open, done, waiting, gone, theirs.id]]); }
    finally { await q('ALTER TABLE sms_messages ENABLE TRIGGER set_updated_at'); }
    await runDataRetentionSweep();
    expect(await row(none)).toMatchObject({ status: 'failed', reason_code: 'internal_error' });
    expect(await row(gone)).toMatchObject({ status: 'failed', reason_code: 'internal_error' });
    expect(await row(open)).toMatchObject({ status: 'unclear', reason_code: 'outcome_unknown' });
    expect(await row(done)).toMatchObject({ status: 'accepted', provider_message_id: 'kept2' });
    for (const id of [waiting, recent, theirs.id]) expect((await row(id)).status).toBe('queued');
    expect((await listNeedsReview(a.users.admin.context, { kind: 'sms' })).items).toHaveLength(1);
    expect(state.sends).toBe(0);
  });

  it('a send record emptied by an erasure never leads to a second SMS', async () => {
    const templateId = await ready(a), ctx = { ...a.users.admin.context, userId: a.users.admin.userId };
    // A row that is still there: accepted without an id, and its report still counts.
    const kept = await queue(a, templateId);
    await q("INSERT INTO outbound_intents(account_id, idempotency_key, status, result) VALUES($1, $2, 'accepted', '{}')", [a.accountId, `${a.accountId}:sms:${kept.id}`]);
    await q('UPDATE sms_messages SET connection_id=$2 WHERE id=$1', [kept.id, await connectionId(a)]);
    await handleSmsSendJob(a.accountId, kept.payload, turn);
    expect(await row(kept.id)).toMatchObject({ status: 'accepted', provider_message_id: null });
    await report(await connectionId(a), kept.id, { SmsSid: 'sid7', Status: 'sent', DetailedStatusCode: '20005' });
    await deliver(kept.id);
    expect(await row(kept.id)).toMatchObject({ status: 'delivered', provider_message_id: 'sid7' });
    expect(state.sends).toBe(0);

    // SMS to a contact: one sent, one unclear, one on its way while the contact is erased.
    vi.stubEnv('SMS_CAMPAIGNS_ENABLED', 'true');
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Erase Me','919876543210') RETURNING id", [a.accountId, a.users.admin.userId]);
    const sent = await queue(a, templateId), unclear = await queue(a, templateId), running = await queue(a, templateId), all = [sent, unclear, running];
    await q("UPDATE sms_messages SET contact_id=$2, source='campaign' WHERE id=ANY($1::uuid[])", [all.map((s) => s.id), contact.id]);
    await handleSmsSendJob(a.accountId, sent.payload, turn);
    state.onSend = () => ({ ok: false, error: 'timeout' });
    await expect(handleSmsSendJob(a.accountId, unclear.payload, turn)).rejects.toThrow();
    state.onSend = async () => { await runContactErasure(a.accountId, { contactId: contact.id }); return accepted(); };
    await handleSmsSendJob(a.accountId, running.payload, turn);
    state.onSend = null;
    const records = async (sms: { id: string }) => q('SELECT status, result FROM outbound_intents WHERE idempotency_key=$1', [`${a.accountId}:sms:${sms.id}`]);
    expect(await records(sent)).toEqual([{ status: 'accepted', result: {} }]);
    expect(await records(running)).toEqual([{ status: 'accepted', result: {} }]);
    expect(await records(unclear)).toEqual([{ status: 'unknown', result: null }]);
    for (const sms of all) { expect(await row(sms.id)).toBeUndefined(); await handleSmsSendJob(a.accountId, sms.payload, turn); }
    // A report for an erased row finds nothing; "send again" sends nothing.
    await report(await connectionId(a), sent.id, { SmsSid: 'sid1', Status: 'sent', DetailedStatusCode: '20005' });
    await deliver(sent.id);
    await resolveNeedsReview(ctx, (await intents(unclear.id))[0].id, 'send_again');
    await handleSmsSendJob(a.accountId, unclear.payload, turn);
    expect(state.sends).toBe(3);
  });

  it('limits reports per connection', async () => {
    const connection = randomUUID(), m = randomUUID();
    const { checkRateLimit } = await import('@/lib/rate-limit');
    for (let i = 0; i < 1200; i += 100) await Promise.all(Array.from({ length: 100 }, () => checkRateLimit(`smsReport:${connection}`, { limit: 1200, windowMs: 60_000 })));
    expect((await report(connection, m, {})).status).toBe(429);
  });
});
