/// <reference types="vite/client" />
// v2.1-f Salesforce on a real PostgreSQL, with a stand-in for Salesforce behind safeFetch: sign-in with its choices, one create at most, unclear
// outcomes, rotating refresh tokens, tenancy, roles and the switch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { DELETE, PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { GET as CALLBACK } from '@/app/api/integrations/crm/[provider]/callback/route';
import { POST as CONNECT } from '@/app/api/integrations/crm/[provider]/connect/route';
import { GET as LOG } from '@/app/api/integrations/crm/[provider]/log/route';
import { POST as RETRY } from '@/app/api/integrations/crm/[provider]/log/[id]/retry/route';
import { countIntegrations } from '@/lib/billing/integration-count';
import { disconnectDatabases, getPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview } from '@/lib/needs-review/review';
import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleCrmSyncJob } from '../sync';

const ACCESS = `test-access-${randomUUID()}`, REFRESH = `test-refresh-${randomUUID()}`;
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });
const refusal = (status: number, errorCode: string) => reply(status, [{ errorCode, message: 'Asha Secretname' }]);
const id18 = (prefix: string, n: number) => `${prefix}${String(n).padStart(12, '0')}AAA`;
const ORG = '00D000000000001';

type Person = { Id: string; MobilePhone?: string; Email?: string; IsConverted?: boolean; ConvertedContactId?: string };
/** The stand-in for Salesforce, and a HubSpot that knows nobody. A refresh token works once. */
const org = {
  people: [] as Person[], id: ORG, host: 'acme.my.salesforce.com', creates: 0, created: [] as string[], hubCreates: 0, refreshes: 0, refreshToken: REFRESH, unexpected: [] as string[],
  onCreate: null as null | (() => Reply), onToken: null as null | (() => Reply), onCheck: null as null | (() => Reply),
  reset() {
    Object.assign(this, { people: [], id: ORG, host: 'acme.my.salesforce.com', creates: 0, created: [], hubCreates: 0, refreshes: 0, refreshToken: REFRESH, unexpected: [],
      onCreate: null, onToken: null, onCheck: null });
  },
};
async function answer(raw: string, init: { body?: string }): Promise<Reply> {
  const url = new URL(raw);
  if (url.hostname === 'api.hubapi.com') {
    if (!url.pathname.endsWith('/contacts')) return reply(200, { results: [] });
    org.hubCreates += 1;
    return reply(201, { id: '900' });
  }
  if (url.pathname === '/services/oauth2/token' && ['login.salesforce.com', 'test.salesforce.com'].includes(url.hostname)) {
    const form = new URLSearchParams(init.body);
    if (form.get('grant_type') === 'refresh_token') {
      org.refreshes += 1;
      if (org.onToken) return org.onToken();
      if (form.get('refresh_token') !== org.refreshToken) return reply(400, { error: 'invalid_grant' });
      org.refreshToken = `${REFRESH}-${org.refreshes}`;
    }
    return reply(200, { access_token: `${ACCESS}-${org.refreshes}`, refresh_token: org.refreshToken, instance_url: `https://${org.host}`,
      id: `https://login.salesforce.com/id/${org.id}AAM/005000000000001AAA`, scope: 'api refresh_token' });
  }
  const path = /^\/services\/data\/v66\.0(\/.*)$/.exec(url.pathname)?.[1];
  if (url.hostname !== org.host || !path) { org.unexpected.push(raw); return reply(500, {}); }
  if (path === '/parameterizedSearch') {
    const { q, in: scope } = JSON.parse(init.body!);
    return reply(200, { searchRecords: org.people.filter((p) => (scope === 'PHONE' ? p.MobilePhone?.replace(/\D/g, '') === q : p.Email === q)) });
  }
  const create = /^\/sobjects\/(Lead|Contact)$/.exec(path);
  if (create && !init.body) return org.onCheck ? org.onCheck() : reply(200, { objectDescribe: { createable: true } });
  if (create) {
    org.creates += 1;
    if (org.onCreate) return org.onCreate();
    const values = JSON.parse(init.body!), id = id18(create[1] === 'Lead' ? '00Q' : '003', 100 + org.creates);
    org.created.push(create[1]);
    org.people.push({ Id: id, MobilePhone: values.MobilePhone, Email: values.Email });
    return reply(201, { id, success: true, errors: [] });
  }
  if (path.startsWith('/sobjects/Contact/')) return reply(200, { Id: path.split('/')[3] });
  return reply(404, [{ errorCode: 'NOT_FOUND' }]);
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'salesforce' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const LEADS = { environment: 'production', create_as: 'lead' };

describe.skipIf(!fixtureDatabaseUrls())('Salesforce connection (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const connection = async (t: TenantFixture, over: { provider?: 'salesforce' | 'hubspot'; expires?: Date } = {}) => {
    const provider = over.provider ?? 'salesforce', ours = provider === 'salesforce';
    return (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,api_base,provider_options,connected_by)
      VALUES($1,$2,$3,$4,$5,'acme',$6,$7,$8) RETURNING id::text AS id`,
    [t.accountId, provider, encrypt(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, ...(ours ? { login_host: 'login.salesforce.com' } : {}) })),
      over.expires ?? new Date(Date.now() + 1_800_000), ours ? ORG : '4242', ours ? 'https://acme.my.salesforce.com' : null, JSON.stringify(ours ? LEADS : {}),
      t.users.owner.userId]))[0].id;
  };
  const newContact = async (t: TenantFixture, email: string | null = null) => {
    const phone = `+9196${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await withTenant(t.users.agent.context, (tx) => tx.$queryRaw<{ id: string }[]>`
      INSERT INTO contacts(account_id, user_id, name, phone, email)
      VALUES(${t.accountId}::uuid, ${t.users.owner.userId}::uuid, 'Asha Secretname', ${phone}, ${email}) RETURNING id::text AS id`);
    return { id: row.id, phone };
  };
  type Job = { id: string; payload: Record<string, unknown>; dedupe_key: string };
  const jobs = (t: TenantFixture) => q<Job>("SELECT id::text AS id, payload, dedupe_key FROM jobs WHERE tenant_id=$1 AND type='crm.sync' ORDER BY created_at, id", [t.accountId]);
  const run = (t: TenantFixture, job: Job) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
  const queued = async (email: string | null = null) => {
    const contact = await newContact(pair.a, email);
    return { contact, job: (await jobs(pair.a)).find((j) => j.payload.subjectId === contact.id)! };
  };
  const log = async (contactId: string) => (await q<{ id: string; status: string; code: string | null }>(
    'SELECT id::text AS id, status, code FROM crm_sync_log WHERE subject_id=$1', [contactId]))[0];
  const links = (contactId: string) => q('SELECT external_object, external_id, origin FROM crm_record_links WHERE contact_id=$1', [contactId]);
  const connected = async (t: TenantFixture) => (await q<{ id: string; status: string; credentials_enc: string; external_account_id: string; external_label: string;
    api_base: string; provider_options: unknown }>(`SELECT id::text AS id, status, credentials_enc, external_account_id, external_label, api_base, provider_options
      FROM crm_connections WHERE account_id=$1 AND provider='salesforce'`, [t.accountId]))[0];
  const retry = async (t: TenantFixture, id: string) => RETRY(await request(t, 'admin', 'POST', `/salesforce/log/${id}/retry`), ctx({ ...P, id }));

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21f' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_SALESFORCE_ENABLED: 'true', CRM_SALESFORCE_CLIENT_ID: 'cid', CRM_SALESFORCE_CLIENT_SECRET: 'test-only-secret',
      CRM_SALESFORCE_REDIRECT_URI: '', CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-hub', CRM_HUBSPOT_REDIRECT_URI: '' }))
      vi.stubEnv(k, v);
    org.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
    // Only this test database: the many sign-ins below share one person's limit.
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { expect(org.unexpected).toEqual([]); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('sign-in', () => {
    const start = async (t: TenantFixture, options?: unknown) => {
      const response = await CONNECT(await request(t, 'admin', 'POST', '/salesforce/connect', options === undefined ? undefined : { options }), ctx(P));
      expect(response.status).toBe(200);
      const url = new URL((await response.json()).url);
      return { host: url.hostname, state: url.searchParams.get('state')!, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] };
    };
    const finish = async (t: TenantFixture, s: { state: string; cookie: string }) => {
      const base = await request(t, 'admin', 'GET', `/salesforce/callback?code=abc&state=${s.state}`);
      const headers = new Headers(base.headers);
      headers.set('cookie', `${base.headers.get('cookie')}; ${s.cookie}`);
      const response = await CALLBACK(new Request(base.url, { headers }), ctx(P));
      expect(response.status).toBe(303);
      return new URL(response.headers.get('location')!).searchParams.get('crm_result');
    };

    it('signs in where the admin chose and stores encrypted credentials and the two choices', async () => {
      const s = await start(pair.a, { environment: 'sandbox', create_as: 'contact' });
      expect(s.host).toBe('test.salesforce.com');
      expect(await finish(pair.a, s)).toBe('connected');
      const row = await connected(pair.a);
      expect(row).toMatchObject({ status: 'active', external_account_id: ORG, external_label: 'acme', api_base: 'https://acme.my.salesforce.com',
        provider_options: { environment: 'sandbox', create_as: 'contact' } });
      expect(Object.keys(row.provider_options as object)).toHaveLength(2);
      expect(row.credentials_enc).not.toContain(REFRESH);
      expect(JSON.parse(decrypt(row.credentials_enc))).toEqual({ access_token: `${ACCESS}-0`, refresh_token: REFRESH, login_host: 'test.salesforce.com' });
      const text = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).text();
      for (const secret of [ACCESS, REFRESH, row.credentials_enc]) expect(text).not.toContain(secret);
      const entry = JSON.parse(text).providers.find((p: { provider: string }) => p.provider === 'salesforce');
      expect(entry.connection.settings.provider_options).toEqual({ environment: 'sandbox', create_as: 'contact' });
      const { contact, job } = await queued();
      await run(pair.a, job);
      expect(org.created).toEqual(['Contact']);
      expect(await links(contact.id)).toMatchObject([{ external_object: 'contact', origin: 'created' }]);
    });

    it('refuses unknown choices', async () => {
      for (const options of [{ environment: 'evil.test' }, { create_as: 'Account' }, { host: 'evil.test' }, 'x']) {
        const response = await CONNECT(await request(pair.a, 'admin', 'POST', '/salesforce/connect', { options }), ctx(P));
        expect(response.status).toBe(400);
        expect((await response.json()).code).toBe('invalid_request');
      }
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('signing in again keeps the row, its links and its place in the plan; another organisation replaces them', async () => {
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      const first = await connected(pair.a);
      expect(first.provider_options).toEqual(LEADS);
      const contact = await newContact(pair.a);
      await q("INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin) VALUES($1,$2,$3,'lead',$4,'found')",
        [pair.a.accountId, first.id, contact.id, id18('00Q', 1)]);
      const count = () => withTenant(pair.a.users.owner.context, (tx) => countIntegrations(tx, pair.a.accountId));
      const used = await count();
      expect(await finish(pair.a, await start(pair.a, { create_as: 'contact' }))).toBe('connected');
      expect(await connected(pair.a)).toMatchObject({ id: first.id, provider_options: { environment: 'production', create_as: 'contact' } });
      expect(await links(contact.id)).toHaveLength(1);
      expect(await count()).toBe(used);
      org.id = '00D000000000002';
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      expect((await connected(pair.a)).id).not.toBe(first.id);
      expect(await links(contact.id)).toHaveLength(0);
      expect(await count()).toBe(used);
    });

    it('changing leads to contacts clears the chosen and shown fields; signing in with the same choice keeps them', async () => {
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      const [{ id: field }] = await q<{ id: string }>("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text') RETURNING id::text AS id",
        [pair.a.accountId, pair.a.users.owner.userId, `sf ${Date.now()} ${++serial}`]);
      const map = [{ custom_field_id: field, target: 'Industry', type: 'text' }], shown = [{ name: 'Title', label: 'Title' }];
      await q("UPDATE crm_connections SET field_map=$2::jsonb, display_fields=$3::jsonb WHERE account_id=$1 AND provider='salesforce'",
        [pair.a.accountId, JSON.stringify(map), JSON.stringify(shown)]);
      const fieldMap = async () => (await q<{ field_map: unknown; display_fields: unknown }>(
        "SELECT field_map, display_fields FROM crm_connections WHERE account_id=$1 AND provider='salesforce'", [pair.a.accountId]))[0];
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      expect(await fieldMap()).toEqual({ field_map: map, display_fields: shown });
      expect(await finish(pair.a, await start(pair.a, { create_as: 'contact' }))).toBe('connected');
      expect(await fieldMap()).toEqual({ field_map: [], display_fields: [] });
      const { contact, job } = await queued();
      await q('INSERT INTO contact_custom_values(account_id,contact_id,custom_field_id,value) VALUES($1,$2,$3,$4)', [pair.a.accountId, contact.id, field, 'Retail']);
      await run(pair.a, job);
      expect(org.created).toEqual(['Contact']);
      const body = h.safeFetch.mock.calls.map(([, init]) => (init as { body?: string }).body ?? '').find((b) => b.includes('MobilePhone') && !b.includes('"q"'));
      expect(JSON.parse(body!)).not.toHaveProperty('Industry');
      expect(await log(contact.id)).toMatchObject({ status: 'done' });
    });

    it('stores nothing when the edition has no API, adding is not allowed, or the address is not Salesforce', async () => {
      org.onCheck = () => refusal(403, 'API_DISABLED_FOR_ORG');
      expect(await finish(pair.a, await start(pair.a))).toBe('api_disabled');
      org.onCheck = () => reply(200, { objectDescribe: { createable: false } });
      expect(await finish(pair.a, await start(pair.a))).toBe('missing_permission');
      org.onCheck = null;
      org.host = 'acme.my.salesforce.com.evil.test';
      expect(await finish(pair.a, await start(pair.a))).toBe('host_not_allowed');
      expect(await connected(pair.a)).toBeUndefined();
    });
  });

  describe('tenancy and roles', () => {
    it('another workspace sees, changes and disconnects nothing, and the app role cannot read the credentials', async () => {
      const id = await connection(pair.a);
      const { contact, job } = await queued();
      org.onCreate = () => refusal(400, 'FIELD_CUSTOM_VALIDATION_EXCEPTION');
      await run(pair.a, job);
      const row = await log(contact.id);
      expect(row).toMatchObject({ status: 'failed', code: 'validation_rule' });
      expect((await LOG(await request(pair.b, 'owner', 'GET', '/salesforce/log'), ctx(P))).status).toBe(404);
      expect((await retry(pair.b, row.id)).status).toBe(404);
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/salesforce', { push_new_contacts: false }), ctx(P))).status).toBe(404);
      await DELETE(await request(pair.b, 'owner', 'DELETE', '/salesforce'), ctx(P));
      const seen = await LIST(await request(pair.b, 'owner', 'GET', ''));
      expect(JSON.stringify(await seen.json())).not.toContain('acme');
      expect((await connected(pair.a)).id).toBe(id);
      expect(await log(contact.id)).toEqual(row);
      await expect(withTenant(pair.a.users.owner.context, (tx) => tx.$queryRaw`SELECT credentials_enc FROM crm_connections`, getPrisma())).rejects.toThrow(/permission denied/);
    });

    it('connecting needs an admin with the origin and CSRF proof', async () => {
      const connect = async (role: FixtureRole, options = {}) =>
        (await CONNECT(await request(pair.a, role, 'POST', '/salesforce/connect', { options: LEADS }, options), ctx(P))).status;
      expect([await connect('viewer'), await connect('agent'), await connect('owner', { omitCsrf: true }), await connect('owner', { origin: 'https://evil.example' })])
        .toEqual([403, 403, 403, 403]);
    });
  });

  describe('sending a contact', () => {
    it('adds one lead once, whatever runs again, and links to it', async () => {
      await connection(pair.a);
      const { contact, job } = await queued('asha@secret.example');
      await run(pair.a, job);
      await run(pair.a, job);
      expect(org.creates).toBe(1);
      expect(await links(contact.id)).toEqual([{ external_object: 'lead', external_id: id18('00Q', 101), origin: 'created' }]);
      const page = await (await LOG(await request(pair.a, 'admin', 'GET', '/salesforce/log'), ctx(P))).json();
      expect(page.items[0]).toMatchObject({ status: 'done', record_url: `https://acme.my.salesforce.com/lightning/r/Lead/${id18('00Q', 101)}/view` });
    });

    it('links a converted lead as its contact, and the record a duplicate rule protects', async () => {
      await connection(pair.a);
      const one = await queued();
      org.people.push({ Id: id18('00Q', 1), MobilePhone: one.contact.phone, IsConverted: true, ConvertedContactId: id18('003', 9) });
      await run(pair.a, one.job);
      expect(await links(one.contact.id)).toEqual([{ external_object: 'contact', external_id: id18('003', 9), origin: 'found' }]);
      expect(org.creates).toBe(0);
      const two = await queued('late@shop.example');
      org.onCreate = () => { org.people.push({ Id: id18('003', 5), Email: 'late@shop.example' }); return refusal(400, 'DUPLICATES_DETECTED'); };
      await run(pair.a, two.job);
      expect(await links(two.contact.id)).toMatchObject([{ external_id: id18('003', 5), origin: 'found' }]);
      org.onCreate = () => refusal(400, 'DUPLICATES_DETECTED');
      const three = await queued();
      await run(pair.a, three.job);
      expect(await log(three.contact.id)).toMatchObject({ status: 'failed', code: 'already_exists' });
    });

    it('an unclear create is never repeated, waits under Needs review, and "Try again" looks first; nothing about the person is logged', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      await connection(pair.a);
      const { contact, job } = await queued('asha@secret.example');
      // It did arrive; only the answer was lost.
      org.onCreate = () => { org.people.push({ Id: id18('00Q', 77), MobilePhone: contact.phone }); return { ok: false, error: 'timeout' }; };
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(org.creates).toBe(1);
      const row = await log(contact.id);
      expect(row).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
      const owner = { ...pair.a.users.owner.context, userId: pair.a.users.owner.userId };
      expect((await listNeedsReview(owner, {})).items.some((i) => i.kind === 'crm' && i.contact?.id === contact.id)).toBe(true);
      await q("UPDATE jobs SET status='failed' WHERE id=$1", [job.id]);
      expect((await retry(pair.a, row.id)).status).toBe(200);
      await run(pair.a, (await jobs(pair.a)).find((j) => j.id !== job.id)!);
      expect(org.creates).toBe(1);
      expect(await links(contact.id)).toMatchObject([{ external_id: id18('00Q', 77), origin: 'found' }]);
      expect(lines.length).toBeGreaterThan(0);
      const text = JSON.stringify([lines, await jobs(pair.a), await q('SELECT * FROM crm_sync_log WHERE account_id=$1', [pair.a.accountId])]);
      for (const secret of ['Secretname', 'secret.example', ACCESS, REFRESH, 'test-only-secret', contact.phone.slice(1)]) expect(text).not.toContain(secret);
    });
  });

  describe('tokens', () => {
    const expired = () => new Date(Date.now() - 1000);

    it('two jobs at once renew once, and the new refresh token is the one stored and used next', async () => {
      const id = await connection(pair.a, { expires: expired() });
      org.host = 'renamed.my.salesforce.com';
      await newContact(pair.a); await newContact(pair.a);
      await Promise.all((await jobs(pair.a)).map((job) => run(pair.a, job)));
      expect(org.refreshes).toBe(1);
      expect(org.creates).toBe(2);
      const row = await connected(pair.a);
      expect(JSON.parse(decrypt(row.credentials_enc))).toEqual({ access_token: `${ACCESS}-1`, refresh_token: `${REFRESH}-1`, login_host: 'login.salesforce.com' });
      expect(row).toMatchObject({ api_base: 'https://renamed.my.salesforce.com', external_label: 'renamed', provider_options: LEADS });
      await q('UPDATE crm_connections SET token_expires_at=now() WHERE id=$1', [id]);
      const { contact, job } = await queued();
      await run(pair.a, job);
      expect(org.refreshes).toBe(2);
      expect(await log(contact.id)).toMatchObject({ status: 'done' });
      expect((await connected(pair.a)).status).toBe('active');
    });

    it('a withdrawn sign-in marks the connection and tells each admin once; our own wrong setting does not', async () => {
      const id = await connection(pair.a, { expires: expired() });
      const { job } = await queued();
      org.onToken = () => reply(400, { error: 'invalid_client' });
      await expect(run(pair.a, job)).rejects.toMatchObject({ kind: 'unavailable' });
      expect((await connected(pair.a)).status).toBe('active');
      org.onToken = () => reply(400, { error: 'invalid_grant' });
      await run(pair.a, job);
      await run(pair.a, job);
      expect((await connected(pair.a)).status).toBe('token_invalid');
      expect(await q('SELECT 1 FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [pair.a.accountId, `%crm-auth:${id}:%`])).toHaveLength(2);
      expect(org.creates).toBe(0);
    });
  });

  it('switched off: no connect, no call for a queued job, still shown and disconnected, and HubSpot keeps working', async () => {
    await connection(pair.a);
    await connection(pair.a, { provider: 'hubspot' });
    await newContact(pair.a);
    vi.stubEnv('CRM_SALESFORCE_ENABLED', 'false');
    expect((await CONNECT(await request(pair.a, 'owner', 'POST', '/salesforce/connect', { options: LEADS }), ctx(P))).status).toBe(503);
    expect((await CALLBACK(new Request('http://localhost/api/integrations/crm/salesforce/callback'), ctx(P))).status).toBe(404);
    for (const job of await jobs(pair.a)) await run(pair.a, job);
    expect(org.creates).toBe(0);
    expect(org.hubCreates).toBe(1);
    expect(h.safeFetch.mock.calls.every(([url]) => new URL(url).hostname === 'api.hubapi.com')).toBe(true);
    const { providers } = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json();
    const entry = (provider: string) => providers.find((p: { provider: string }) => p.provider === provider);
    expect(entry('salesforce')).toMatchObject({ available: false, connection: { status: 'active' } });
    expect(entry('hubspot').connection.settings).not.toHaveProperty('provider_options');
    expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/salesforce'), ctx(P))).status).toBe(200);
    expect(await connected(pair.a)).toBeUndefined();
  });
});
