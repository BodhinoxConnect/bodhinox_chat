/// <reference types="vite/client" />
// v1.2-f: the calls the Zapier, Make and n8n packages (integrations/) make, in their order, through the real route
// handlers and a real key with only the recommended scopes; and the same calls from another workspace. No provider
// call can escape: fetch is stubbed and must never be reached.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { GET as automationTools } from '@/app/api/account/automation-tools/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases } from '@/lib/db/prisma';
import { RECOMMENDED_SCOPES } from '@/lib/integrations/automation-tools/config';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

const routes = import.meta.glob('/src/app/api/v1/**/route.ts');
const HOOK = 'https://hooks.example.com/hooks/standard/1/abc/';
type Handler = (r: Request, c: { params: Promise<Record<string, string>> }) => Promise<Response>;

async function call(route: string, method: string, key: string, params: Record<string, string> = {}, body?: unknown, query = '') {
  const mod = (await routes[`/src/app/api/v1/${route}/route.ts`]()) as Record<string, Handler>;
  const path = `/api/v1/${route.replace(/\[([^\]]+)\]/g, (_m, k: string) => params[k])}${query}`;
  const response = await mod[method](apiKeyRequest(key, method, path, body), { params: Promise.resolve(params) });
  return { status: response.status, json: await response.json() };
}

async function keyWith(t: TenantFixture, scopes: readonly string[]): Promise<string> {
  const key = generateApiKey();
  await fixtureOwnerPool().query("INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'automation tool',$3,$4,$5)",
    [t.accountId, t.users.owner.userId, key.prefix, key.hash, scopes]);
  return key.plaintext;
}

const names = (list: { json: { data: { name: string }[] } }) => list.json.data.map((row) => row.name);

describe.skipIf(!fixtureDatabaseUrls())('the calls automation tools make (v1.2-f)', () => {
  let a: TenantFixture, b: TenantFixture, keyA: string, keyB: string;
  const fetchSpy = vi.fn(async () => { throw new Error('network disabled in this test'); });
  const hash = async (table: string, accountId: string) => (await fixtureOwnerPool().query(
    `SELECT count(*)::int AS n, md5(coalesce(string_agg(to_jsonb(t)::text, ',' ORDER BY to_jsonb(t)::text), '')) AS h FROM ${table} t WHERE account_id=$1`, [accountId])).rows[0];

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'tools' }));
    [keyA, keyB] = await Promise.all([keyWith(a, RECOMMENDED_SCOPES), keyWith(b, RECOMMENDED_SCOPES)]);
    const pool = fixtureOwnerPool();
    for (const [t, name] of [[a, 'tools-a'], [b, 'tools-b']] as const) {
      const ids = [t.accountId, t.users.owner.userId, name];
      await pool.query('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3)', ids);
      await pool.query("INSERT INTO flows(account_id,user_id,name,trigger_type,status) VALUES($1,$2,$3,'keyword','active')", ids);
      await pool.query("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,$3,'en_US','PRIVATE BODY','APPROVED')", ids);
    }
    vi.stubGlobal('fetch', fetchSpy);
  }, 60000);
  afterEach(() => {
    vi.unstubAllEnvs();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  // The switch hides the settings page only, so every package call works the same either way.
  it.each(['', 'true'])('connect, subscribe, sample, unsubscribe, dropdowns, contact and tags (AUTOMATION_TOOLS_ENABLED=%j)', async (flag) => {
    vi.stubEnv('AUTOMATION_TOOLS_ENABLED', flag);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', '');
    const name = (await fixtureOwnerPool().query('SELECT name FROM accounts WHERE id=$1', [a.accountId])).rows[0].name;
    expect((await call('me', 'GET', keyA)).json.data.account.name).toBe(name);

    const made = await call('webhooks', 'POST', keyA, {}, { url: HOOK, events: ['message.received'], channels: ['instagram'] });
    expect(made.status).toBe(201);
    expect(made.json.data).toMatchObject({ id: expect.any(String), secret: expect.any(String), channels: ['instagram'] });
    const id = made.json.data.id as string;
    const read = await call('webhooks/[id]', 'GET', keyA, { id });
    expect(read.json.data).toMatchObject({ url: HOOK, events: ['message.received'], is_active: true });
    expect(read.json.data).not.toHaveProperty('secret');
    expect((await call('webhooks', 'POST', keyA, {}, { url: HOOK, events: ['contact.created'] })).status).toBe(400);
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    const crm = await call('webhooks', 'POST', keyA, {}, { url: HOOK, events: ['contact.created'] });
    expect(crm.status).toBe(201);
    const sample = await call('webhooks/samples/[event]', 'GET', keyA, { event: 'order.paid' });
    expect(Object.keys(sample.json.data).sort()).toEqual(['account_id', 'data', 'event', 'id', 'occurred_at']);
    for (const hook of [id, crm.json.data.id]) {
      expect((await call('webhooks/[id]', 'DELETE', keyA, { id: hook })).status).toBe(200);
      expect((await call('webhooks/[id]', 'DELETE', keyA, { id: hook })).status).toBe(404);
    }

    const templates = await call('templates', 'GET', keyA, {}, undefined, '?status=APPROVED&limit=100');
    expect(names(templates)).toEqual(['tools-a']);
    expect(Object.keys(templates.json.data[0]).sort()).toEqual(['category', 'created_at', 'id', 'language', 'name', 'status']);
    expect(templates.json.meta).toEqual({ next_cursor: null });
    expect(names(await call('flows', 'GET', keyA, {}, undefined, '?status=active&limit=100'))).toEqual(['tools-a']);
    expect(names(await call('tags', 'GET', keyA, {}, undefined, '?limit=100'))).toContain('tools-a');

    const phone = `+9197${flag ? 1 : 2}${String(Date.now()).slice(-7)}`;
    const contact = await call('contacts', 'POST', keyA, {}, { phone, name: 'First' });
    expect([contact.status, contact.json.data.name]).toEqual([201, 'First']);
    const contactId = contact.json.data.id as string;
    // "Create or update" relies on both: 200 for a number that is there, and that answer still holding the old name.
    const again = await call('contacts', 'POST', keyA, {}, { phone, name: 'Second' });
    expect([again.status, again.json.data.id, again.json.data.name]).toEqual([200, contactId, 'First']);
    expect((await call('contacts/[id]', 'PATCH', keyA, { id: contactId }, { name: 'Second' })).json.data.name).toBe('Second');
    expect((await call('contacts/lookup', 'POST', keyA, {}, { phone })).json.data).toMatchObject({ id: contactId, name: 'Second' });

    const other = await fixtureOwnerPool().query('SELECT tag_id FROM contact_tags WHERE contact_id=$1 ORDER BY 1', [a.contactId]);
    const tagsOf = (r: { json: { data: { tags: { name: string }[] } } }) => r.json.data.tags.map((tag) => tag.name).sort();
    expect(tagsOf(await call('contacts/[id]/tags', 'POST', keyA, { id: contactId }, { tags: ['tools-a', 'tools-new'] }))).toEqual(['tools-a', 'tools-new']);
    expect(tagsOf(await call('contacts/[id]/tags', 'DELETE', keyA, { id: contactId }, { tags: ['tools-new'] }))).toEqual(['tools-a']);
    expect((await fixtureOwnerPool().query('SELECT tag_id FROM contact_tags WHERE contact_id=$1 ORDER BY 1', [a.contactId])).rows).toEqual(other.rows);
  }, 60000);

  it("another workspace's key reaches none of it", async () => {
    const hook = (await call('webhooks', 'POST', keyA, {}, { url: HOOK, events: ['order.paid'] })).json.data.id as string;
    const phone = `+9198${String(Date.now()).slice(-8)}`;
    const contactId = (await call('contacts', 'POST', keyA, {}, { phone, name: 'Only A' })).json.data.id as string;
    const tables = ['webhook_endpoints', 'contacts', 'contact_tags', 'tags'];
    const state = () => Promise.all([a, b].flatMap((t) => tables.map((table) => hash(table, t.accountId))));
    const before = await state();
    expect((await call('webhooks/[id]', 'GET', keyB, { id: hook })).status).toBe(404);
    expect((await call('webhooks/[id]', 'DELETE', keyB, { id: hook })).status).toBe(404);
    expect((await call('contacts/lookup', 'POST', keyB, {}, { phone })).status).toBe(404);
    for (const method of ['POST', 'DELETE'])
      expect((await call('contacts/[id]/tags', method, keyB, { id: contactId }, { tags: ['tools-a'] })).status).toBe(404);
    const flow = (await call('flows', 'GET', keyA, {}, undefined, '?status=active')).json.data[0].id;
    expect((await call('contacts/[id]/flows', 'POST', keyB, { id: contactId }, { flow_id: flow })).status).toBe(404);
    for (const list of ['tags', 'flows', 'templates', 'webhooks']) {
      const text = JSON.stringify((await call(list, 'GET', keyB)).json);
      expect(text, list).not.toContain('tools-a');
      expect(text, list).not.toContain(hook);
    }
    expect(await state()).toEqual(before);
  }, 60000);

  it('a key without the scope is refused', async () => {
    const without = (scope: string) => keyWith(a, RECOMMENDED_SCOPES.filter((s) => s !== scope));
    expect((await call('webhooks', 'POST', await without('webhooks:manage'), {}, { url: HOOK, events: ['order.paid'] })).status).toBe(403);
    const noSend = await without('messages:send');
    expect((await call('contacts/[id]/flows', 'POST', noSend, { id: a.contactId }, { flow_id: a.ids.flows })).status).toBe(403);
    expect((await call('messages', 'POST', noSend, {}, { to: '+15550100000', text: 'Hi' })).status).toBe(403);
  }, 60000);

  it('the settings page is there for a member only while the switch is on', async () => {
    const open = async () => callRoute(automationTools, await signedRequest(a.users.viewer, 'GET', '/api/account/automation-tools'));
    vi.stubEnv('AUTOMATION_TOOLS_ENABLED', '');
    expect((await open()).status).toBe(404);
    vi.stubEnv('AUTOMATION_TOOLS_ENABLED', 'true');
    const response = await open();
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(a.accountId);
    expect((await callRoute(automationTools, new Request('https://crm.tenancy.test/api/account/automation-tools'))).status).toBe(401);
  }, 60000);
});
