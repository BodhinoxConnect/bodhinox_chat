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
/** v1.2-e: the lists automation tools fill their dropdowns from. */
const LISTS = ['tags', 'custom-fields', 'flows', 'templates', 'numbers'];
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
  for (const table of ['tags', 'contact_tags', 'contacts', 'conversations', 'messages', 'broadcasts', 'broadcast_recipients', 'webhook_endpoints', 'outbound_intents', 'jobs']) {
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

  it('covers all 44 v1 route files', () => {
    // Stage 5 (5G) added contacts/[id]/flows; v2.0-g the four calls routes (their own test below); v1.2-e five lists,
    // contacts/[id]/tags, contacts/lookup and webhooks/samples/[event]. v3.2-c: token (api-key-expiry.integration.test.ts).
    // v3.2-e: contacts/bulk and contacts/bulk/[id] (v1-bulk.integration.test.ts); media, media/[id] and messages/[id]/media (v1-media.integration.test.ts);
    // lists, lists/[id]/contacts, segments, segments/[id] and segments/[id]/contacts (v1-lists.integration.test.ts).
    // Backlog 280: numbers/health, charges, usage, pipelines and pipelines/[id] (account-reports.integration.test.ts).
    // Backlog 290: the three prepare routes (key-access-levels.integration.test.ts).
    expect(Object.keys(routes)).toHaveLength(44);
  });

  it("tenant A's key gets 404 for every tenant B id and B is unchanged", async () => {
    const bTag = (await fixtureOwnerPool().query('SELECT name FROM tags WHERE id=$1', [b.ids.tags])).rows[0].name as string;
    // A number only B has, in the form the lookup takes.
    const bPhone = `+9198${String(Date.now()).slice(-8)}`;
    await fixtureOwnerPool().query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'p15 lookup')", [b.accountId, b.users.owner.userId, bPhone]);
    expect((await call('contacts/lookup', 'POST', b.apiKey, {}, { phone: bPhone })).status).toBe(200);
    const beforeA = await rows(a.accountId);
    const before = await rows(b.accountId);
    const cases: [string, string, Record<string, string>, unknown?][] = [
      ['contacts/[id]', 'GET', { id: b.contactId }],
      ['contacts/[id]', 'PATCH', { id: b.contactId }, { name: 'p15 tamper' }],
      ['conversations/[id]', 'GET', { id: b.conversationId }],
      ['conversations/[id]/messages', 'GET', { id: b.conversationId }],
      // Stage 5 (5G): sending into, and starting a flow for, another workspace's ids.
      ['conversations/[id]/messages', 'POST', { id: b.conversationId }, { text: 'p15 foreign send' }],
      ['contacts/[id]/flows', 'POST', { id: b.contactId }, { flow_id: b.ids.flows }],
      ['contacts/[id]/tags', 'POST', { id: b.contactId }, { tags: ['p15 foreign tag'] }],
      ['contacts/[id]/tags', 'DELETE', { id: b.contactId }, { tags: [bTag] }],
      ['contacts/lookup', 'POST', {}, { phone: bPhone }],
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
    // The lookup created nothing in A either.
    expect(await rows(a.accountId)).toEqual(beforeA);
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
    expect(await (await call('broadcasts/[id]', 'GET', a.apiKey, { id: a.broadcastId })).json()).toMatchObject({ data: { channel: 'whatsapp' } });
  }, 60000);

  it('list routes and /me return only tenant A', async () => {
    const bIds = [...Object.values(b.ids), b.accountId];
    for (const route of ['contacts', 'conversations', 'webhooks', 'me', ...LISTS]) {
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
    for (const route of LISTS) expect((await call(route, 'GET', revoked)).status, route).toBe(401);
    for (const method of ['POST', 'DELETE'])
      expect((await call('contacts/[id]/tags', method, revoked, { id: a.contactId }, { tags: ['x'] })).status).toBe(401);
    expect((await call('contacts/lookup', 'POST', revoked, {}, { phone: '+919800000009' })).status).toBe(401);
    expect((await call('webhooks/samples/[event]', 'GET', revoked, { event: 'message.received' })).status).toBe(401);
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

  it('the automation tool routes ask for their own scope, and for a plan with API access (v1.2-e)', async () => {
    const before = await rows(a.accountId);
    const statuses = async (key: string) => ({
      ...Object.fromEntries(await Promise.all(LISTS.map(async (route) => [route, (await call(route, 'GET', key)).status]))),
      add: (await call('contacts/[id]/tags', 'POST', key, { id: a.contactId }, { tags: ['p15 scope'] })).status,
      remove: (await call('contacts/[id]/tags', 'DELETE', key, { id: a.contactId }, { tags: ['p15 scope'] })).status,
      lookup: (await call('contacts/lookup', 'POST', key, {}, { phone: '+919800000009' })).status,
      sample: (await call('webhooks/samples/[event]', 'GET', key, { event: 'message.received' })).status,
    });
    const none = { tags: 403, 'custom-fields': 403, flows: 403, templates: 403, numbers: 403, add: 403, remove: 403, lookup: 403, sample: 403 };
    expect(await statuses(await extraKey(a, []))).toEqual(none);
    // 404: allowed, and nobody has that number.
    expect(await statuses(await extraKey(a, ['contacts:read']))).toEqual({ ...none, tags: 200, 'custom-fields': 200, lookup: 404 });
    expect(await statuses(await extraKey(a, ['messages:read']))).toEqual({ ...none, numbers: 200 });
    expect(await statuses(await extraKey(a, ['messages:send']))).toEqual({ ...none, numbers: 200 });
    expect(await statuses(await extraKey(a, ['flows:read', 'templates:read']))).toEqual({ ...none, flows: 200, templates: 200 });
    expect(await statuses(await extraKey(a, ['webhooks:manage']))).toEqual({ ...none, sample: 200 });
    await fixtureOwnerPool().query(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email)
      VALUES($1,'{"api_access":false}','{}','test','t@example.invalid')`, [a.accountId]);
    try {
      expect(new Set(Object.values(await statuses(a.apiKey)))).toEqual(new Set([402]));
    } finally {
      await fixtureOwnerPool().query('DELETE FROM account_entitlement_overrides WHERE account_id=$1', [a.accountId]);
    }
    expect(await rows(a.accountId)).toEqual(before);
  }, 60000);

  it('lists leave out what is archived, filter by status, page without loss and carry no secret or template text (v1.2-e)', async () => {
    const pool = fixtureOwnerPool(), u = a.users.owner.userId;
    const list = async (route: string, query = '') => (await (await call(route, 'GET', a.apiKey, {}, undefined, query)).json());
    const names = async (route: string, query = '') => (await list(route, query)).data.map((row: { name: string }) => row.name);
    await pool.query("INSERT INTO tags(account_id,user_id,name,archived_at) VALUES($1,$2,'e-archived',now())", [a.accountId, u]);
    // One statement: the same instant to the microsecond, as tags made together are.
    await pool.query("INSERT INTO tags(account_id,user_id,name) SELECT $1,$2,'e-tag-'||g FROM generate_series(1,5) g", [a.accountId, u]);
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = await list('tags', `?limit=2${cursor && `&cursor=${cursor}`}`);
      seen.push(...page.data.map((row: { name: string }) => row.name));
      cursor = page.meta.next_cursor ?? '';
    } while (cursor && seen.length < 50);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining([1, 2, 3, 4, 5].map((n) => `e-tag-${n}`)));
    expect(seen).not.toContain('e-archived');
    // A cursor nobody was given, with a time PostgreSQL refuses, starts from the top instead of failing.
    const firstPage = (await list('tags', '?limit=2')).data;
    for (const time of ['2020', '2026-13-45T00:00:00Z', '0000-01-01T00:00:00Z'])
      expect((await list('tags', `?limit=2&cursor=${Buffer.from(`${time}|${randomUUID()}`).toString('base64url')}`)).data, time).toEqual(firstPage);

    await pool.query(`INSERT INTO flows(account_id,user_id,name,trigger_type,status,archived_at) VALUES($1,$2,'e-live','keyword','active',NULL),
      ($1,$2,'e-paused','keyword','paused',NULL),($1,$2,'e-filed','keyword','archived',NULL),($1,$2,'e-plan','keyword','active',now())`, [a.accountId, u]);
    const flows = await names('flows');
    expect(flows).toEqual(expect.arrayContaining(['e-live', 'e-paused']));
    expect(flows).not.toContain('e-filed');
    expect(flows).not.toContain('e-plan');
    expect(await names('flows', '?status=active')).toEqual(['e-live']);
    expect((await call('flows', 'GET', a.apiKey, {}, undefined, '?status=archived')).status).toBe(400);

    await pool.query("INSERT INTO message_templates(account_id,user_id,name,language,body_text,status) VALUES($1,$2,'e_ok','en_US','SECRET BODY','APPROVED')", [a.accountId, u]);
    expect(await names('templates', '?status=approved')).toEqual(['e_ok']);
    expect(JSON.stringify(await list('templates'))).not.toMatch(/SECRET BODY|body_text/);
    expect((await call('templates', 'GET', a.apiKey, {}, undefined, '?status=a%20b')).status).toBe(400);
    const numbers = await list('numbers');
    expect(numbers.data).toMatchObject([{ id: a.whatsappConfigId }]);
    expect(JSON.stringify(numbers)).not.toMatch(/token|phone_number_id|waba/);
  }, 60000);

  it('adds and removes named tags, queues what the dashboard queues, and finds a contact by phone (v1.2-e)', async () => {
    const pool = fixtureOwnerPool(), u = a.users.owner.userId;
    vi.stubEnv('WEBHOOK_CRM_EVENTS_ENABLED', 'true');
    try {
      const phone = `+9197${String(Date.now()).slice(-8)}`;
      const id = (await pool.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'e-tags') RETURNING id::text AS id", [a.accountId, u, phone])).rows[0].id as string;
      const tag = async (name: string) => (await pool.query('INSERT INTO tags(account_id,user_id,name) VALUES($1,$2,$3) RETURNING id::text AS id', [a.accountId, u, name])).rows[0].id as string;
      const old = await tag('e-old');
      await tag('e-Known');
      await pool.query('INSERT INTO contact_tags(account_id,contact_id,tag_id) VALUES($1,$2,$3)', [a.accountId, id, old]);
      await pool.query("INSERT INTO webhook_endpoints(account_id,created_by,url,secret,events) VALUES($1,$2,'https://hooks.example.com/e','x',ARRAY['contact.tag_added','contact.tag_removed'])", [a.accountId, u]);
      const tagRows = async () => (await pool.query('SELECT count(*)::int AS n FROM tags WHERE account_id=$1', [a.accountId])).rows[0].n as number;
      const events = async () => (await pool.query(
        "SELECT payload->>'event' AS event FROM jobs WHERE tenant_id=$1 AND type='webhooks.record_event' AND payload->>'contactId'=$2 ORDER BY 1", [a.accountId, id])).rows.map((r) => r.event);
      const change = async (method: string, tags: unknown) => {
        const response = await call('contacts/[id]/tags', method, a.apiKey, { id }, { tags });
        return { status: response.status, tags: ((await response.json()).data?.tags ?? []).map((t: { name: string }) => t.name).sort() };
      };
      const before = await tagRows();
      const added = { status: 200, tags: ['e-Known', 'e-New', 'e-old'].sort() };
      expect(await change('POST', ['e-KNOWN', 'e-New'])).toEqual(added);
      expect(await tagRows()).toBe(before + 1);
      expect(await events()).toEqual(['contact.tag_added', 'contact.tag_added']);
      expect(await change('POST', ['e-known', 'e-new'])).toEqual(added);
      expect(await events()).toHaveLength(2);
      expect((await change('POST', [])).status).toBe(400);
      // An archived tag and a live one with the same name: the live one, which the tag list shows, is added.
      const twin = (await pool.query("INSERT INTO contacts(account_id,user_id,phone,name) VALUES($1,$2,$3,'e-twin') RETURNING id::text AS id", [a.accountId, u, `+9196${String(Date.now()).slice(-8)}`])).rows[0].id as string;
      await pool.query('UPDATE tags SET archived_at=now() WHERE id=$1', [await tag('e-Twin')]);
      const live = await tag('e-twin');
      expect((await call('contacts/[id]/tags', 'POST', a.apiKey, { id: twin }, { tags: ['E-TWIN'] })).status).toBe(200);
      expect((await pool.query('SELECT tag_id::text AS id FROM contact_tags WHERE contact_id=$1', [twin])).rows).toEqual([{ id: live }]);
      expect((await change('DELETE', ['ok', 5])).status).toBe(400);

      expect(await change('DELETE', ['E-NEW', 'e-nobody'])).toEqual({ status: 200, tags: ['e-Known', 'e-old'].sort() });
      expect(await tagRows()).toBe(before + 3);
      expect(await events()).toEqual(['contact.tag_added', 'contact.tag_added', 'contact.tag_removed']);

      const found = await call('contacts/lookup', 'POST', a.apiKey, {}, { phone });
      expect(found.status).toBe(200);
      const { data } = await found.json();
      expect(data).toMatchObject({ id, phone });
      expect(data).toHaveProperty('custom_fields');
      expect((await call('contacts/lookup', 'POST', a.apiKey, {}, { phone: phone.slice(1) })).status).toBe(400);
      expect((await call('contacts/lookup', 'POST', a.apiKey, {}, {})).status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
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

  it("the public API additions: tenant B's ids are 404, lists show only A, a revoked key is 401 (v3.2-e)", async () => {
    const pool = fixtureOwnerPool(), u = b.users.owner.userId;
    const insert = async (sql: string, values: unknown[]) => (await pool.query(`${sql} RETURNING id::text AS id`, values)).rows[0].id as string;
    const list = await insert("INSERT INTO contact_lists(account_id,user_id,name) VALUES($1,$2,'e list')", [b.accountId, u]);
    await pool.query('INSERT INTO contact_list_members(account_id,list_id,contact_id) VALUES($1,$2,$3)', [b.accountId, list, b.contactId]);
    const segment = await insert("INSERT INTO segments(account_id,user_id,name,filter) VALUES($1,$2,'e segment',$3)",
      [b.accountId, u, JSON.stringify({ conditions: [{ field: 'name', op: 'contains', value: 'x' }] })]);
    const job = await insert("INSERT INTO api_contact_jobs(account_id,api_key_id,request_hash,fingerprint,items,total) VALUES($1,$2,$3,'f','[]',1)", [b.accountId, b.apiKeyId, randomUUID()]);
    const file = await insert(`INSERT INTO media_objects(account_id,object_key,bucket,content_type,byte_size,original_name) VALUES($1,$2,'chat-media','application/pdf',9,'e.pdf')`,
      [b.accountId, `account-${b.accountId}/api/${randomUUID()}`]);
    const message = await insert("INSERT INTO messages(account_id,conversation_id,sender_type,content_type,media_url) VALUES($1,$2,'customer','document','/api/whatsapp/media/123456')", [b.accountId, b.conversationId]);
    const scopes = ['contacts:read', 'contacts:write', 'lists:read', 'lists:write', 'media:read', 'media:write'];
    const key = await extraKey(a, scopes), revoked = await extraKey(a, scopes, true);
    const theirs = async () => (await pool.query(`SELECT (SELECT count(*) FROM contact_list_members WHERE account_id=$1)::int AS members,
      (SELECT to_jsonb(j) FROM api_contact_jobs j WHERE id=$2) AS job, (SELECT to_jsonb(m) FROM media_objects m WHERE id=$3) AS file`, [b.accountId, job, file])).rows[0];
    vi.stubEnv('API_V1_EXTRAS_ENABLED', 'true');
    try {
      const before = [await rows(b.accountId), await theirs()];
      const cases: [string, string, string, unknown?][] = [
        ['contacts/bulk/[id]', 'GET', job], ['lists/[id]/contacts', 'GET', list], ['lists/[id]/contacts', 'POST', list, { remove: [b.contactId] }],
        ['segments/[id]', 'GET', segment], ['segments/[id]/contacts', 'GET', segment], ['media/[id]', 'DELETE', file], ['messages/[id]/media', 'GET', message],
      ];
      for (const [route, method, id, body] of cases) {
        expect((await call(route, method, key, { id }, body)).status, `${method} ${route}`).toBe(404);
        expect((await call(route, method, revoked, { id }, body)).status, `revoked ${method} ${route}`).toBe(401);
      }
      for (const [route, id] of [['lists', list], ['segments', segment]]) {
        const response = await call(route, 'GET', key);
        expect(response.status, route).toBe(200);
        expect(await response.text(), route).not.toContain(id);
        expect((await call(route, 'GET', revoked)).status, route).toBe(401);
      }
      for (const route of ['contacts/bulk', 'media']) expect((await call(route, 'POST', revoked, {}, {})).status, route).toBe(401);
      expect([await rows(b.accountId), await theirs()]).toEqual(before);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      await pool.query('DELETE FROM api_contact_jobs WHERE id=$1', [job]);
      await pool.query('DELETE FROM media_objects WHERE id=$1', [file]);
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
