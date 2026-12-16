/// <reference types="vite/client" />
// Phase 15 (design 1.2.4): the public v1 API against the real database. Tenant A's API key with
// tenant B's ids is a 404 everywhere, list routes never return B rows, a revoked key is a 401,
// scopes are enforced, and v1/messages cannot send from B's number. No provider call can escape:
// fetch is stubbed and must never be reached.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { disconnectDatabases } from '@/lib/db/prisma';
import { generateApiKey } from '@/lib/api-keys/keys';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool,
  type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';

const routes = import.meta.glob('/src/app/api/v1/**/route.ts');
const databases = fixtureDatabaseUrls();
type Handler = (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(route: string, method: string, key: string, params: Record<string, string> = {}, body?: unknown,
  query = ''): Promise<Response> {
  const mod = (await routes[`/src/app/api/v1/${route}/route.ts`]()) as Record<string, Handler>;
  const path = `/api/v1/${route.replace(/\[([^\]]+)\]/g, (_m, k: string) => params[k])}${query}`;
  return mod[method](apiKeyRequest(key, method, path, body), { params: Promise.resolve(params) });
}

async function rows(accountId: string): Promise<Record<string, number>> {
  const pool = fixtureOwnerPool();
  const out: Record<string, number> = {};
  for (const table of ['contacts', 'conversations', 'messages', 'broadcasts', 'broadcast_recipients', 'webhook_endpoints', 'outbound_intents', 'jobs']) {
    const column = table === 'jobs' ? 'tenant_id' : 'account_id';
    out[table] = (await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE ${column}=$1::uuid`, [accountId])).rows[0].n;
  }
  out.contact_hash = (await pool.query("SELECT md5(coalesce(string_agg(to_jsonb(c)::text, ',' ORDER BY id), '')) AS h FROM contacts c WHERE account_id=$1::uuid", [accountId])).rows[0].h;
  out.webhook_hash = (await pool.query("SELECT md5(coalesce(string_agg(to_jsonb(w)::text, ',' ORDER BY id), '')) AS h FROM webhook_endpoints w WHERE account_id=$1::uuid", [accountId])).rows[0].h;
  return out;
}

async function extraKey(t: TenantFixture, scopes: string[], revoked = false): Promise<string> {
  const key = generateApiKey();
  await fixtureOwnerPool().query(
    `INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes,revoked_at) VALUES($1,$2,'p15 extra',$3,$4,$5,${revoked ? 'NOW()' : 'NULL'})`,
    [t.accountId, t.users.owner.userId, key.prefix, key.hash, scopes]);
  return key.plaintext;
}

describe.skipIf(!databases)('[TEN-01][SEC-02] public v1 API tenancy', () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;
  let bPhoneNumberId: string;
  const fetchSpy = vi.fn(async () => { throw new Error('network disabled in tenancy tests'); });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v1' });
    ({ a, b } = pair);
    bPhoneNumberId = (await fixtureOwnerPool().query('SELECT phone_number_id FROM whatsapp_config WHERE id=$1', [b.whatsappConfigId])).rows[0].phone_number_id;
    vi.stubGlobal('fetch', fetchSpy);
  }, 60000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('covers all 17 v1 route files', () => {
    // Stage 5 (5G) added contacts/[id]/flows; v2.0-g the four calls routes (their own test below).
    expect(Object.keys(routes)).toHaveLength(17);
  });

  it("tenant A's key gets 404 for every tenant B id and B is unchanged", async () => {
    const before = await rows(b.accountId);
    const cases: [string, string, Record<string, string>, unknown?][] = [
      ['contacts/[id]', 'GET', { id: b.contactId }],
      ['contacts/[id]', 'PATCH', { id: b.contactId }, { name: 'p15 tamper' }],
      ['conversations/[id]', 'GET', { id: b.conversationId }],
      ['conversations/[id]/messages', 'GET', { id: b.conversationId }],
      // Stage 5 (5G): sending into, and starting a flow for, another workspace's ids.
      ['conversations/[id]/messages', 'POST', { id: b.conversationId }, { text: 'p15 foreign send' }],
      ['contacts/[id]/flows', 'POST', { id: b.contactId }, { flow_id: b.ids.flows }],
      ['broadcasts/[id]', 'GET', { id: b.broadcastId }],
      ['broadcasts/[id]/recipients', 'POST', { id: b.broadcastId }, { recipients: [{ phone: '910000000002' }] }],
      ['webhooks/[id]', 'GET', { id: b.webhookEndpointId }],
      ['webhooks/[id]', 'PATCH', { id: b.webhookEndpointId }, { is_active: false }],
      ['webhooks/[id]', 'DELETE', { id: b.webhookEndpointId }],
    ];
    const wrong: string[] = [];
    for (const [route, method, params, body] of cases) {
      const response = await call(route, method, a.apiKey, params, body);
      const text = await response.text();
      if (response.status !== 404) wrong.push(`${method} ${route} -> ${response.status}`);
      if (Object.values(b.ids).some((value) => text.includes(value))) wrong.push(`${method} ${route} leaked a B id`);
    }
    expect(wrong).toEqual([]);
    expect(await rows(b.accountId)).toEqual(before);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 120000);

  it("tenant A's key cannot start tenant B's flow for its own contact (404, nothing queued)", async () => {
    const beforeA = await rows(a.accountId), beforeB = await rows(b.accountId);
    const response = await call('contacts/[id]/flows', 'POST', a.apiKey, { id: a.contactId }, { flow_id: b.ids.flows });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(b.ids.flows);
    expect(await rows(a.accountId)).toEqual(beforeA);
    expect(await rows(b.accountId)).toEqual(beforeB);
  }, 60000);

  it("custom fields by key never resolve another workspace's field", async () => {
    const bField = (await fixtureOwnerPool().query('SELECT field_name FROM custom_fields WHERE id=$1', [b.ids.custom_fields])).rows[0].field_name;
    const before = await rows(b.accountId);
    const byName = await call('contacts/[id]', 'PATCH', a.apiKey, { id: a.contactId }, { custom_fields: { [bField]: 'p15 tamper' } });
    const byId = await call('contacts/[id]', 'PATCH', a.apiKey, { id: a.contactId }, { custom_fields: { [b.ids.custom_fields]: 'p15 tamper' } });
    expect([byName.status, byId.status]).toEqual([400, 400]);
    expect(await rows(b.accountId)).toEqual(before);
    const values = await fixtureOwnerPool().query('SELECT count(*)::int AS n FROM contact_custom_values WHERE value=$1', ['p15 tamper']);
    expect(values.rows[0].n).toBe(0);
  }, 60000);

  it('positive control: the same id routes answer 200 for tenant A ids', async () => {
    for (const [route, id] of [['contacts/[id]', a.contactId], ['conversations/[id]', a.conversationId], ['broadcasts/[id]', a.broadcastId],
      ['webhooks/[id]', a.webhookEndpointId]] as const)
      expect((await call(route, 'GET', a.apiKey, { id })).status, route).toBe(200);
  }, 60000);

  it('list routes and /me return only tenant A', async () => {
    const bIds = [...Object.values(b.ids), b.accountId];
    for (const route of ['contacts', 'conversations', 'webhooks', 'me']) {
      const response = await call(route, 'GET', a.apiKey);
      expect(response.status, route).toBe(200);
      const text = await response.text();
      expect(bIds.filter((value) => text.includes(value)), route).toEqual([]);
    }
    const me = await (await call('me', 'GET', a.apiKey)).json();
    expect(JSON.stringify(me)).toContain(a.accountId);
  }, 60000);

  it('a revoked key is 401 and an unknown key is 401', async () => {
    const revoked = await extraKey(a, ['contacts:read'], true);
    expect((await call('contacts', 'GET', revoked)).status).toBe(401);
    expect((await call('contacts', 'GET', generateApiKey().plaintext)).status).toBe(401);
  }, 30000);

  it('scopes are enforced: a read-only key cannot write, send or manage webhooks', async () => {
    const readOnly = await extraKey(a, ['contacts:read']);
    const before = await rows(a.accountId);
    expect((await call('contacts', 'GET', readOnly)).status).toBe(200);
    expect((await call('contacts', 'POST', readOnly, {}, { phone: '+910000000003', name: 'p15 scope' })).status).toBe(403);
    expect((await call('contacts/[id]', 'PATCH', readOnly, { id: a.contactId }, { name: 'p15 scope' })).status).toBe(403);
    expect((await call('messages', 'POST', readOnly, {}, { to: '+910000000003', text: 'hi' })).status).toBe(403);
    expect((await call('conversations/[id]/messages', 'POST', readOnly, { id: a.conversationId }, { text: 'hi' })).status).toBe(403);
    expect((await call('contacts/[id]/flows', 'POST', readOnly, { id: a.contactId }, { flow_id: a.ids.flows })).status).toBe(403);
    expect((await call('webhooks', 'GET', readOnly)).status).toBe(403);
    expect((await call('conversations', 'GET', readOnly)).status).toBe(403);
    expect((await call('broadcasts', 'POST', readOnly, {}, { template_name: 'x', recipients: [] })).status).toBe(403);
    expect(await rows(a.accountId)).toEqual(before);
  }, 60000);

  it("calls and call permissions: only the key's own workspace, each once across pages (v2.0-g)", async () => {
    const pool = fixtureOwnerPool();
    // Microseconds apart, and two at the same instant: a cursor cut to milliseconds would skip or repeat some.
    const addCall = async (t: TenantFixture, micros: number, status = 'missed') => (await pool.query(
      `INSERT INTO whatsapp_calls(account_id,whatsapp_config_id,meta_call_id,direction,status,contact_id,conversation_id,started_at,last_event_at)
       VALUES($1,$2,$3,'inbound',$4,$5,$6,'2026-12-16T10:00:00Z'::timestamptz + $7 * interval '1 microsecond',now()) RETURNING id::text AS id`,
      [t.accountId, t.whatsappConfigId, `wacid.${randomUUID()}`, status, t.contactId, t.conversationId, micros])).rows[0].id as string;
    const mine: string[] = [];
    for (const micros of [1, 2, 2, 3, 900]) mine.push(await addCall(a, micros));
    const done = await addCall(a, 5_000_000, 'completed');
    const foreign = await addCall(b, 4);
    await pool.query("INSERT INTO whatsapp_call_recordings(account_id,call_id,recorded_by,status,mime_type) VALUES($1,$2,$3,'ready','audio/webm')",
      [a.accountId, done, a.users.owner.userId]);
    const permit = async (t: TenantFixture) => (await pool.query(
      `INSERT INTO whatsapp_call_permissions(account_id,whatsapp_config_id,contact_id,status,expires_at) VALUES($1,$2,$3,'granted',now() - interval '1 hour') RETURNING id::text AS id`,
      [t.accountId, t.whatsappConfigId, t.contactId])).rows[0].id as string;
    const lapsed = await permit(a), foreignPermission = await permit(b);
    try {
      for (const name of ['WHATSAPP_CALLING_ENABLED', 'WHATSAPP_CALLING_OUTBOUND_ENABLED']) vi.stubEnv(name, 'true');
      const seen: string[] = [];
      let cursor = '';
      do {
        const body = await (await call('calls', 'GET', a.apiKey, {}, undefined, `?status=missed&limit=1${cursor && `&cursor=${cursor}`}`)).json();
        seen.push(...body.data.map((item: { id: string }) => item.id));
        cursor = body.meta.next_cursor ?? '';
      } while (cursor && seen.length < 20);
      expect(seen).toHaveLength(mine.length);
      expect([...seen].sort()).toEqual([...mine].sort());
      const ids = async (query: string) => (await (await call('calls', 'GET', a.apiKey, {}, undefined, query)).json()).data.map((item: { id: string }) => item.id);
      expect(await ids('?from=2026-12-16T10:00:05Z')).toEqual([done]);
      expect(await ids(`?contact_id=${a.contactId}&status=completed`)).toEqual([done]);
      expect(await ids(`?contact_id=${b.contactId}`)).toEqual([]);
      expect(await ids('')).not.toContain(foreign);
      expect((await call('calls/[id]', 'GET', a.apiKey, { id: foreign })).status).toBe(404);
      // A recording is told of only while recording is on.
      const one = async () => (await (await call('calls/[id]', 'GET', a.apiKey, { id: done })).json()).data;
      expect(await one()).toMatchObject({ id: done, contact_id: a.contactId, has_recording: false });
      vi.stubEnv('WHATSAPP_CALL_RECORDING_ENABLED', 'true');
      expect((await one()).has_recording).toBe(true);

      const permissions = async (query = '') => (await (await call('calls/permissions', 'GET', a.apiKey, {}, undefined, query)).json()).data;
      expect(await permissions()).toMatchObject([{ id: lapsed, contact_id: a.contactId, status: 'expired' }]);
      expect(JSON.stringify(await permissions())).not.toContain(foreignPermission);
      expect(await permissions('?status=granted')).toEqual([]);
      expect(await permissions('?status=expired')).toHaveLength(1);

      // A key whose creator is limited to some numbers is refused, as everywhere.
      await pool.query('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [a.accountId, a.users.agent.userId]);
      const limited = await extraKey(a, ['calls:read']);
      await pool.query('UPDATE api_keys SET created_by=$2 WHERE account_id=$1 AND scopes=$3', [a.accountId, a.users.agent.userId, ['calls:read']]);
      expect((await call('calls', 'GET', limited)).status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60000);

  it("v1/messages and v1/broadcasts cannot send from tenant B's number", async () => {
    const beforeA = await rows(a.accountId), beforeB = await rows(b.accountId);
    const message = await call('messages', 'POST', a.apiKey, {}, { to: '+910000000004', text: 'p15', phone_number_id: bPhoneNumberId });
    expect(message.status).toBeGreaterThanOrEqual(400);
    expect(message.status).toBeLessThan(500);
    const broadcast = await call('broadcasts', 'POST', a.apiKey, {}, {
      name: 'p15 foreign number', template_name: 'p15_tpl_a', template_language: 'en_US', phone_number_id: bPhoneNumberId,
      recipients: [{ phone: '+910000000005' }], client_request_id: randomUUID(),
    });
    expect(broadcast.status).toBeGreaterThanOrEqual(400);
    expect(broadcast.status).toBeLessThan(500);
    expect(await rows(b.accountId)).toEqual(beforeB);
    // Refused before any contact, conversation, intent or job is created for A either.
    expect(await rows(a.accountId)).toEqual(beforeA);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 60000);
});
