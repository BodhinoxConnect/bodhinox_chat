/// <reference types="vite/client" />
// v3.4-e on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch and a fixed answer for the model: the list of fields, making a
// proposal, accept, dismiss, undo, an unclear answer, "apply without asking" and its phone proof, tenancy, masking and every delete path.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn(), runAiTask: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/ai/task', async (original) => ({ ...(await original<typeof import('@/lib/ai/task')>()), runAiTask: h.runAiTask }));

import { GET as LIST } from '@/app/api/ai/crm-proposals/route';
import { POST as DECIDE } from '@/app/api/ai/crm-proposals/[id]/route';
import { GET as FIELDS } from '@/app/api/integrations/crm/[provider]/fields/route';
import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { listCrmLog, retryCrmLog } from '@/lib/integrations/crm/log';
import { handleCrmSyncJob } from '@/lib/integrations/crm/sync';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { buildWorkspaceExport } from '@/lib/jobs/workspace-export';
import { resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { applyCustomerRevoke } from '@/lib/whatsapp/message-revoke';
import { encrypt } from '@/lib/whatsapp/encryption';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { enqueueCrmProposalsForInbound, handleCrmProposalsJob } from './crm-proposals';
import { runAiRetentionSweep, scheduleAiRetention } from './retention';

type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });
const PROPS = [
  { name: 'team', label: 'Team', type: 'string' }, { name: 'people', label: 'People', type: 'number' }, { name: 'city', label: 'City', type: 'string' },
  { name: 'mobilephone', label: 'Mobile', type: 'string' }, { name: 'deal_status', label: 'Deal status', type: 'string' }, { name: 'nick', label: 'Nick', type: 'string' },
  { name: 'plan', label: 'Plan', type: 'enumeration', fieldType: 'select', options: [{ value: 'p_a', label: 'Basic' }, { value: 'p_b', label: 'Pro' }] },
  { name: 'country', label: 'Country', type: 'enumeration', fieldType: 'select', options: Array.from({ length: 250 }, (_, i) => ({ value: `country_${i}`, label: `Country ${i}` })) },
  { name: 'renews', label: 'Renews', type: 'date', fieldType: 'date' },
].map((p) => ({ fieldType: p.type === 'number' ? 'number' : 'text', ...p }));
/** The stand-in for HubSpot. */
const hub = { fields: {} as Record<string, string>, phones: [] as { id: string; phone: string }[], writes: [] as Record<string, string>[], onWrite: null as null | (() => Reply) };
async function answer(url: string, init: { body?: string; method?: string }): Promise<Reply> {
  const u = new URL(url), body = init.body ? JSON.parse(init.body) : {};
  if (u.pathname.includes('/properties/')) return reply(200, { results: PROPS });
  if (u.pathname.endsWith('/contacts/search')) return reply(200, { results: hub.phones.filter((p) => p.phone === body.filterGroups[0].filters[0].value).map((p) => ({ id: p.id, properties: { phone: p.phone } })) });
  if (/\/contacts\/\d+$/.test(u.pathname)) {
    if (!init.body) return reply(200, { id: '901', properties: hub.fields });
    hub.writes.push(body.properties);
    if (hub.onWrite) return hub.onWrite();
    Object.assign(hub.fields, body.properties);
    return reply(200, { id: '901' });
  }
  return reply(200, { results: [] });
}
const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const LISTED = [{ name: 'team', label: 'Team', type: 'text', objects: ['contact'], when: 'names their team', auto: false }, { name: 'people', label: 'People', type: 'number', objects: ['contact'], when: '', auto: false }];
/** Only a choice or a day may be written without asking. */
const AUTO = [{ ...LISTED[0], type: 'choice', options: ['Sales', 'Old', 'New'].map((value) => ({ value, label: value })), auto: true }];

describe.skipIf(!fixtureDatabaseUrls())('the AI proposes CRM values (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  type Chat = { t: TenantFixture; connection: string; contact: string; phone: string; conversation: string; message: string };

  const say = async (chat: Omit<Chat, 'message'>, content: string) => (await q<{ id: string }>(
    "INSERT INTO messages(account_id,conversation_id,sender_type,content_type,content_text,message_id,status) VALUES($1,$2,'customer','text',$3,$4,'delivered') RETURNING id::text AS id",
    [chat.t.accountId, chat.conversation, content, `wamid.${randomUUID()}`]))[0].id;
  const connect = async (t: TenantFixture, fields: unknown[]) => (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,ai_write_fields)
    VALUES($1,'hubspot',$2,now() + interval '1 hour','4242','Shop portal',$3) RETURNING id::text AS id`, [t.accountId, encrypt(JSON.stringify({ access_token: 'a', refresh_token: 'r' })), JSON.stringify(fields)]))[0].id;
  const person = async (t: TenantFixture, connection: string, externalId = '901', number = t.whatsappConfigId): Promise<Chat> => {
    const phone = `+9198${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [contact] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha',$3) RETURNING id::text AS id", [t.accountId, t.users.owner.userId, phone]);
    await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact',$4,'found')", [t.accountId, connection, contact.id, externalId]);
    const [conversation] = await q<{ id: string }>("INSERT INTO conversations(account_id,user_id,contact_id,whatsapp_config_id,status) VALUES($1,$2,$3,$4,'open') RETURNING id::text AS id",
      [t.accountId, t.users.owner.userId, contact.id, number]);
    const chat = { t, connection, contact: contact.id, phone, conversation: conversation.id };
    return { ...chat, message: await say(chat, 'We are 40 people, call +919812345678') };
  };
  const open = async (fields: unknown[] = LISTED, t = pair.a) => person(t, await connect(t, fields));
  const model = (...proposals: { field: string; value: string; message?: string }[]) =>
    h.runAiTask.mockResolvedValue({ ok: true, value: { proposals: proposals.map((p) => ({ message: 'm1', confidence: 0.9, ...p })) }, guardFlags: [] });
  const make = (chat: Chat) => handleCrmProposalsJob(chat.t.accountId, { conversationId: chat.conversation }, { attempts: 1, maxAttempts: 3 });
  const rows = (chat: Chat) => q<Record<string, unknown> & { id: string; status: string }>('SELECT * FROM ai_crm_proposals WHERE conversation_id=$1 ORDER BY created_at, id', [chat.conversation]);
  /** A waiting proposal: People 40. */
  const waiting = async (chat: Chat) => { model({ field: 'f2', value: '40' }); await make(chat); const [row] = await rows(chat); return row.id; };
  const decide = async (chat: Chat, id: string, action: string, role: FixtureRole = 'agent', t = chat.t) => {
    const res = await callRoute(DECIDE, await signedRequest(t.users[role], 'POST', `/api/ai/crm-proposals/${id}`, { action }), { id });
    return [res.status, await res.json()] as const;
  };
  const list = async (chat: Chat, role: FixtureRole = 'agent', t = chat.t) => callRoute(LIST, await signedRequest(t.users[role], 'GET', `/api/ai/crm-proposals?conversation=${chat.conversation}`));
  const listed = async (chat: Chat) => (await (await list(chat)).json()).proposals;
  const pushJobs = (t: TenantFixture) => q<{ id: string; payload: Record<string, unknown> }>("SELECT id::text AS id, payload FROM jobs WHERE tenant_id=$1 AND type='crm.sync' AND payload->>'kind'='ai_update' AND status='pending' ORDER BY created_at", [t.accountId]);
  /** Runs every queued write once, as the worker would. */
  const push = async (t: TenantFixture, attempts = 1) => {
    for (const job of await pushJobs(t)) {
      await q("UPDATE jobs SET status='done' WHERE id=$1", [job.id]);
      await withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts: 5 }), job.id);
    }
  };
  /** Runs `during` while the workspace may send nothing by itself. */
  const paused = async (during: () => Promise<void>) => {
    await q('UPDATE accounts SET is_demo=true WHERE id=$1', [pair.a.accountId]);
    try { await during(); } finally { await q('UPDATE accounts SET is_demo=false WHERE id=$1', [pair.a.accountId]); }
  };
  const patch = async (role: FixtureRole, body: unknown) => {
    const res = await PATCH(await signedRequest(pair.a.users[role], 'PATCH', '/api/integrations/crm/hubspot', body), ctx({ provider: 'hubspot' }));
    return [res.status, await res.json()] as const;
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'v34e' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret', AI_CRM_WRITE_ENABLED: 'true', AI_ENABLED: 'true' })) vi.stubEnv(k, v);
    Object.assign(hub, { fields: {}, phones: [], writes: [], onWrite: null });
    h.safeFetch.mockReset(); h.safeFetch.mockImplementation(answer); h.runAiTask.mockReset();
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [accounts]);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture(); await disconnectDatabases();
  }, 60_000);

  describe('the list of fields', () => {
    it('offers no owner, phone or core field and says which may be written without asking', async () => {
      await connect(pair.a, []);
      const res = await FIELDS(await signedRequest(pair.a.users.admin, 'GET', '/api/integrations/crm/hubspot/fields?for=ai'), ctx({ provider: 'hubspot' }));
      const { fields } = await res.json() as { fields: { name: string; auto_allowed: boolean; auto_refused: string | null }[] };
      expect(Object.fromEntries(fields.map((f) => [f.name, f.auto_refused]))).toEqual({ team: 'text', people: 'number', deal_status: 'stage', nick: 'text', plan: null, country: null, renews: null });
      expect(fields.every((f) => f.auto_allowed === !f.auto_refused)).toBe(true);
      // Its options alone pass the 8,000 bytes of the column.
      expect(await patch('owner', { ai_write_fields: [{ name: 'country' }] })).toMatchObject([400, { code: 'ai_list_too_long' }]);
      expect((await patch('owner', { ai_write_fields: [{ name: 'plan', auto: true }, { name: 'renews' }] }))[0]).toBe(200);
    });
    it('takes names from an admin and everything else from the CRM; only the owner lets a field be written without asking', async () => {
      await connect(pair.a, []);
      expect(await patch('admin', { ai_write_fields: [{ name: 'team', when: 'names it' }] })).toMatchObject([200, { settings: { ai_write_fields: [{ name: 'team', label: 'Team', type: 'text', objects: ['contact'], when: 'names it', auto: false }] } }]);
      expect(await patch('admin', { ai_write_fields: [{ name: 'plan', when: 'names it', auto: true }] })).toMatchObject([403, { code: 'forbidden' }]);
      expect((await patch('owner', { ai_write_fields: [{ name: 'plan', when: 'names it', auto: true }] }))[0]).toBe(200);
      // An admin may keep it as it is, not widen it.
      expect((await patch('admin', { ai_write_fields: [{ name: 'plan', when: 'names it', auto: true }, { name: 'nick' }] }))[0]).toBe(200);
      expect((await patch('admin', { ai_write_fields: [{ name: 'plan', when: 'always', auto: true }] }))[0]).toBe(403);
      for (const name of ['people', 'deal_status', 'team']) expect((await patch('owner', { ai_write_fields: [{ name, auto: true }] }))[0]).toBe(400);
      for (const name of ['mobilephone', 'city', 'no_such_field']) expect((await patch('owner', { ai_write_fields: [{ name }] }))[0]).toBe(400);
      expect((await patch('agent', { ai_write_fields: [] }))[0]).toBe(403);
    });
    it('a field has one writer: the map and the chat link refuse a listed one', async () => {
      await connect(pair.a, LISTED);
      const [custom] = await q<{ id: string }>("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text') RETURNING id::text AS id", [pair.a.accountId, pair.a.users.owner.userId, `Team ${randomUUID()}`]);
      expect((await patch('admin', { field_map: [{ custom_field_id: custom.id, target: 'team' }] }))[0]).toBe(400);
      expect((await patch('admin', { chat_link_field: 'team' }))[0]).toBe(400);
      expect((await patch('admin', { field_map: [{ custom_field_id: custom.id, target: 'nick' }] }))[0]).toBe(200);
      expect((await patch('admin', { ai_write_fields: [{ name: 'nick' }] }))[0]).toBe(400);
    });
    it('is refused and not shown while the switch is off', async () => {
      await connect(pair.a, LISTED);
      vi.stubEnv('AI_CRM_WRITE_ENABLED', '1');
      expect(await patch('owner', { ai_write_fields: [] })).toMatchObject([503, { code: 'not_enabled' }]);
      expect((await patch('owner', { push_new_contacts: false }))[1].settings).not.toHaveProperty('ai_write_fields');
    });
  });

  describe('making proposals', () => {
    it('queues one job per chat in ten minutes, only for a linked contact, a list and the switch', async () => {
      const chat = await open();
      const at = 1_900_000_000_000;
      expect([await enqueueCrmProposalsForInbound(pair.a.accountId, chat.conversation, at), await enqueueCrmProposalsForInbound(pair.a.accountId, chat.conversation, at + 1000)]).toEqual([true, true]);
      expect(await q("SELECT payload, dedupe_key FROM jobs WHERE tenant_id=$1 AND type='ai.crm_proposals'", [pair.a.accountId])).toEqual([{ payload: { conversationId: chat.conversation }, dedupe_key: expect.stringMatching(/^ai-crm:/) }]);
      await q("UPDATE crm_connections SET ai_write_fields='[]' WHERE id=$1", [chat.connection]);
      expect(await enqueueCrmProposalsForInbound(pair.a.accountId, chat.conversation)).toBe(false);
      vi.stubEnv('AI_CRM_WRITE_ENABLED', '');
      expect(await enqueueCrmProposalsForInbound(pair.a.accountId, chat.conversation)).toBe(false);
    });
    it('stores what differs, once per message and field, and writes nothing', async () => {
      const chat = await open();
      hub.fields = { team: 'Sales' };
      model({ field: 'f1', value: 'Sales' }, { field: 'f2', value: '40' });
      await make(chat); await make(chat);
      expect(await rows(chat)).toMatchObject([{ field: 'people', new_value: '40', old_value: null, status: 'waiting', auto: false, record_proven: false, external_id: '901', message_id: chat.message }]);
      expect(hub.writes).toEqual([]);
      expect(await pushJobs(pair.a)).toEqual([]);
      const { untrusted } = h.runAiTask.mock.calls[0][0];
      expect(untrusted.map((b: { source: string }) => b.source)).toEqual(['crm', 'customer']);
    });
    it('a newer value replaces the waiting one; a dismissed value is not asked again', async () => {
      const chat = await open();
      const first = await waiting(chat);
      await say(chat, 'sorry, 45');
      model({ field: 'f2', value: '45', message: 'm2' });
      await make(chat);
      expect((await rows(chat)).map((r) => [r.status, r.new_value])).toEqual([['expired', '40'], ['waiting', '45']]);
      expect(first).not.toBe((await listed(chat))[0].id);
      expect(await decide(chat, (await listed(chat))[0].id, 'dismiss')).toEqual([200, { status: 'dismissed' }]);
      await say(chat, 'as I said, 45');
      model({ field: 'f2', value: '45', message: 'm3' });
      await make(chat);
      expect(await listed(chat)).toEqual([]);
    });
    it('takes a choice by its label, writes the value of the CRM, and leaves out a field that the kind of record does not have', async () => {
      const plan = { name: 'plan', label: 'Plan', type: 'choice', objects: ['contact'], options: [{ value: 'p_a', label: 'Basic' }, { value: 'p_b', label: 'Pro' }], when: '', auto: false };
      const chat = await open([plan, { ...LISTED[0], objects: ['lead'] }]);
      hub.fields = { plan: 'p_old' };
      model({ field: 'f1', value: 'Pro' }, { field: 'f2', value: 'Sales' });
      await make(chat);
      const [shown] = await listed(chat);
      expect((await rows(chat)).map((r) => [r.field, r.new_value])).toEqual([['plan', 'p_b']]);
      expect(shown).toMatchObject({ value: 'Pro', current: 'p_old' });
      await decide(chat, shown.id, 'accept'); await push(pair.a);
      expect(hub.writes).toEqual([{ plan: 'p_b' }]);
      // The CRM lists the old choice no more: a person has to do it there.
      expect((await listed(chat))[0].undo).toBe('manual');
      expect(await decide(chat, shown.id, 'undo')).toMatchObject([409, { code: 'not_undoable' }]);
      await q("UPDATE crm_record_links SET external_object='lead' WHERE contact_id=$1", [chat.contact]);
      await say(chat, 'Basic then');
      model({ field: 'f1', value: 'Basic', message: 'm2' });
      await make(chat);
      expect(await rows(chat)).toHaveLength(1);
    });
    it('reads no deleted message, no health topic and nothing of a paused or switched-off workspace', async () => {
      const chat = await open();
      await q('UPDATE messages SET deleted_by_customer_at=now() WHERE id=$1', [chat.message]);
      await make(chat);
      expect(h.runAiTask).not.toHaveBeenCalled();
      await say(chat, 'I have diabetes and need my insulin dose');
      await make(chat);
      expect(h.runAiTask).not.toHaveBeenCalled();
      await say(chat, 'We are 40');
      await paused(async () => { await make(chat); });
      vi.stubEnv('AI_CRM_WRITE_ENABLED', 'false');
      await make(chat);
      expect(h.runAiTask).not.toHaveBeenCalled();
      // The same chat is read once nothing stops it, still without the health message.
      vi.stubEnv('AI_CRM_WRITE_ENABLED', 'true');
      model(); await make(chat);
      expect(h.runAiTask).toHaveBeenCalledTimes(1);
      const asked = JSON.stringify(h.runAiTask.mock.calls);
      expect(asked).toContain('We are 40');
      expect(asked).not.toContain('insulin');
    });
  });

  describe('accept, dismiss, undo', () => {
    it('accepted twice writes once, and the old value can be put back once', async () => {
      const chat = await open();
      hub.fields = { people: '12' };
      const id = await waiting(chat);
      const both = await Promise.all([decide(chat, id, 'accept'), decide(chat, id, 'accept', 'admin')]);
      expect(both.map(([status]) => status).sort()).toEqual([200, 409]);
      await push(pair.a);
      expect(hub.writes).toEqual([{ people: '40' }]);
      expect(await listed(chat)).toMatchObject([{ field: 'People', current: '12', value: '40', status: 'applied', undo: 'available', can_decide: false }]);
      expect(await q("SELECT kind, status, code FROM crm_sync_log WHERE connection_id=$1", [chat.connection])).toEqual([{ kind: 'ai_update', status: 'done', code: 'updated' }]);
      expect(await decide(chat, id, 'accept')).toMatchObject([409, { code: 'decided' }]);
      const undone = await Promise.all([decide(chat, id, 'undo'), decide(chat, id, 'undo')]);
      expect(undone.map(([status]) => status).sort()).toEqual([200, 409]);
      await push(pair.a);
      expect(hub.writes).toEqual([{ people: '40' }, { people: '12' }]);
      expect((await listed(chat)).map((p: { is_undo: boolean; undo: unknown }) => [p.is_undo, p.undo])).toEqual([[true, null], [false, null]]);
      // No value in jobs, the CRM log, the send record or the audit.
      const kept = JSON.stringify([await q("SELECT payload FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]), await q("SELECT result, last_error FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:ai_update'", [pair.a.accountId]),
        await q("SELECT action, metadata FROM audit_logs WHERE account_id=$1 AND action LIKE 'ai.crm_proposal%'", [pair.a.accountId])]);
      expect(kept).toContain('ai.crm_proposal_undo');
      expect(kept).not.toMatch(/"(40|12)"/);
    });
    it('an empty old value cannot be put back', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept'); await push(pair.a);
      expect((await listed(chat))[0]).toMatchObject({ undo: 'manual', current: null });
      expect(await decide(chat, id, 'undo')).toMatchObject([409, { code: 'not_undoable' }]);
    });
    it('writes nothing when the value changed in the CRM meanwhile', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept');
      hub.fields = { people: '99' };
      await push(pair.a);
      expect(hub.writes).toEqual([]);
      expect((await rows(chat))[0].status).toBe('changed_meanwhile');
    });
    it('an unclear answer is never repeated and is settled under Needs review', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept');
      hub.onWrite = () => ({ ok: false, error: 'timeout' });
      await expect(push(pair.a)).rejects.toBeInstanceOf(UncertainDispatchError);
      await expect(withLeaseScope(() => undefined, () => handleCrmSyncJob(pair.a.accountId, { connectionId: chat.connection, kind: 'ai_update', subjectId: id }, { attempts: 2, maxAttempts: 5 }), randomUUID())).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(hub.writes).toHaveLength(1);
      expect((await listed(chat))[0]).toMatchObject({ status: 'unknown', can_decide: false });
      const actor = { accountId: pair.a.accountId, userId: pair.a.users.owner.userId, sessionId: randomUUID(), role: 'owner' as const };
      const [log] = (await listCrmLog(actor, 'hubspot', 0)).items;
      expect(log).toMatchObject({ kind: 'ai_update', status: 'unknown', can_retry: false });
      await expect(retryCrmLog(actor, 'hubspot', log.id)).rejects.toMatchObject({ code: 'not_retryable' });
      const [intent] = await q<{ id: string }>("SELECT id::text AS id FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%:${id}:ai_update`]);
      await resolveNeedsReview(actor, intent.id, 'was_sent');
      vi.stubEnv('AI_CRM_WRITE_ENABLED', '');
      await push(pair.a);
      expect(hub.writes).toHaveLength(1);
      expect((await rows(chat))[0]).toMatchObject({ status: 'applied', old_value: null, new_value: '40' });
    });
    it('an unclear write that did arrive can still be put back after an admin tried it again', async () => {
      const chat = await open(); hub.fields = { people: '12' };
      const id = await waiting(chat);
      await decide(chat, id, 'accept');
      hub.onWrite = () => { hub.fields.people = '40'; return { ok: false, error: 'timeout' }; };
      await expect(push(pair.a)).rejects.toBeInstanceOf(UncertainDispatchError);
      const [intent] = await q<{ id: string }>("SELECT id::text AS id FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%:${id}:ai_update`]);
      expect(await resolveNeedsReview({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }, intent.id, 'send_again')).toMatchObject({ requeued: true });
      await push(pair.a);
      expect(hub.writes).toHaveLength(1);
      expect(await listed(chat)).toMatchObject([{ status: 'applied', current: '12', value: '40', undo: 'available' }]);
    });
    it('a value an admin has to try again is written once more only when the CRM does not have it', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept');
      hub.onWrite = () => ({ ok: false, error: 'timeout' });
      await expect(push(pair.a)).rejects.toBeInstanceOf(UncertainDispatchError);
      hub.onWrite = null;
      const [intent] = await q<{ id: string }>("SELECT id::text AS id FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [pair.a.accountId, `%:${id}:ai_update`]);
      await resolveNeedsReview({ accountId: pair.a.accountId, userId: pair.a.users.owner.userId, role: 'owner' }, intent.id, 'send_again');
      await push(pair.a);
      expect(hub.fields.people).toBe('40');
      expect((await rows(chat))[0]).toMatchObject({ status: 'applied', old_value: null });
      expect(await push(pair.a)).toBeUndefined();
      expect(hub.writes).toHaveLength(2);
    });
    it('a definite no is told and not repeated', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept');
      hub.onWrite = () => reply(400, { category: 'VALIDATION_ERROR' });
      await push(pair.a);
      expect(hub.writes).toHaveLength(1);
      expect((await rows(chat))[0].status).toBe('failed');
    });
    it('stops with nothing sent: field off the list, switch off, another record by now, paused workspace', async () => {
      const chat = await open(); const id = await waiting(chat);
      await decide(chat, id, 'accept');
      vi.stubEnv('AI_CRM_WRITE_ENABLED', '');
      await push(pair.a);
      expect((await rows(chat))[0]).toMatchObject({ status: 'waiting', code: 'turned_off', decided_by: null });
      vi.stubEnv('AI_CRM_WRITE_ENABLED', 'true');
      // Accepted again: a new job.
      expect((await decide(chat, id, 'accept'))[0]).toBe(200);
      await paused(() => push(pair.a));
      expect((await rows(chat))[0]).toMatchObject({ status: 'waiting', code: 'workspace_paused', decided_by: null });
      expect((await decide(chat, id, 'accept'))[0]).toBe(200);
      await q("UPDATE crm_connections SET ai_write_fields='[]' WHERE id=$1", [chat.connection]);
      await push(pair.a);
      expect((await rows(chat))[0]).toMatchObject({ status: 'failed', code: 'not_listed' });
      const other = await person(pair.a, chat.connection);
      await q('UPDATE crm_connections SET ai_write_fields=$2 WHERE id=$1', [chat.connection, JSON.stringify(LISTED)]);
      const second = await waiting(other);
      await decide(other, second, 'accept');
      await q("UPDATE crm_record_links SET external_id='902' WHERE contact_id=$1", [other.contact]);
      await push(pair.a);
      expect((await rows(other))[0]).toMatchObject({ status: 'failed', code: 'not_linked' });
      await q("UPDATE crm_record_links SET external_id='901' WHERE contact_id=$1", [other.contact]);
      await say(other, 'We are 41');
      model({ field: 'f2', value: '41', message: 'm2' });
      await make(other);
      const third = (await listed(other)).find((p: { status: string }) => p.status === 'waiting').id;
      await q("UPDATE crm_connections SET ai_write_fields='[]' WHERE id=$1", [chat.connection]);
      expect(await decide(other, third, 'accept')).toMatchObject([409, { code: 'not_listed' }]);
      expect(hub.writes).toEqual([]);
    });
    it('is for agents who see the chat, in their own workspace, with CSRF proof', async () => {
      const chat = await open(); const id = await waiting(chat);
      expect((await list(chat, 'viewer')).status).toBe(403);
      expect((await list(chat, 'owner', pair.b)).status).toBe(404);
      expect((await decide(chat, id, 'accept', 'owner', pair.b))[0]).toBe(404);
      expect((await decide(chat, id, 'accept', 'viewer'))[0]).toBe(403);
      expect((await decide(chat, id, 'write'))[0]).toBe(400);
      const bare = await signedRequest(pair.a.users.agent, 'POST', `/api/ai/crm-proposals/${id}`, { action: 'accept' });
      bare.headers.delete('x-csrf-token');
      expect((await callRoute(DECIDE, bare, { id })).status).toBe(403);
      await q("UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND role='agent'", [pair.a.accountId]);
      expect((await listed(chat))[0].reason).not.toContain('919812345678');
      await q("UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=$1", [pair.a.accountId]);
      // Read from a message an admin hid: the value says what the message says.
      vi.stubEnv('HIDE_MESSAGE_ENABLED', 'true');
      await q('UPDATE messages SET hidden_at=now(), hidden_by=$2 WHERE id=$1', [chat.message, pair.a.users.admin.userId]);
      expect(await listed(chat)).toEqual([]);
      expect((await decide(chat, id, 'accept'))[0]).toBe(404);
      expect((await (await list(chat, 'admin')).json()).proposals).toHaveLength(1);
      await q('UPDATE messages SET hidden_at=NULL, hidden_by=NULL WHERE id=$1', [chat.message]);
      // A workspace where agents see their own chats only.
      await q("INSERT INTO workspace_inbox_settings(account_id,agent_visibility) VALUES($1,'assigned') ON CONFLICT (account_id) DO UPDATE SET agent_visibility='assigned'", [pair.a.accountId]);
      try {
        await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [chat.conversation, pair.a.users.owner.userId]);
        expect([(await list(chat)).status, (await decide(chat, id, 'accept'))[0]]).toEqual([404, 404]);
        await q('UPDATE conversations SET assigned_agent_id=$2 WHERE id=$1', [chat.conversation, pair.a.users.agent.userId]);
        expect(await listed(chat)).toHaveLength(1);
      } finally { await q("UPDATE workspace_inbox_settings SET agent_visibility='all' WHERE account_id=$1", [pair.a.accountId]); }
      vi.stubEnv('AI_CRM_WRITE_ENABLED', '');
      expect([(await list(chat)).status, (await decide(chat, id, 'accept'))[0]]).toEqual([404, 404]);
    });
  });

  describe('apply without asking', () => {
    const team = { field: 'f1', value: 'Sales' };
    it('writes only to the one record the CRM finds under the number of the WhatsApp chat', async () => {
      const chat = await open(AUTO);
      model(team);
      await make(chat);
      expect((await rows(chat))[0]).toMatchObject({ status: 'waiting', auto: false, record_proven: false });
      expect((await listed(chat))[0].record_proven).toBe(false);
      const proven = await person(pair.a, chat.connection);
      hub.phones = [{ id: '901', phone: proven.phone }];
      await make(proven);
      expect((await rows(proven))[0]).toMatchObject({ status: 'queued', auto: true, record_proven: true, decided_by: null });
      await push(pair.a);
      expect(hub.writes).toEqual([{ team: 'Sales' }]);
    });
    it('checks the proof again before it writes', async () => {
      const chat = await open(AUTO);
      hub.phones = [{ id: '901', phone: chat.phone }];
      model(team); await make(chat);
      hub.phones.push({ id: '902', phone: chat.phone });
      await push(pair.a);
      expect(hub.writes).toEqual([]);
      expect((await rows(chat))[0]).toMatchObject({ status: 'waiting', auto: false, code: 'not_proven' });
    });
    it('never a text field, also when the saved list still says so', async () => {
      const chat = await open([{ ...LISTED[0], auto: true }]);
      hub.phones = [{ id: '901', phone: chat.phone }];
      model(team); await make(chat);
      expect(await rows(chat)).toMatchObject([{ status: 'waiting', auto: false, record_proven: true }]);
      expect(await pushJobs(pair.a)).toEqual([]);
    });
    it('is dropped when the customer deletes the message before the write', async () => {
      const chat = await open(AUTO);
      hub.phones = [{ id: '901', phone: chat.phone }];
      model(team); await make(chat);
      await q('UPDATE ai_crm_proposals SET message_id=NULL WHERE conversation_id=$1', [chat.conversation]);
      await push(pair.a);
      expect(hub.writes).toEqual([]);
      expect(await rows(chat)).toMatchObject([{ status: 'dismissed', new_value: null, old_value: null }]);
    });
    it('does not write a value again from an older message after somebody corrected it in the CRM', async () => {
      const chat = await open(AUTO);
      hub.phones = [{ id: '901', phone: chat.phone }];
      await say(chat, 'Sales, as I said');
      model(team); await make(chat); await push(pair.a);
      hub.fields.team = 'New';
      model({ ...team, message: 'm2' }); await make(chat); await push(pair.a);
      expect(hub.writes).toEqual([{ team: 'Sales' }]);
      expect(await rows(chat)).toHaveLength(1);
    });
    it('never for a username contact, another channel, or a record that has the number from us', async () => {
      const chat = await open(AUTO);
      hub.phones = [{ id: '901', phone: chat.phone }];
      model(team);
      await q('UPDATE crm_record_links SET push_seq=1 WHERE contact_id=$1', [chat.contact]);
      await make(chat);
      const named = await person(pair.a, chat.connection);
      hub.phones = [{ id: '901', phone: named.phone }];
      await q("UPDATE contacts SET wa_username='asha' WHERE id=$1", [named.contact]);
      await make(named);
      // The same person with the same proven number, writing on Instagram and on the website.
      const elsewhere: Chat[] = [];
      for (const channel of ['instagram', 'webchat'] as const) {
        const other = await person(pair.a, chat.connection);
        const [sender] = channel === 'instagram'
          ? await q<{ id: string }>("INSERT INTO instagram_accounts(account_id,ig_user_id,username,access_token_enc,scopes,connected_by_user_id) VALUES($1,$2,'shop',$3,$4,$5) RETURNING id::text AS id",
            [pair.a.accountId, `8${Date.now()}`, encrypt('test-only-ig-token'), ['instagram_business_basic'], pair.a.users.owner.userId])
          : await q<{ id: string }>("INSERT INTO web_widgets(account_id,name,public_key,allowed_domains) VALUES($1,'Site',$2,ARRAY['shop.example.com']) RETURNING id::text AS id", [pair.a.accountId, `wk_${randomUUID().replaceAll('-', '').slice(0, 24)}`]);
        await q(`UPDATE conversations SET channel=$2, whatsapp_config_id=NULL, ${channel === 'instagram' ? 'instagram_account_id' : 'web_widget_id'}=$3 WHERE id=$1`, [other.conversation, channel, sender.id]);
        hub.phones = [{ id: '901', phone: other.phone }];
        await make(other);
        elsewhere.push(other);
      }
      for (const one of [chat, named, ...elsewhere]) expect(await rows(one)).toMatchObject([{ status: 'waiting', auto: false, record_proven: false }]);
      expect(await pushJobs(pair.a)).toEqual([]);
    });
    it('stops at twenty in 24 hours, and after staff put a value back', async () => {
      const chat = await open(AUTO);
      hub.phones = [{ id: '901', phone: chat.phone }]; hub.fields = { team: 'Old' };
      model(team); await make(chat); await push(pair.a);
      const [first] = await rows(chat);
      expect((await decide(chat, first.id, 'undo'))[0]).toBe(200);
      await push(pair.a);
      expect(hub.fields.team).toBe('Old');
      await say(chat, 'Sales team here');
      model({ ...team, message: 'm2' });
      await make(chat);
      expect((await rows(chat)).at(-1)).toMatchObject({ status: 'waiting', auto: false, record_proven: true });
      const busy = await person(pair.a, chat.connection);
      hub.phones = [{ id: '901', phone: busy.phone }];
      await q(`INSERT INTO ai_crm_proposals(account_id,connection_id,contact_id,conversation_id,external_id,field,field_type,new_value,status,auto,decided_at,applied_at)
        SELECT $1,$2,$3,$4,'901','x','text','v','applied',true,now(),now() FROM generate_series(1,19)`, [pair.a.accountId, busy.connection, busy.contact, busy.conversation]);
      model(team); await make(busy);
      expect((await rows(busy)).filter((r) => r.field === 'team')).toMatchObject([{ status: 'waiting', auto: false }]);
    });
  });

  describe('deleting', () => {
    it('a deleted message dismisses its proposal and clears the words; an applied one keeps its values', async () => {
      const chat = await open(); await waiting(chat);
      const [message] = await q<{ message_id: string }>('SELECT message_id FROM messages WHERE id=$1', [chat.message]);
      expect(await applyCustomerRevoke({ accountId: pair.a.accountId, whatsappConfigId: pair.a.whatsappConfigId, originalMessageId: message.message_id, at: null,
        identity: { phone: chat.phone.slice(1), waUserId: null } as never })).toBe('tombstoned');
      expect(await rows(chat)).toMatchObject([{ status: 'dismissed', new_value: null, old_value: null, reason: null, message_id: null }]);
      const other = await person(pair.a, chat.connection);
      const id = await waiting(other);
      await decide(other, id, 'accept'); await push(pair.a);
      await q('DELETE FROM messages WHERE id=$1', [other.message]);
      expect(await rows(other)).toMatchObject([{ status: 'applied', new_value: '40', reason: null, message_id: null }]);
    });
    it('an erased contact takes its proposals along and is counted; the export has them', async () => {
      const chat = await open(); await waiting(chat);
      const sink = { write: async () => undefined } as never;
      expect(await buildWorkspaceExport(pair.a.accountId, randomUUID(), sink)).toMatchObject({ ai_crm_proposals: expect.any(Number) });
      expect(await runContactErasure(pair.a.accountId, { contactId: chat.contact })).toMatchObject({ crmProposals: 1 });
      expect(await rows(chat)).toEqual([]);
    });
    it('merging two chats keeps one open proposal per field, the one being written before one that waits', async () => {
      const keep = await open(), gone = await person(pair.a, keep.connection), third = await person(pair.a, keep.connection);
      const first = await waiting(keep); const second = await waiting(gone); await waiting(third);
      await q("UPDATE contacts SET phone='' WHERE id=ANY($1::uuid[])", [[gone.contact, third.contact]]);
      await q("UPDATE ai_crm_proposals SET status='queued', decided_at=now() WHERE id=$1", [second]);
      const admin = { accountId: pair.a.accountId, userId: pair.a.users.admin.userId, role: 'admin' as const };
      await mergeContacts(admin, keep.contact, gone.contact);
      expect((await rows(keep)).map((r) => [r.id, r.status]).sort()).toEqual([[first, 'dismissed'], [second, 'queued']].sort());
      await mergeContacts(admin, keep.contact, third.contact);
      expect((await rows(keep)).filter((r) => ['waiting', 'queued'].includes(r.status)).map((r) => r.id)).toEqual([second]);
    });
    it('expires after 14 days and is deleted after 90, but not while its answer is unclear', async () => {
      const chat = await open(); const id = await waiting(chat);
      await q("UPDATE ai_crm_proposals SET created_at=now() - interval '15 days' WHERE id=$1", [id]);
      await q("DELETE FROM jobs WHERE type='ai.retention_sweep' AND tenant_id=$1", [pair.a.accountId]);
      await scheduleAiRetention(Date.now(), true);
      expect(await q("SELECT 1 FROM jobs WHERE type='ai.retention_sweep' AND tenant_id=$1", [pair.a.accountId])).toHaveLength(1);
      expect(await runAiRetentionSweep(pair.a.accountId)).toMatchObject({ crmProposalsExpired: 1, crmProposalsDeleted: 0 });
      expect(await rows(chat)).toMatchObject([{ status: 'expired', new_value: null, reason: null }]);
      // Its job was lost and nobody accepted it again: it ends too. One queued today stays.
      await q("UPDATE ai_crm_proposals SET status='queued', new_value='40', updated_at=now() WHERE id=$1", [id]);
      expect(await runAiRetentionSweep(pair.a.accountId)).toMatchObject({ crmProposalsExpired: 0 });
      await q("UPDATE ai_crm_proposals SET updated_at=now() - interval '15 days' WHERE id=$1", [id]);
      await q("DELETE FROM jobs WHERE type='ai.retention_sweep' AND tenant_id=$1", [pair.a.accountId]);
      await scheduleAiRetention(Date.now(), true);
      expect(await q("SELECT 1 FROM jobs WHERE type='ai.retention_sweep' AND tenant_id=$1", [pair.a.accountId])).toHaveLength(1);
      expect(await runAiRetentionSweep(pair.a.accountId)).toMatchObject({ crmProposalsExpired: 1 });
      expect(await rows(chat)).toMatchObject([{ status: 'expired', new_value: null }]);
      await q("UPDATE ai_crm_proposals SET created_at=now() - interval '91 days', status='unknown', new_value='40' WHERE id=$1", [id]);
      expect(await runAiRetentionSweep(pair.a.accountId)).toMatchObject({ crmProposalsDeleted: 0 });
      await q("UPDATE ai_crm_proposals SET status='failed' WHERE id=$1", [id]);
      expect(await runAiRetentionSweep(pair.a.accountId)).toMatchObject({ crmProposalsDeleted: 1 });
    });
  });
});
