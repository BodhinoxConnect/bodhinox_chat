/// <reference types="vite/client" />
// v2.1-d CRM connections on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: tenancy, sign-in, the contact trigger, one create
// at most, unclear outcomes, token renewal, merge, privacy and the switch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { DELETE, PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { GET as CALLBACK } from '@/app/api/integrations/crm/[provider]/callback/route';
import { POST as CONNECT } from '@/app/api/integrations/crm/[provider]/connect/route';
import { GET as FIELDS } from '@/app/api/integrations/crm/[provider]/fields/route';
import { GET as LOG } from '@/app/api/integrations/crm/[provider]/log/route';
import { POST as RETRY } from '@/app/api/integrations/crm/[provider]/log/[id]/retry/route';
import { countIntegrations } from '@/lib/billing/integration-count';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleCrmSyncJob } from './sync';

const ACCESS = `test-access-${randomUUID()}`, REFRESH = `test-refresh-${randomUUID()}`;
const SCOPES = ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.owners.read'];
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for HubSpot. */
const hub = {
  people: [] as { id: string; phone?: string; email?: string }[],
  hubId: '4242', creates: 0, refreshes: 0,
  onCreate: null as null | (() => Reply), onToken: null as null | (() => Reply), onSearch: null as null | (() => Reply),
  reset() { Object.assign(this, { people: [], hubId: '4242', creates: 0, refreshes: 0, onCreate: null, onToken: null, onSearch: null }); },
};
async function answer(url: string, init: { body?: string }): Promise<Reply> {
  const path = new URL(url).pathname;
  if (path.endsWith('/token')) {
    if (init.body?.includes('refresh_token=')) hub.refreshes += 1;
    return hub.onToken ? hub.onToken()
      : reply(200, { access_token: `${ACCESS}-${hub.refreshes}`, refresh_token: REFRESH, expires_in: 1800, hub_id: Number(hub.hubId), scopes: SCOPES });
  }
  const body = init.body ? JSON.parse(init.body) : {};
  if (path.endsWith('/contacts/search')) {
    if (hub.onSearch) return hub.onSearch();
    const wanted = body.filterGroups[0].filters[0].value as string;
    return reply(200, { results: hub.people.filter((p) => p.phone === wanted).map((p) => ({ id: p.id, properties: { phone: p.phone } })) });
  }
  if (path.endsWith('/batch/read')) return reply(200, { results: hub.people.filter((p) => p.email === body.inputs[0].id).map((p) => ({ id: p.id })) });
  if (path.includes('/properties/')) return reply(200, { results: [{ name: 'size', label: 'Size', type: 'number' }, { name: 'phone', label: 'Phone', type: 'string' }] });
  if (path.endsWith('/contacts')) {
    hub.creates += 1;
    if (hub.onCreate) return hub.onCreate();
    const id = String(9000 + hub.people.length);
    hub.people.push({ id, phone: body.properties.phone, email: body.properties.email });
    return reply(201, { id });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'hubspot' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const URL_BASE = '/api/integrations/crm';

describe.skipIf(!fixtureDatabaseUrls())('CRM connections (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const connection = async (t: TenantFixture, over: { provider?: string; status?: string; expires?: Date } = {}) =>
    (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,status,connected_by)
      VALUES($1,$2,$3,$4,'4242','Shop portal',$5,$6) RETURNING id::text AS id`,
    [t.accountId, over.provider ?? 'hubspot', encrypt(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH })),
      over.expires ?? new Date(Date.now() + 1_800_000), over.status ?? 'active', t.users.owner.userId]))[0].id;
  const insertContact = (tx: TenantTransaction, t: TenantFixture, phone: string, email: string | null) => tx.$queryRaw<{ id: string }[]>`
    INSERT INTO contacts(account_id, user_id, name, phone, email)
    VALUES(${t.accountId}::uuid, ${t.users.owner.userId}::uuid, 'Asha Secretname', ${phone}, ${email}) RETURNING id::text AS id`;
  /** An empty phone is a contact without one. */
  type NewContact = { phone?: string; email?: string; before?: (tx: TenantTransaction) => Promise<unknown> };
  /** A new contact as the app makes it, with a number nobody else has. */
  const newContact = async (t: TenantFixture, over: NewContact = {}) => {
    const phone = over.phone ?? `+9198${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await withTenant(t.users.agent.context, async (tx) => { await over.before?.(tx); return insertContact(tx, t, phone, over.email ?? null); });
    return { id: row.id, phone };
  };
  type Job = { id: string; payload: Record<string, unknown>; dedupe_key: string; lane_key: string };
  const jobs = (t: TenantFixture) => q<Job>(
    "SELECT id::text AS id, payload, dedupe_key, lane_key FROM jobs WHERE tenant_id=$1 AND type='crm.sync' ORDER BY created_at, id", [t.accountId]);
  const run = (t: TenantFixture, job: Job, attempts = 1) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts: 5 }), job.id);
  const log = async (contactId: string) => (await q<{ id: string; status: string; code: string | null; external_id: string | null }>(
    'SELECT id::text AS id, status, code, external_id FROM crm_sync_log WHERE subject_id=$1', [contactId]))[0];
  const links = (contactId: string) => q<{ external_id: string; origin: string }>('SELECT external_id, origin FROM crm_record_links WHERE contact_id=$1', [contactId]);
  const link = (t: TenantFixture, connectionId: string, contactId: string, externalId: string) => q(
    "INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'contact',$4,'found')",
    [t.accountId, connectionId, contactId, externalId]);
  const connected = async (t: TenantFixture) => (await q<{ id: string; status: string; credentials_enc: string; last_error_code: string | null }>(
    "SELECT id::text AS id, status, credentials_enc, last_error_code FROM crm_connections WHERE account_id=$1 AND provider='hubspot'", [t.accountId]))[0];
  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `${URL_BASE}${path}`, body, options);
  const retry = async (t: TenantFixture, id: string) => RETRY(await request(t, 'admin', 'POST', `/hubspot/log/${id}/retry`), ctx({ ...P, id }));

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21d' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret', CRM_HUBSPOT_REDIRECT_URI: '' }))
      vi.stubEnv(k, v);
    hub.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
    // Only this test database: the many sign-ins below share one person's limit.
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('sign-in', () => {
    const start = async (t: TenantFixture) => {
      const response = await CONNECT(await request(t, 'admin', 'POST', '/hubspot/connect'), ctx(P));
      expect(response.status).toBe(200);
      const setCookie = response.headers.get('set-cookie') ?? '';
      expect(setCookie).toMatch(/HttpOnly/i);
      return { state: new URL((await response.json()).url).searchParams.get('state')!, cookie: setCookie.split(';')[0] };
    };
    const finish = async (t: TenantFixture, s: { state: string; cookie: string }, role: FixtureRole = 'admin') => {
      const base = await request(t, role, 'GET', `/hubspot/callback?code=abc&state=${s.state}`);
      const headers = new Headers(base.headers);
      headers.set('cookie', `${base.headers.get('cookie')}; ${s.cookie}`);
      const response = await CALLBACK(new Request(base.url, { headers }), ctx(P));
      expect(response.status).toBe(303);
      return new URL(response.headers.get('location')!).searchParams.get('crm_result');
    };

    it('stores encrypted credentials, shows none of them, and a used state never works again', async () => {
      const s = await start(pair.a);
      expect(await finish(pair.a, s)).toBe('connected');
      const row = await connected(pair.a);
      expect(row.credentials_enc).not.toContain(REFRESH);
      expect(JSON.parse(decrypt(row.credentials_enc))).toMatchObject({ refresh_token: REFRESH });
      const calls = h.safeFetch.mock.calls.length;
      expect(await finish(pair.a, s)).toBe('invalid_state');
      expect(h.safeFetch).toHaveBeenCalledTimes(calls);
      for (const role of ['viewer', 'agent', 'admin', 'owner'] as const) {
        const response = await LIST(await request(pair.a, role, 'GET', ''));
        const text = await response.text();
        for (const secret of [ACCESS, REFRESH, row.credentials_enc]) expect(text).not.toContain(secret);
        const [entry] = JSON.parse(text).providers;
        expect(entry).toMatchObject({ provider: 'hubspot', available: true, connection: { status: 'active' } });
        expect(entry.connection.settings === null, role).toBe(role === 'viewer' || role === 'agent');
      }
      const audit = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.crm_connect'", [pair.a.accountId]);
      expect(audit[0].metadata).toEqual({ provider: 'hubspot' });
    });

    it('refuses the state of another person or workspace', async () => {
      const s = await start(pair.a);
      expect(await finish(pair.b, s)).toBe('invalid_state');
      expect(await finish(pair.a, s, 'owner')).toBe('invalid_state');
      expect(await finish(pair.a, s, 'agent')).toBe('forbidden');
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await connected(pair.a)).toBeUndefined();
    });

    it('an answer without our state never ends a sign-in under way; one with it does', async () => {
      const s = await start(pair.a);
      const callback = async (query: string, role: FixtureRole = 'admin') => {
        const base = await request(pair.a, role, 'GET', `/hubspot/callback?${query}`);
        const headers = new Headers(base.headers);
        headers.set('cookie', `${base.headers.get('cookie')}; ${s.cookie}`);
        const response = await CALLBACK(new Request(base.url, { headers }), ctx(P));
        return { result: new URL(response.headers.get('location')!).searchParams.get('crm_result'), setCookie: response.headers.get('set-cookie') };
      };
      expect(await callback('error=access_denied')).toEqual({ result: 'denied', setCookie: null });
      expect(await callback('error=access_denied&state=made-up')).toEqual({ result: 'denied', setCookie: null });
      expect(await callback('code=abc&state=made-up')).toEqual({ result: 'invalid_state', setCookie: null });
      expect((await callback(`error=access_denied&state=${s.state}`, 'owner')).setCookie).toBeNull();
      const denied = await callback(`error=access_denied&state=${s.state}`);
      expect(denied.result).toBe('denied');
      expect(denied.setCookie).toMatch(/bx_crm_hubspot=;.*Max-Age=0/i);
      const done = await callback(`code=abc&state=${s.state}`);
      expect(done.result).toBe('connected');
      expect(done.setCookie).toMatch(/bx_crm_hubspot=;.*Max-Age=0/i);
    });

    it('keeps the row and its links for the same HubSpot account and replaces them for another', async () => {
      const id = await connection(pair.a, { status: 'token_invalid' });
      const contact = await newContact(pair.a);
      await link(pair.a, id, contact.id, '1');
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      expect(await connected(pair.a)).toMatchObject({ id, status: 'active', last_error_code: null });
      expect(await links(contact.id)).toHaveLength(1);
      hub.hubId = '777';
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      expect((await connected(pair.a)).id).not.toBe(id);
      expect(await links(contact.id)).toHaveLength(0);
    });

    it('a first connection needs room in the plan, a reconnect does not, and both counts agree', async () => {
      const plan = `v21d_${randomUUID().slice(0, 8)}`, t = pair.b;
      await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'CRM test','{}','{}')", [plan]);
      const saved = await q<{ plan_id: string }>('SELECT plan_id FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
      const count = () => withTenant(t.users.owner.context, (tx) => countIntegrations(tx, t.accountId));
      try {
        await connection(t, { provider: 'zoho' });
        const used = await count();
        expect(used).toBeGreaterThan(0);
        const [{ v }] = await q<{ v: string }>("SELECT crm_platform_usage_value($1,'integrations')::text AS v", [t.accountId]);
        expect(Number(v)).toBe(used);
        await q('UPDATE plans SET limits=$2 WHERE id=$1', [plan, JSON.stringify({ integrations: used })]);
        await q('DELETE FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
        await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [t.accountId, plan]);
        expect(await finish(t, await start(t))).toBe('plan_limit');
        expect(await connected(t)).toBeUndefined();
        await q("DELETE FROM crm_connections WHERE account_id=$1 AND provider='zoho'", [t.accountId]);
        expect(await finish(t, await start(t))).toBe('connected');
        expect(await count()).toBe(used);
        expect(await finish(t, await start(t))).toBe('connected');
      } finally {
        await q('DELETE FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
        for (const row of saved) await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [t.accountId, row.plan_id]);
        await q('DELETE FROM plans WHERE id=$1', [plan]);
      }
    });
  });

  describe('tenancy and roles', () => {
    it('the app role cannot read the credentials, and security is forced on all three tables', async () => {
      await connection(pair.a);
      await expect(withTenant(pair.a.users.owner.context, (tx) => tx.$queryRaw`SELECT credentials_enc FROM crm_connections`, getPrisma()))
        .rejects.toThrow(/permission denied/);
      const rows = await q<{ forced: boolean }>(
        "SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE relname IN ('crm_connections','crm_record_links','crm_sync_log')");
      expect(rows.map((r) => r.forced)).toEqual([true, true, true]);
    });

    it('another workspace reads, changes, retries and disconnects nothing of ours', async () => {
      const id = await connection(pair.a);
      const contact = await newContact(pair.a);
      await q("INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,contact_id,status,code) VALUES($1,$2,'contact_push',$3,$4,$4,'failed','rejected')",
        [pair.a.accountId, id, `contact_push:${contact.id}`, contact.id]);
      await link(pair.a, id, contact.id, '1');
      const row = await log(contact.id), before = await jobs(pair.a);
      await connection(pair.b);
      expect((await (await LOG(await request(pair.b, 'owner', 'GET', '/hubspot/log'), ctx(P))).json()).total).toBe(0);
      expect((await retry(pair.b, row.id)).status).toBe(404);
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/hubspot', { push_new_contacts: false }), ctx(P))).status).toBe(200);
      expect((await DELETE(await request(pair.b, 'owner', 'DELETE', '/hubspot'), ctx(P))).status).toBe(200);
      const seen = await withTenant(pair.b.users.owner.context, (tx) => tx.$queryRaw<{ n: number }[]>`
        SELECT ((SELECT count(*) FROM crm_connections) + (SELECT count(*) FROM crm_record_links) + (SELECT count(*) FROM crm_sync_log))::int AS n`);
      expect(seen[0].n).toBe(0);
      expect(await q('SELECT push_new_contacts FROM crm_connections WHERE id=$1', [id])).toEqual([{ push_new_contacts: true }]);
      expect(await links(contact.id)).toHaveLength(1);
      expect(await log(contact.id)).toEqual(row);
      expect(await jobs(pair.a)).toEqual(before);
    });

    it('every change needs an admin with the origin and CSRF proof', async () => {
      const id = await connection(pair.a);
      const mutations: [string, (r: FixtureRole, options?: object) => Promise<Response>][] = [
        ['connect', async (r, o) => CONNECT(await request(pair.a, r, 'POST', '/hubspot/connect', undefined, o), ctx(P))],
        ['settings', async (r, o) => PATCH(await request(pair.a, r, 'PATCH', '/hubspot', { push_new_contacts: false }, o), ctx(P))],
        ['disconnect', async (r, o) => DELETE(await request(pair.a, r, 'DELETE', '/hubspot', undefined, o), ctx(P))],
        ['retry', async (r, o) => RETRY(await request(pair.a, r, 'POST', `/hubspot/log/${id}/retry`, undefined, o), ctx({ ...P, id }))],
      ];
      for (const [name, call] of mutations) {
        for (const role of ['viewer', 'agent'] as const) expect((await call(role)).status, `${name} ${role}`).toBe(403);
        expect((await call('owner', { omitCsrf: true })).status, `${name} without CSRF`).toBe(403);
        expect((await call('owner', { origin: 'https://evil.example' })).status, `${name} other origin`).toBe(403);
      }
      for (const [name, read] of [['fields', FIELDS], ['log', LOG]] as const)
        expect((await read(await request(pair.a, 'agent', 'GET', `/hubspot/${name}`), ctx(P))).status, name).toBe(403);
      // The table's own rule, without the route.
      for (const role of ['viewer', 'agent'] as const)
        expect(await withTenant(pair.a.users[role].context, (tx) => tx.$executeRaw`UPDATE crm_connections SET push_new_contacts=false`), role).toBe(0);
      expect(await q('SELECT push_new_contacts FROM crm_connections WHERE id=$1', [id])).toEqual([{ push_new_contacts: true }]);
    });

    it('saves a field map of our own custom fields only', async () => {
      await connection(pair.a);
      const field = async (t: TenantFixture) => (await q<{ id: string }>(
        "INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text') RETURNING id::text AS id",
        [t.accountId, t.users.owner.userId, `crm ${randomUUID()}`]))[0].id;
      const [ours, theirs] = [await field(pair.a), await field(pair.b)];
      const save = async (custom_field_id: string, target: string) =>
        PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', { field_map: [{ custom_field_id, target }] }), ctx(P));
      expect((await save(theirs, 'size')).status).toBe(400);
      expect((await save(ours, 'phone')).status).toBe(400);
      const ok = await save(ours, 'size');
      expect(ok.status).toBe(200);
      expect((await ok.json()).settings.field_map).toEqual([{ custom_field_id: ours, target: 'size', type: 'number' }]);
    });
  });

  describe('the contact trigger', () => {
    it('queues one job with ids only', async () => {
      const id = await connection(pair.a);
      const contact = await newContact(pair.a, { email: 'asha@secret.example' });
      const queued = await jobs(pair.a);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ payload: { connectionId: id, kind: 'contact_push', subjectId: contact.id }, lane_key: `crm:${id}` });
      expect(JSON.stringify(queued)).not.toMatch(/Secretname|secret\.example/);
      expect(await jobs(pair.b)).toEqual([]);
    });

    it('queues nothing without a phone, in a bulk action, when switched off, or without a working connection', async () => {
      await newContact(pair.a);
      const id = await connection(pair.a);
      await newContact(pair.a, { phone: '' });
      await newContact(pair.a, { before: (tx) => tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)` });
      await q('UPDATE crm_connections SET push_new_contacts=false WHERE id=$1', [id]);
      await newContact(pair.a);
      await q("UPDATE crm_connections SET push_new_contacts=true, status='token_invalid' WHERE id=$1", [id]);
      await newContact(pair.a);
      expect(await jobs(pair.a)).toEqual([]);
    });

    it('a contact that is rolled back leaves no job', async () => {
      await connection(pair.a);
      await expect(withTenant(pair.a.users.agent.context, async (tx) => {
        await insertContact(tx, pair.a, '+919811100001', null);
        throw new Error('rolled back');
      })).rejects.toThrow('rolled back');
      expect(await jobs(pair.a)).toEqual([]);
    });

    it('a failure to queue never fails the contact', async () => {
      await connection(pair.a);
      await q(`ALTER TABLE jobs ADD CONSTRAINT v21d_no_crm CHECK (type <> 'crm.sync' OR tenant_id <> '${pair.a.accountId}') NOT VALID`);
      try {
        const contact = await newContact(pair.a);
        expect(await q('SELECT 1 AS found FROM contacts WHERE id=$1', [contact.id])).toHaveLength(1);
      } finally {
        await q('ALTER TABLE jobs DROP CONSTRAINT v21d_no_crm');
      }
      expect(await jobs(pair.a)).toEqual([]);
    });
  });

  describe('sending a contact', () => {
    const queued = async (over: NewContact = {}) => {
      const contact = await newContact(pair.a, over);
      return { contact, job: (await jobs(pair.a)).find((j) => j.payload.subjectId === contact.id)! };
    };

    it('links a person found by phone or by email and creates nobody', async () => {
      await connection(pair.a);
      const byPhone = await queued();
      hub.people.push({ id: '11', phone: byPhone.contact.phone });
      await run(pair.a, byPhone.job);
      expect(await log(byPhone.contact.id)).toMatchObject({ status: 'done', code: 'linked', external_id: '11' });
      const byEmail = await queued({ email: 'Known@Shop.Example' });
      hub.people.push({ id: '12', email: 'known@shop.example' });
      await run(pair.a, byEmail.job);
      expect(await links(byEmail.contact.id)).toEqual([{ external_id: '12', origin: 'found' }]);
      expect(hub.creates).toBe(0);
    });

    it('a number without a country code links nobody and adds nobody until it is corrected; the same email still links', async () => {
      await connection(pair.a);
      const { contact, job } = await queued();
      let stored = contact.phone.slice(3);
      hub.onSearch = () => reply(200, { results: [{ id: '21', properties: { phone: stored } }] });
      await run(pair.a, job);
      expect(await links(contact.id)).toEqual([]);
      const row = await log(contact.id);
      expect(row).toMatchObject({ status: 'skipped', code: 'possible_match', external_id: null });
      const same = await queued({ email: 'same@shop.example' });
      const national = same.contact.phone.slice(3);
      hub.people.push({ id: '22', email: 'same@shop.example' });
      hub.onSearch = () => reply(200, { results: [{ id: '22', properties: { phone: national } }] });
      await run(pair.a, same.job);
      expect(await links(same.contact.id)).toEqual([{ external_id: '22', origin: 'found' }]);
      // The admin writes the number out in HubSpot and presses Try again.
      stored = contact.phone;
      hub.onSearch = () => reply(200, { results: [{ id: '21', properties: { phone: stored } }] });
      expect((await retry(pair.a, row.id)).status).toBeLessThan(300);
      await run(pair.a, (await jobs(pair.a)).filter((j) => j.payload.subjectId === contact.id).at(-1)!);
      expect(await links(contact.id)).toEqual([{ external_id: '21', origin: 'found' }]);
      expect(hub.creates).toBe(0);
    });

    it('creates once, however often the job runs, and logs nothing about the person', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      await connection(pair.a);
      const { contact, job } = await queued({ email: 'asha@secret.example' });
      await run(pair.a, job);
      await run(pair.a, job);
      expect(hub.creates).toBe(1);
      expect(await links(contact.id)).toEqual([{ external_id: '9000', origin: 'created' }]);
      expect(await log(contact.id)).toMatchObject({ status: 'done', external_id: '9000' });
      hub.onCreate = () => reply(400, { message: 'asha@secret.example' });
      const refused = await queued({ email: 'asha2@secret.example' });
      await run(pair.a, refused.job);
      expect(await log(refused.contact.id)).toMatchObject({ status: 'failed', code: 'rejected' });
      hub.onCreate = () => ({ ok: false, error: 'timeout' });
      const lost = await queued({ email: 'asha3@secret.example' });
      await expect(run(pair.a, lost.job)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(lines.length).toBeGreaterThan(0);
      const text = JSON.stringify([lines, await jobs(pair.a), await q('SELECT * FROM crm_sync_log WHERE account_id=$1', [pair.a.accountId])]);
      const secrets = ['Secretname', 'secret.example', ACCESS, REFRESH, 'test-only-secret', ...[contact, refused.contact, lost.contact].map((c) => c.phone.slice(1))];
      for (const secret of secrets) expect(text).not.toContain(secret);
    });

    it('links the record HubSpot already has when it refuses a duplicate', async () => {
      await connection(pair.a);
      const { contact, job } = await queued({ email: 'late@shop.example' });
      hub.onCreate = () => { hub.people.push({ id: '55', email: 'late@shop.example' }); return reply(409, {}); };
      await run(pair.a, job);
      expect(await links(contact.id)).toEqual([{ external_id: '55', origin: 'found' }]);
    });

    it('uses the saved id when it stopped between the create and the link', async () => {
      const id = await connection(pair.a);
      const { contact, job } = await queued();
      await q("INSERT INTO outbound_intents(account_id,idempotency_key,status,result) VALUES($1,$2,'accepted',$3)",
        [pair.a.accountId, `${pair.a.accountId}:crm:${id}:${contact.id}:contact_push`, JSON.stringify({ object: 'contact', id: '66' })]);
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await links(contact.id)).toEqual([{ external_id: '66', origin: 'created' }]);
    });

    it('tries again later while HubSpot is busy, says so after the last attempt, and two clicks queue one more try', async () => {
      await connection(pair.a);
      const { contact, job } = await queued();
      hub.onSearch = () => reply(429, {});
      await expect(run(pair.a, job)).rejects.toMatchObject({ kind: 'rate_limited' });
      expect(await log(contact.id)).toMatchObject({ status: 'working' });
      await run(pair.a, job, 5);
      const row = await log(contact.id);
      expect(row).toMatchObject({ status: 'failed', code: 'rate_limited' });
      hub.onSearch = null;
      const answers = await Promise.all([retry(pair.a, row.id), retry(pair.a, row.id)]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
      const again = (await jobs(pair.a)).filter((j) => j.dedupe_key.startsWith('crm-retry:'));
      expect(again).toHaveLength(1);
      await run(pair.a, again[0]);
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'created' });
      expect((await retry(pair.a, row.id)).status).toBe(409);
    });

    it('a contact skipped while the workspace was paused can be sent by hand; other skipped ones cannot', async () => {
      await connection(pair.a);
      const { contact, job } = await queued();
      await run(pair.a, job);
      const row = await log(contact.id);
      await q('DELETE FROM crm_record_links WHERE contact_id=$1', [contact.id]);
      await q("DELETE FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE '%:crm:%'", [pair.a.accountId]);
      await q("UPDATE crm_sync_log SET status='skipped', code='turned_off', external_id=NULL WHERE id=$1", [row.id]);
      expect((await retry(pair.a, row.id)).status).toBe(409);
      await q("UPDATE crm_sync_log SET code='workspace_paused' WHERE id=$1", [row.id]);
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, (await jobs(pair.a)).find((j) => j.dedupe_key.startsWith('crm-retry:'))!);
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'linked' });
      expect(hub.creates).toBe(1);
    });

    it('an unclear create stops, waits under Needs review, and "It was sent" never creates', async () => {
      await connection(pair.a);
      const { contact, job } = await queued();
      hub.onCreate = () => ({ ok: false, error: 'timeout' });
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(hub.creates).toBe(1);
      expect(await log(contact.id)).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
      const owner = { ...pair.a.users.owner.context, userId: pair.a.users.owner.userId };
      const item = (await listNeedsReview(owner, {})).items.find((i) => i.kind === 'crm');
      expect(item?.contact?.id).toBe(contact.id);
      await resolveNeedsReview(owner, item!.id, 'was_sent');
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'marked_sent' });
      hub.onCreate = null;
      await run(pair.a, job);
      expect(hub.creates).toBe(1);
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'marked_sent' });
    });

    it('"Try again" after an unclear create looks the person up first and links', async () => {
      await connection(pair.a);
      const { contact, job } = await queued();
      // It did arrive; only the answer was lost.
      hub.onCreate = () => { hub.people.push({ id: '77', phone: contact.phone }); return { ok: false, error: 'timeout' }; };
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      await q("UPDATE jobs SET status='failed' WHERE id=$1", [job.id]);
      expect((await retry(pair.a, (await log(contact.id)).id)).status).toBe(200);
      const copies = (await jobs(pair.a)).filter((j) => j.id !== job.id);
      expect(copies).toHaveLength(1);
      await run(pair.a, copies[0]);
      expect(hub.creates).toBe(1);
      expect(await links(contact.id)).toEqual([{ external_id: '77', origin: 'found' }]);
    });
  });

  describe('tokens', () => {
    const expired = () => new Date(Date.now() - 1000);

    it('two jobs at once renew the token once', async () => {
      await connection(pair.a, { expires: expired() });
      const contacts = [await newContact(pair.a), await newContact(pair.a)];
      await Promise.all((await jobs(pair.a)).map((job) => run(pair.a, job)));
      expect(hub.refreshes).toBe(1);
      for (const contact of contacts) expect(await log(contact.id)).toMatchObject({ status: 'done' });
    });

    it('a withdrawn sign-in marks the connection and tells each admin once', async () => {
      const id = await connection(pair.a, { expires: expired() });
      hub.onToken = () => reply(400, { error: 'invalid_grant' });
      const contacts = [await newContact(pair.a), await newContact(pair.a)];
      for (const job of await jobs(pair.a)) await run(pair.a, job);
      expect(await connected(pair.a)).toMatchObject({ status: 'token_invalid', last_error_code: 'invalid_grant' });
      for (const contact of contacts) expect(await log(contact.id)).toMatchObject({ status: 'failed', code: 'reconnect_needed' });
      expect(hub.refreshes).toBe(1);
      const alerts = await q<{ user_id: string }>("SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2", [pair.a.accountId, `%crm-auth:${id}:%`]);
      expect(alerts.map((a) => a.user_id).sort()).toEqual([pair.a.users.admin.userId, pair.a.users.owner.userId].sort());
    });

    it('a late refusal never spoils a newer sign-in', async () => {
      const id = await connection(pair.a, { expires: expired() });
      const fresh = encrypt(JSON.stringify({ access_token: 'newer', refresh_token: 'newer' }));
      await newContact(pair.a);
      const [job] = await jobs(pair.a);
      // A search refused with 401 while an admin signs in again: the new credentials are used, and nothing is marked.
      hub.onSearch = () => { hub.onSearch = null; return reply(401, {}); };
      await q("UPDATE crm_connections SET token_expires_at=now() + interval '30 minutes' WHERE id=$1", [id]);
      h.safeFetch.mockImplementationOnce(async (url: string, init: { body?: string }) => {
        await q('UPDATE crm_connections SET credentials_enc=$2 WHERE id=$1', [id, fresh]);
        return answer(url, init);
      });
      await run(pair.a, job);
      expect(await connected(pair.a)).toMatchObject({ status: 'active', credentials_enc: fresh });
      expect(hub.refreshes).toBe(0);
      expect(hub.creates).toBe(1);
    });

    it('a problem on the way changes nothing', async () => {
      await connection(pair.a, { expires: expired() });
      const before = await connected(pair.a);
      hub.onToken = () => ({ ok: false, error: 'network' });
      await newContact(pair.a);
      const [job] = await jobs(pair.a);
      await expect(run(pair.a, job)).rejects.toMatchObject({ kind: 'unavailable' });
      expect(await connected(pair.a)).toEqual(before);
      hub.onToken = null;
      await run(pair.a, job);
      expect(hub.creates).toBe(1);
    });

    it('a refused renewal that does not name the sign-in keeps the connection and tells nobody', async () => {
      const id = await connection(pair.a, { expires: expired() });
      const before = await connected(pair.a);
      await newContact(pair.a);
      const [job] = await jobs(pair.a);
      for (const refusal of [reply(400, { error: 'invalid_request' }), { ok: true as const, status: 403, body: '<html>Blocked</html>' }]) {
        hub.onToken = () => refusal;
        await expect(run(pair.a, job)).rejects.toMatchObject({ kind: 'unavailable', code: 'token_unavailable' });
      }
      expect(before.status).toBe('active');
      expect(await connected(pair.a)).toEqual(before);
      expect(await q('SELECT 1 FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [pair.a.accountId, `%crm-auth:${id}:%`])).toEqual([]);
      hub.onToken = null;
      await run(pair.a, job);
      expect(hub.creates).toBe(1);
    });

    it('never carries on with a token for another HubSpot account', async () => {
      await connection(pair.a, { expires: expired() });
      hub.hubId = '999';
      await newContact(pair.a);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(await connected(pair.a)).toMatchObject({ status: 'token_invalid', last_error_code: 'account_changed' });
      expect(hub.creates).toBe(0);
    });
  });

  describe('merge and privacy', () => {
    const actor = () => ({ accountId: pair.a.accountId, userId: pair.a.users.admin.userId, role: 'admin' as const });

    it('merging keeps one link, and moves the only one', async () => {
      const id = await connection(pair.a);
      const [keep, gone, other] = [await newContact(pair.a), await newContact(pair.a, { phone: '' }), await newContact(pair.a, { phone: '' })];
      await link(pair.a, id, keep.id, '1');
      await link(pair.a, id, gone.id, '2');
      await mergeContacts(actor(), keep.id, gone.id);
      expect((await links(keep.id)).map((l) => l.external_id)).toEqual(['1']);
      await mergeContacts(actor(), other.id, keep.id);
      expect((await links(other.id)).map((l) => l.external_id)).toEqual(['1']);
    });

    it('a contact merged away before its turn is not sent', async () => {
      await connection(pair.a);
      const [keep, gone] = [await newContact(pair.a, { phone: '' }), await newContact(pair.a)];
      const job = (await jobs(pair.a)).find((j) => j.payload.subjectId === gone.id)!;
      await mergeContacts(actor(), keep.id, gone.id);
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('erasing a contact removes its links and log rows', async () => {
      const id = await connection(pair.a);
      const contact = await newContact(pair.a);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(await links(contact.id)).toHaveLength(1);
      expect(await runContactErasure(pair.a.accountId, { contactId: contact.id })).toMatchObject({ contacts: 1, crmLinks: 1, crmLog: 1 });
      for (const table of ['crm_record_links', 'crm_sync_log']) expect(await q(`SELECT 1 FROM ${table} WHERE connection_id=$1`, [id]), table).toEqual([]);
    });

    it('the clean-up removes old log rows but keeps unclear ones, and disconnecting removes everything', async () => {
      const id = await connection(pair.a);
      const row = (key: string, status: string, days: number) => q(`INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,status,created_at)
        VALUES($1,$2,'contact_push',$3,$4,$5,now() - make_interval(days => $6::int))`, [pair.a.accountId, id, key, randomUUID(), status, days]);
      await row('old:done', 'done', 91);
      await row('old:failed', 'failed', 91);
      await row('old:unknown', 'unknown', 91);
      await row('new:done', 'done', 1);
      await runDataRetentionSweep();
      const left = await q<{ dedupe_key: string }>('SELECT dedupe_key FROM crm_sync_log WHERE connection_id=$1 ORDER BY 1', [id]);
      expect(left.map((r) => r.dedupe_key)).toEqual(['new:done', 'old:unknown']);
      expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/hubspot'), ctx(P))).status).toBe(200);
      for (const table of ['crm_connections', 'crm_sync_log', 'crm_record_links'])
        expect(await q(`SELECT 1 FROM ${table} WHERE account_id=$1`, [pair.a.accountId]), table).toEqual([]);
    });
  });

  describe('the switch', () => {
    beforeEach(() => { vi.stubEnv('CRM_HUBSPOT_ENABLED', 'false'); });

    it('off with nothing stored: no card, no connect, and contacts as before', async () => {
      expect((await LIST(await request(pair.a, 'owner', 'GET', ''))).status).toBe(404);
      expect((await CONNECT(await request(pair.a, 'owner', 'POST', '/hubspot/connect'), ctx(P))).status).toBe(503);
      expect((await CALLBACK(new Request(`http://localhost${URL_BASE}/hubspot/callback`), ctx(P))).status).toBe(404);
      await newContact(pair.a);
      expect(await jobs(pair.a)).toEqual([]);
    });

    it('off with a connection: a queued job calls nobody, and an admin still sees and disconnects it', async () => {
      await connection(pair.a);
      const contact = await newContact(pair.a);
      await run(pair.a, (await jobs(pair.a))[0]);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await log(contact.id)).toBeUndefined();
      const [entry] = (await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json()).providers;
      expect(entry).toMatchObject({ provider: 'hubspot', available: false, connection: { status: 'active' } });
      expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/hubspot'), ctx(P))).status).toBe(200);
      expect(await connected(pair.a)).toBeUndefined();
    });
  });
});
