/// <reference types="vite/client" />
// v2.1-e Zoho CRM on a real PostgreSQL, with a stand-in for Zoho behind safeFetch: sign-in at the right data centre, links and creates, unclear
// outcomes, HubSpot next to Zoho, tenancy, roles and the switch. Nothing leaves this process.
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
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: body === '' ? '' : JSON.stringify(body) });

type Person = { module: 'Leads' | 'Contacts'; id: string; phone?: string; email?: string };
/** The stand-in for Zoho in India, and a HubSpot that knows nobody. */
const zoho = {
  people: [] as Person[], zgid: '60001', creates: 0, hubCreates: 0, refreshes: 0,
  onCreate: null as null | (() => Reply), onToken: null as null | (() => Reply),
  reset() { Object.assign(this, { people: [], zgid: '60001', creates: 0, hubCreates: 0, refreshes: 0, onCreate: null, onToken: null }); },
};
async function answer(raw: string, init: { body?: string }): Promise<Reply> {
  const url = new URL(raw);
  if (url.hostname === 'api.hubapi.com') {
    if (!url.pathname.endsWith('/contacts')) return reply(200, { results: [] });
    zoho.hubCreates += 1;
    return reply(201, { id: '900' });
  }
  if (url.hostname === 'accounts.zoho.in') {
    if (init.body?.includes('grant_type=refresh_token')) zoho.refreshes += 1;
    return zoho.onToken ? zoho.onToken()
      : reply(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, api_domain: 'https://www.zohoapis.in' });
  }
  if (url.hostname !== 'www.zohoapis.in') throw new Error('unexpected host');
  if (url.pathname.endsWith('/org')) return reply(200, { org: [{ zgid: zoho.zgid, company_name: 'Asha Stores' }] });
  const search = /^\/crm\/v8\/(Leads|Contacts)\/search$/.exec(url.pathname);
  if (search) {
    const phone = url.searchParams.get('phone'), email = url.searchParams.get('email');
    const data = zoho.people.filter((p) => p.module === search[1] && (phone ? p.phone?.replace(/\D/g, '') === phone : p.email === email))
      .map((p) => ({ id: p.id, Phone: p.phone ?? null, Email: p.email ?? null }));
    return data.length ? reply(200, { data }) : reply(204, '');
  }
  if (url.pathname === '/crm/v8/Leads') {
    zoho.creates += 1;
    if (zoho.onCreate) return zoho.onCreate();
    const [lead] = JSON.parse(init.body!).data;
    const id = String(7000 + zoho.creates);
    zoho.people.push({ module: 'Leads', id, phone: lead.Mobile, email: lead.Email });
    return reply(201, { data: [{ code: 'SUCCESS', status: 'success', details: { id } }] });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'zoho' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const INDIA = 'https://accounts.zoho.in';

describe.skipIf(!fixtureDatabaseUrls())('Zoho CRM connection (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const connection = async (t: TenantFixture, over: { provider?: 'zoho' | 'hubspot'; expires?: Date } = {}) => {
    const provider = over.provider ?? 'zoho';
    const extra = provider === 'zoho' ? { dc: 'in', org_id: '60001', org_name: 'Asha Stores' } : {};
    return (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,connected_by)
      VALUES($1,$2,$3,$4,$5,'Asha Stores',$6) RETURNING id::text AS id`,
    [t.accountId, provider, encrypt(JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, ...extra })), over.expires ?? new Date(Date.now() + 1_800_000),
      provider === 'zoho' ? 'in:60001' : '4242', t.users.owner.userId]))[0].id;
  };
  const newContact = async (t: TenantFixture, email: string | null = null) => {
    const phone = `+9197${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await withTenant(t.users.agent.context, (tx) => tx.$queryRaw<{ id: string }[]>`
      INSERT INTO contacts(account_id, user_id, name, phone, email)
      VALUES(${t.accountId}::uuid, ${t.users.owner.userId}::uuid, 'Asha Secretname', ${phone}, ${email}) RETURNING id::text AS id`);
    return { id: row.id, phone };
  };
  type Job = { id: string; payload: Record<string, unknown> };
  const jobs = (t: TenantFixture) => q<Job>("SELECT id::text AS id, payload FROM jobs WHERE tenant_id=$1 AND type='crm.sync' ORDER BY created_at, id", [t.accountId]);
  const run = (t: TenantFixture, job: Job) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
  const queued = async (email: string | null = null) => {
    const contact = await newContact(pair.a, email);
    return { contact, job: (await jobs(pair.a)).find((j) => j.payload.subjectId === contact.id)! };
  };
  const log = async (contactId: string) => (await q<{ id: string; status: string; code: string | null }>(
    'SELECT id::text AS id, status, code FROM crm_sync_log WHERE subject_id=$1', [contactId]))[0];
  const links = (contactId: string) => q('SELECT external_object, external_id, origin FROM crm_record_links WHERE contact_id=$1 ORDER BY external_object', [contactId]);
  const connected = async (t: TenantFixture) => (await q<{ id: string; status: string; credentials_enc: string; external_account_id: string; external_label: string }>(
    "SELECT id::text AS id, status, credentials_enc, external_account_id, external_label FROM crm_connections WHERE account_id=$1 AND provider='zoho'", [t.accountId]))[0];

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21e' }); }, 120_000);
  beforeEach(async () => {
    for (const name of ['ZOHO', 'HUBSPOT'])
      for (const [k, v] of Object.entries({ ENABLED: 'true', CLIENT_ID: 'cid', CLIENT_SECRET: 'test-only-secret', REDIRECT_URI: '' })) vi.stubEnv(`CRM_${name}_${k}`, v);
    zoho.reset();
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
      const response = await CONNECT(await request(t, 'admin', 'POST', '/zoho/connect'), ctx(P));
      expect(response.status).toBe(200);
      const url = new URL((await response.json()).url);
      expect(url.origin).toBe('https://accounts.zoho.com');
      return { state: url.searchParams.get('state')!, cookie: (response.headers.get('set-cookie') ?? '').split(';')[0] };
    };
    const finish = async (t: TenantFixture, s: { state: string; cookie: string }, accounts: string | null = INDIA) => {
      const query = new URLSearchParams({ code: 'abc', state: s.state, location: 'in', ...(accounts === null ? {} : { 'accounts-server': accounts }) });
      const base = await request(t, 'admin', 'GET', `/zoho/callback?${query}`);
      const headers = new Headers(base.headers);
      headers.set('cookie', `${base.headers.get('cookie')}; ${s.cookie}`);
      const response = await CALLBACK(new Request(base.url, { headers }), ctx(P));
      return new URL(response.headers.get('location')!).searchParams.get('crm_result');
    };

    it('stores encrypted credentials for the organisation, and a used state never works again', async () => {
      const s = await start(pair.a);
      expect(await finish(pair.a, s)).toBe('connected');
      const row = await connected(pair.a);
      expect(row).toMatchObject({ external_account_id: 'in:60001', external_label: 'Asha Stores', status: 'active' });
      expect(row.credentials_enc).not.toContain(REFRESH);
      expect(JSON.parse(decrypt(row.credentials_enc))).toMatchObject({ refresh_token: REFRESH, dc: 'in' });
      await expect(withTenant(pair.a.users.owner.context, (tx) => tx.$queryRaw`SELECT credentials_enc FROM crm_connections`, getPrisma())).rejects.toThrow(/permission denied/);
      const text = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).text();
      for (const secret of [ACCESS, REFRESH, row.credentials_enc, 'test-only-secret']) expect(text).not.toContain(secret);
      const calls = h.safeFetch.mock.calls.length;
      expect(await finish(pair.a, s)).toBe('invalid_state');
      expect(h.safeFetch).toHaveBeenCalledTimes(calls);
    });

    it.each(['https://accounts.zoho.in.evil.test', 'http://accounts.zoho.in', null])('calls nobody and stores nothing for accounts server %j', async (accounts) => {
      expect(await finish(pair.a, await start(pair.a), accounts)).toBe('provider_unreachable');
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await connected(pair.a)).toBeUndefined();
    });

    it('keeps the row and its links when the same organisation is connected again', async () => {
      const id = await connection(pair.a);
      const { contact, job } = await queued();
      await run(pair.a, job);
      await q("UPDATE crm_connections SET status='token_invalid' WHERE id=$1", [id]);
      expect(await finish(pair.a, await start(pair.a))).toBe('connected');
      expect(await connected(pair.a)).toMatchObject({ id, status: 'active' });
      expect(await links(contact.id)).toHaveLength(1);
    });
  });

  describe('sending a contact', () => {
    it('links a lead or a contact found by phone and creates nobody', async () => {
      await connection(pair.a);
      for (const [module, object] of [['Leads', 'leads'], ['Contacts', 'contacts']] as const) {
        const { contact, job } = await queued();
        zoho.people.push({ module, id: '11', phone: contact.phone });
        await run(pair.a, job);
        expect(await links(contact.id)).toEqual([{ external_object: object, external_id: '11', origin: 'found' }]);
        const page = await (await LOG(await request(pair.a, 'admin', 'GET', '/zoho/log'), ctx(P))).json();
        expect(page.items[0].record_url).toBe(`https://crm.zoho.in/crm/org60001/tab/${module}/11`);
      }
      expect(zoho.creates).toBe(0);
    });

    it('creates one lead, however often the job runs', async () => {
      await connection(pair.a);
      const { contact, job } = await queued('asha@shop.example');
      await run(pair.a, job);
      await run(pair.a, job);
      expect(zoho.creates).toBe(1);
      expect(await links(contact.id)).toEqual([{ external_object: 'leads', external_id: '7001', origin: 'created' }]);
      expect(await log(contact.id)).toMatchObject({ status: 'done' });
    });

    it('links the record Zoho already has when it refuses a duplicate, and says which refusal it was otherwise', async () => {
      await connection(pair.a);
      const refuse = (code: string) => reply(202, { data: [{ code, status: 'error', message: 'x', details: {} }] });
      const late = await queued('late@shop.example');
      zoho.onCreate = () => { zoho.people.push({ module: 'Contacts', id: '55', email: 'late@shop.example' }); return refuse('DUPLICATE_DATA'); };
      await run(pair.a, late.job);
      expect(await links(late.contact.id)).toEqual([{ external_object: 'contacts', external_id: '55', origin: 'found' }]);
      for (const [answered, code] of [['MANDATORY_NOT_FOUND', 'missing_required_field'], ['INVALID_DATA', 'invalid_value']] as const) {
        zoho.onCreate = () => refuse(answered);
        const { contact, job } = await queued();
        await run(pair.a, job);
        expect(await log(contact.id)).toMatchObject({ status: 'failed', code });
      }
    });

    it('never repeats an unclear create, and logs nothing about the person', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      await connection(pair.a);
      const { contact, job } = await queued('asha@secret.example');
      zoho.onCreate = () => ({ ok: false, error: 'timeout' });
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(zoho.creates).toBe(1);
      expect(await log(contact.id)).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
      const owner = { ...pair.a.users.owner.context, userId: pair.a.users.owner.userId };
      expect((await listNeedsReview(owner, {})).items.some((i) => i.kind === 'crm' && i.contact?.id === contact.id)).toBe(true);
      expect(lines.length).toBeGreaterThan(0);
      const text = JSON.stringify([lines, await q('SELECT * FROM crm_sync_log WHERE account_id=$1', [pair.a.accountId])]);
      for (const secret of ['Secretname', 'secret.example', contact.phone.slice(1), ACCESS, REFRESH, 'zohoapis']) expect(text).not.toContain(secret);
    });

    it('renews an old token and marks the connection only when Zoho withdrew the sign-in', async () => {
      const id = await connection(pair.a, { expires: new Date(Date.now() - 1000) });
      zoho.onToken = () => reply(200, { error: 'invalid_client' });
      const { contact, job } = await queued();
      await expect(run(pair.a, job)).rejects.toMatchObject({ kind: 'unavailable' });
      expect((await connected(pair.a)).status).toBe('active');
      zoho.onToken = null;
      await run(pair.a, job);
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'created' });
      expect(zoho.refreshes).toBe(2);
      await q("UPDATE crm_connections SET token_expires_at=now() WHERE id=$1", [id]);
      zoho.onToken = () => reply(200, { error: 'invalid_code' });
      const second = await queued();
      await run(pair.a, second.job);
      expect((await connected(pair.a)).status).toBe('token_invalid');
      expect(await log(second.contact.id)).toMatchObject({ status: 'failed', code: 'reconnect_needed' });
    });

    it('sends to HubSpot and Zoho once each, and both count in the plan', async () => {
      const count = () => withTenant(pair.a.users.owner.context, (tx) => countIntegrations(tx, pair.a.accountId));
      const before = await count();
      await connection(pair.a);
      await connection(pair.a, { provider: 'hubspot' });
      expect(await count()).toBe(before + 2);
      const contact = await newContact(pair.a);
      const both = await jobs(pair.a);
      expect(both).toHaveLength(2);
      for (const job of both) await run(pair.a, job);
      expect([zoho.creates, zoho.hubCreates]).toEqual([1, 1]);
      expect((await links(contact.id)).map((l) => l.external_object)).toEqual(['contact', 'leads']);
    });
  });

  it('another workspace, an agent and a request without proof change nothing', async () => {
    const id = await connection(pair.a);
    const { contact, job } = await queued();
    zoho.onCreate = () => reply(400, {});
    await run(pair.a, job);
    const row = await log(contact.id);
    expect((await LOG(await request(pair.b, 'owner', 'GET', '/zoho/log'), ctx(P))).status).toBe(404);
    expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/zoho', { push_new_contacts: false }), ctx(P))).status).toBe(404);
    expect((await RETRY(await request(pair.b, 'owner', 'POST', `/zoho/log/${row.id}/retry`), ctx({ ...P, id: row.id }))).status).toBe(404);
    await DELETE(await request(pair.b, 'owner', 'DELETE', '/zoho'), ctx(P));
    for (const [role, options] of [['agent', {}], ['owner', { omitCsrf: true }], ['owner', { origin: 'https://evil.example' }]] as const) {
      expect((await DELETE(await request(pair.a, role, 'DELETE', '/zoho', undefined, options), ctx(P))).status).toBe(403);
      expect((await PATCH(await request(pair.a, role, 'PATCH', '/zoho', { push_new_contacts: false }, options), ctx(P))).status).toBe(403);
      expect((await CONNECT(await request(pair.a, role, 'POST', '/zoho/connect', undefined, options), ctx(P))).status).toBe(403);
    }
    expect(await q('SELECT push_new_contacts FROM crm_connections WHERE id=$1', [id])).toEqual([{ push_new_contacts: true }]);
    expect(await log(contact.id)).toEqual(row);
  });

  describe('the switch', () => {
    beforeEach(() => { vi.stubEnv('CRM_ZOHO_ENABLED', ''); });

    it('off with nothing stored: Zoho is not offered and cannot be connected', async () => {
      const { providers } = await (await LIST(await request(pair.a, 'owner', 'GET', ''))).json();
      expect(providers.map((p: { provider: string }) => p.provider)).toEqual(['hubspot']);
      expect((await CONNECT(await request(pair.a, 'owner', 'POST', '/zoho/connect'), ctx(P))).status).toBe(503);
      expect((await CALLBACK(await request(pair.a, 'owner', 'GET', '/zoho/callback'), ctx(P))).status).toBe(404);
      await newContact(pair.a);
      expect(await jobs(pair.a)).toEqual([]);
    });

    it('off with a connection: a queued job calls nobody, and an admin still sees and disconnects it', async () => {
      await connection(pair.a);
      const { job } = await queued();
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      const { providers } = await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json();
      expect(providers.find((p: { provider: string }) => p.provider === 'zoho')).toMatchObject({ available: false, connection: { status: 'active' } });
      expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/zoho'), ctx(P))).status).toBe(200);
      expect(await connected(pair.a)).toBeUndefined();
    });
  });
});
