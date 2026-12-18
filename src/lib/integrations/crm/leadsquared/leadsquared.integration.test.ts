/// <reference types="vite/client" />
// v2.1-g LeadSquared on a real PostgreSQL, with a stand-in for LeadSquared behind safeFetch: connecting with keys, tenancy, replacing keys, one
// create at most, unclear outcomes, refused keys and the switch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { DELETE, PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { GET as PANEL } from '@/app/api/contacts/[id]/crm/route';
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

const ACCESS = `access-${randomUUID()}`, SECRET = `secret-${randomUUID()}`;
const HOST = 'api-in21.leadsquared.com', OTHER_HOST = 'api-us11.leadsquared.com';
const KEYS = { host: HOST, access_key: ACCESS, secret_key: SECRET };
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for LeadSquared. `refused` holds the access keys it no longer accepts. */
const lsq = {
  leads: [] as { id: string; phone?: string; email?: string }[],
  org: '4242', creates: 0, refused: new Set<string>(), used: [] as string[], onCreate: null as null | (() => Reply),
  /** The API host UserByAccessKey.Get names, or null when it names none. */
  named: HOST as string | null,
  reset() { Object.assign(this, { leads: [], org: '4242', creates: 0, refused: new Set(), used: [], onCreate: null, named: HOST }); },
};
async function answer(raw: string, init: { headers: Record<string, string>; body?: string }): Promise<Reply> {
  const url = new URL(raw), path = url.pathname;
  if (url.hostname !== HOST && url.hostname !== OTHER_HOST) throw new Error('unexpected host');
  const key = init.headers['x-LSQ-AccessKey'];
  if (`${raw}${init.body ?? ''}`.includes(key)) throw new Error('key outside the headers');
  lsq.used.push(key);
  if (lsq.refused.has(key)) return reply(401, {});
  if (path.endsWith('/UserByAccessKey.Get')) return reply(200, { OrgId: lsq.org, OrgDisplayName: 'Asha Homes', ...(lsq.named ? { LSQCommonServiceURLs: { api: lsq.named } } : {}) });
  const row = (l: (typeof lsq.leads)[number]) => ({ ProspectID: l.id, Phone: l.phone ?? null, Mobile: null, EmailAddress: l.email ?? null, CreatedOn: '2026-01-01 00:00:00.000' });
  if (path.endsWith('/RetrieveLeadByPhoneNumber')) return reply(200, lsq.leads.filter((l) => l.phone?.replace(/\D/g, '').endsWith(url.searchParams.get('phone')!)).slice(0, 1).map(row));
  if (path.endsWith('/Leads.Get')) return reply(200, lsq.leads.filter((l) => l.email === JSON.parse(init.body!).Parameter.LookupValue).map(row));
  if (path.endsWith('/Lead.Create')) {
    lsq.creates += 1;
    if (lsq.onCreate) return lsq.onCreate();
    const id = randomUUID();
    const value = (name: string) => (JSON.parse(init.body!) as { Attribute: string; Value: string }[]).find((a) => a.Attribute === name)?.Value;
    lsq.leads.push({ id, phone: value('Phone'), email: value('EmailAddress') });
    return reply(200, { Status: 'Success', Message: { Id: id } });
  }
  throw new Error('unexpected call');
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'leadsquared' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

describe.skipIf(!fixtureDatabaseUrls())('LeadSquared connection (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const connect = async (t: TenantFixture, over: object = {}, role: FixtureRole = 'admin', options = {}) =>
    CONNECT(await request(t, role, 'POST', '/leadsquared/connect', { ...KEYS, ...over }, options), ctx(P));
  const stored = async (t: TenantFixture) => (await q<{ id: string; status: string; credentials_enc: string; last_error_code: string | null; external_account_id: string; api_base: string }>(
    "SELECT id::text AS id, status, credentials_enc, last_error_code, external_account_id, api_base FROM crm_connections WHERE account_id=$1 AND provider='leadsquared'", [t.accountId]))[0];
  const connected = async (t: TenantFixture, over: object = {}) => {
    expect((await connect(t, over)).status).toBe(200);
    lsq.used = [];
    h.safeFetch.mockClear();
    return stored(t);
  };
  const newContact = async (t: TenantFixture, email: string | null = null) => {
    const phone = `+9197${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await withTenant(t.users.agent.context, (tx) => tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id, user_id, name, phone, email)
      VALUES(${t.accountId}::uuid, ${t.users.owner.userId}::uuid, 'Asha Secretname', ${phone}, ${email}) RETURNING id::text AS id`);
    return { id: row.id, phone };
  };
  type Job = { id: string; payload: Record<string, unknown> };
  const jobs = (t: TenantFixture) => q<Job>("SELECT id::text AS id, payload FROM jobs WHERE tenant_id=$1 AND type='crm.sync' ORDER BY created_at, id", [t.accountId]);
  const run = (t: TenantFixture, job: Job) => withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
  const queued = async (t: TenantFixture, email: string | null = null) => {
    const contact = await newContact(t, email);
    return { contact, job: (await jobs(t)).find((j) => j.payload.subjectId === contact.id)! };
  };
  const log = async (contactId: string) => (await q<{ id: string; status: string; code: string | null }>('SELECT id::text AS id, status, code FROM crm_sync_log WHERE subject_id=$1', [contactId]))[0];
  const links = (contactId: string) => q<{ external_id: string; origin: string }>('SELECT external_id, origin FROM crm_record_links WHERE contact_id=$1', [contactId]);
  const intents = (t: TenantFixture, contactId: string) =>
    q<{ status: string }>("SELECT status FROM outbound_intents WHERE account_id=$1 AND idempotency_key LIKE $2", [t.accountId, `%:crm:%:${contactId}:contact_push`]);
  /** Collects everything written to the console until the test ends. */
  const captureConsole = () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
    return lines;
  };
  const expectNothingPrivate = (lines: unknown[], thrown: unknown[], phones: string[]) => {
    const text = JSON.stringify([lines, thrown.map((e) => (e instanceof Error ? `${e.name}:${e.message}:${e.stack}` : String(e)))]);
    for (const secret of ['Secretname', 'secret.example', ACCESS, SECRET, HOST, ...phones.map((p) => p.slice(1))]) expect(text).not.toContain(secret);
  };
  const retry = async (t: TenantFixture, id: string) => RETRY(await request(t, 'admin', 'POST', `/leadsquared/log/${id}/retry`), ctx({ ...P, id }));

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21g' }); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('CRM_LEADSQUARED_ENABLED', 'true');
    lsq.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('connecting with keys', () => {
    it('stores nothing when the keys are refused, and says why without repeating them', async () => {
      lsq.refused.add(ACCESS);
      const refused = await connect(pair.a);
      expect(refused.status).toBe(400);
      const text = await refused.text();
      expect(JSON.parse(text).code).toBe('invalid_keys');
      for (const secret of [ACCESS, SECRET]) expect(text).not.toContain(secret);
      expect(await (await connect(pair.a, { host: 'evil.test' })).json()).toMatchObject({ code: 'invalid_host' });
      expect((await connect(pair.a, { host: 'x'.repeat(5000) })).status).toBe(400);
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
      expect(await stored(pair.a)).toBeUndefined();
    });

    it('stores good keys encrypted and shows them to nobody', async () => {
      const response = await connect(pair.a);
      expect(await response.json()).toEqual({ connected: true });
      const row = await stored(pair.a);
      expect(row).toMatchObject({ status: 'active', external_account_id: '4242', api_base: `https://${HOST}` });
      expect(row.credentials_enc).not.toContain(SECRET);
      expect(JSON.parse(decrypt(row.credentials_enc))).toEqual({ accessKey: ACCESS, secretKey: SECRET, activityCode: '' });
      for (const role of ['viewer', 'agent', 'admin', 'owner'] as const) {
        const text = await (await LIST(await request(pair.a, role, 'GET', ''))).text();
        for (const secret of [ACCESS, SECRET, row.credentials_enc]) expect(text).not.toContain(secret);
        expect(JSON.parse(text).providers).toMatchObject([{ provider: 'leadsquared', available: true, connection: { status: 'active' } }]);
      }
      const audit = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.crm_connect'", [pair.a.accountId]);
      expect(audit.map((a) => a.metadata)).toEqual([{ provider: 'leadsquared' }]);
    });

    it('refuses an agent and a request without the CSRF or origin proof before any call', async () => {
      for (const role of ['viewer', 'agent'] as const) expect((await connect(pair.a, {}, role)).status).toBe(403);
      expect((await connect(pair.a, {}, 'owner', { omitCsrf: true })).status).toBe(403);
      expect((await connect(pair.a, {}, 'owner', { origin: 'https://evil.example' })).status).toBe(403);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await stored(pair.a)).toBeUndefined();
    });

    it('has no sign-in to come back from: the callback is not found, even for a signed-in admin', async () => {
      await connected(pair.a);
      const response = await CALLBACK(await request(pair.a, 'admin', 'GET', '/leadsquared/callback?code=abc&state=x'), ctx(P));
      expect(response.status).toBe(404);
      expect(h.safeFetch).not.toHaveBeenCalled();
    });
  });

  describe('tenancy', () => {
    it('another workspace sees, changes, retries and disconnects nothing of ours, and its job uses its own keys', async () => {
      const ours = await connected(pair.a);
      const { contact, job } = await queued(pair.a);
      lsq.onCreate = () => reply(400, {});
      await run(pair.a, job);
      const row = await log(contact.id);
      expect(row).toMatchObject({ status: 'failed', code: 'invalid_value' });
      const other = `access-${randomUUID()}`;
      lsq.onCreate = null;
      await connected(pair.b, { access_key: other });
      expect(await stored(pair.a)).toEqual(ours);
      await run(pair.b, (await queued(pair.b)).job);
      expect(new Set(lsq.used)).toEqual(new Set([other]));
      // B's job payload with A's connection finds nothing.
      lsq.used = [];
      await run(pair.b, job);
      expect(lsq.used).toEqual([]);
      expect((await retry(pair.b, row.id)).status).toBe(404);
      expect((await (await LOG(await request(pair.b, 'owner', 'GET', '/leadsquared/log'), ctx(P))).json()).total).toBe(1);
      expect((await PATCH(await request(pair.b, 'owner', 'PATCH', '/leadsquared', { push_new_contacts: false }), ctx(P))).status).toBe(200);
      expect((await DELETE(await request(pair.b, 'owner', 'DELETE', '/leadsquared'), ctx(P))).status).toBe(200);
      expect(await stored(pair.a)).toEqual(ours);
      expect(await log(contact.id)).toEqual(row);
      expect(await q('SELECT push_new_contacts FROM crm_connections WHERE id=$1', [ours.id])).toEqual([{ push_new_contacts: true }]);
    });

    it('the app role cannot read the stored keys', async () => {
      await connected(pair.a);
      await expect(withTenant(pair.a.users.owner.context, (tx) => tx.$queryRaw`SELECT credentials_enc FROM crm_connections`, getPrisma())).rejects.toThrow(/permission denied/);
    });
  });

  it('replacing keys keeps the row, the links and the plan slot for the same account, and clears the links for another', async () => {
    const t = pair.a, plan = `v21g_${randomUUID().slice(0, 8)}`;
    const count = () => withTenant(t.users.owner.context, (tx) => countIntegrations(tx, t.accountId));
    const first = await connected(t);
    const { contact, job } = await queued(t);
    await run(t, job);
    const used = await count();
    const saved = await q<{ plan_id: string }>('SELECT plan_id FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'CRM test','{}',$2)", [plan, JSON.stringify({ integrations: used })]);
    try {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
      await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [t.accountId, plan]);
      await q("UPDATE crm_connections SET status='token_invalid', last_error_code='api_unauthorized' WHERE id=$1", [first.id]);
      const same = await connected(t, { secret_key: `secret-${randomUUID()}` });
      expect(same).toMatchObject({ id: first.id, status: 'active', last_error_code: null });
      expect(same.credentials_enc).not.toBe(first.credentials_enc);
      expect(await links(contact.id)).toHaveLength(1);
      expect(await count()).toBe(used);
      lsq.org = '777';
      expect((await connected(t)).id).not.toBe(first.id);
      expect(await links(contact.id)).toEqual([]);
      expect(await log(contact.id)).toBeUndefined();
      expect(await count()).toBe(used);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [t.accountId]);
      for (const row of saved) await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active')", [t.accountId, row.plan_id]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });

  it('the same organisation reached through another host, with no API address named, keeps its row and links', async () => {
    const t = pair.a;
    lsq.named = null;
    const first = await connected(t, { host: OTHER_HOST });
    expect(first).toMatchObject({ external_account_id: '4242', api_base: `https://${OTHER_HOST}` });
    const { contact, job } = await queued(t);
    await run(t, job);
    expect(await links(contact.id)).toHaveLength(1);
    await q("UPDATE crm_connections SET status='token_invalid', last_error_code='api_unauthorized' WHERE id=$1", [first.id]);
    const again = await connected(t, { host: HOST });
    expect(again).toMatchObject({ id: first.id, status: 'active', external_account_id: '4242', api_base: `https://${HOST}` });
    expect(await links(contact.id)).toHaveLength(1);
    expect(await log(contact.id)).toMatchObject({ status: 'done' });
  });

  describe('sending a contact', () => {
    it('links a lead found by phone and creates nothing', async () => {
      await connected(pair.a);
      const { contact, job } = await queued(pair.a);
      const id = randomUUID();
      lsq.leads.push({ id, phone: contact.phone });
      await run(pair.a, job);
      expect(await links(contact.id)).toEqual([{ external_id: id, origin: 'found' }]);
      expect(lsq.creates).toBe(0);
      // The panel links to the lead at the workspace's own region, read through the worker; the API address itself is not shown.
      const panel = await PANEL(await signedRequest(pair.a.users.agent, 'GET', `/api/contacts/${contact.id}/crm`), ctx({ id: contact.id }));
      const text = await panel.text();
      expect(JSON.parse(text).records).toMatchObject([{ provider: 'leadsquared', linked: true, url: `https://in21.leadsquared.com/LeadManagement/LeadDetails?LeadID=${id}` }]);
      expect(text).not.toContain(HOST);
    });

    // Without its country code the number may be somebody in another country (phoneMatch): an admin decides.
    it('links nobody and adds nobody for a lead whose number has no country code', async () => {
      await connected(pair.a);
      const { contact, job } = await queued(pair.a);
      lsq.leads.push({ id: randomUUID(), phone: contact.phone.slice(3) });
      await run(pair.a, job);
      expect(await links(contact.id)).toEqual([]);
      expect(await log(contact.id)).toMatchObject({ status: 'skipped', code: 'possible_match' });
      expect(lsq.creates).toBe(0);
    });

    it('creates once, however often the job runs, and logs nothing about the person or the keys', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      await connected(pair.a);
      const { contact, job } = await queued(pair.a, 'asha@secret.example');
      await run(pair.a, job);
      await run(pair.a, job);
      expect(lsq.creates).toBe(1);
      expect(await links(contact.id)).toEqual([{ external_id: lsq.leads[0].id, origin: 'created' }]);
      expect(await log(contact.id)).toMatchObject({ status: 'done' });
      // The record link uses the region's web host; the API address itself never reaches the browser.
      const page = await (await LOG(await request(pair.a, 'admin', 'GET', '/leadsquared/log'), ctx(P))).text();
      expect(JSON.parse(page).items[0].record_url).toBe(`https://in21.leadsquared.com/LeadManagement/LeadDetails?LeadID=${lsq.leads[0].id}`);
      expect(page).not.toContain(HOST);
      lsq.onCreate = () => reply(500, { Status: 'Error', ExceptionType: 'MXMandatoryAttributeMissingException', ExceptionMessage: 'asha2@secret.example' });
      const missing = await queued(pair.a, 'asha2@secret.example');
      await run(pair.a, missing.job);
      expect(await log(missing.contact.id)).toMatchObject({ status: 'failed', code: 'missing_required_field' });
      expect(lines.length).toBeGreaterThan(0);
      const text = JSON.stringify([lines, await jobs(pair.a), await q('SELECT * FROM crm_sync_log WHERE account_id=$1', [pair.a.accountId])]);
      for (const secret of ['Secretname', 'secret.example', ACCESS, SECRET, HOST, contact.phone.slice(1), missing.contact.phone.slice(1)]) expect(text).not.toContain(secret);
    });

    it('links by email when LeadSquared says the lead exists already', async () => {
      await connected(pair.a);
      const { contact, job } = await queued(pair.a, 'late@shop.example');
      const id = randomUUID();
      lsq.onCreate = () => { lsq.leads.push({ id, email: 'late@shop.example' }); return reply(500, { Status: 'Error', ExceptionType: 'MXDuplicateEntryException' }); };
      await run(pair.a, job);
      expect(await links(contact.id)).toEqual([{ external_id: id, origin: 'found' }]);
    });

    it.each([['a timeout', { ok: false, error: 'timeout' } as Reply], ['an error we do not know', reply(500, { Status: 'Error', ExceptionType: 'MXOther' })]])(
      '%s on create waits under Needs review, is never repeated, and Try again looks the person up first', async (_name, unclear) => {
        const lines = captureConsole(), thrown: unknown[] = [];
        await connected(pair.a);
        const { contact, job } = await queued(pair.a, 'asha@secret.example');
        const id = randomUUID();
        lsq.onCreate = () => { lsq.leads.push({ id, phone: contact.phone }); return unclear; };
        for (let i = 0; i < 2; i += 1) {
          const error = await run(pair.a, job).then(() => null, (e: unknown) => e);
          expect(error).toBeInstanceOf(UncertainDispatchError);
          thrown.push(error);
        }
        expect(lsq.creates).toBe(1);
        const row = await log(contact.id);
        expect(row).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
        expect(await intents(pair.a, contact.id)).toEqual([{ status: 'unknown' }]);
        expectNothingPrivate(lines, thrown, [contact.phone]);
        const owner = { ...pair.a.users.owner.context, userId: pair.a.users.owner.userId };
        expect((await listNeedsReview(owner, {})).items.some((i) => i.kind === 'crm' && i.contact?.id === contact.id)).toBe(true);
        await q("UPDATE jobs SET status='failed' WHERE id=$1", [job.id]);
        expect((await retry(pair.a, row.id)).status).toBe(200);
        await run(pair.a, (await jobs(pair.a)).find((j) => j.id !== job.id)!);
        expect(lsq.creates).toBe(1);
        expect(await links(contact.id)).toEqual([{ external_id: id, origin: 'found' }]);
      });
  });

  describe('refused keys', () => {
    it('mark the connection and tell each admin once', async () => {
      const lines = captureConsole();
      const { id } = await connected(pair.a);
      const waiting = [await queued(pair.a, 'asha@secret.example'), await queued(pair.a)];
      lsq.refused.add(ACCESS);
      for (const { job } of waiting) await run(pair.a, job);
      expectNothingPrivate(lines, [], waiting.map((w) => w.contact.phone));
      // One call: keys cannot be renewed, so the refusal is final at once.
      expect(h.safeFetch).toHaveBeenCalledTimes(1);
      expect(await stored(pair.a)).toMatchObject({ status: 'token_invalid', last_error_code: 'api_unauthorized' });
      for (const { contact } of waiting) expect(await log(contact.id)).toMatchObject({ status: 'failed', code: 'reconnect_needed' });
      const alerts = await q<{ user_id: string }>('SELECT user_id::text AS user_id FROM notifications WHERE account_id=$1 AND dedupe_key LIKE $2', [pair.a.accountId, `%crm-auth:${id}:%`]);
      expect(alerts.map((a) => a.user_id).sort()).toEqual([pair.a.users.admin.userId, pair.a.users.owner.userId].sort());
    });

    it('a late refusal never spoils keys that were just replaced', async () => {
      const { id } = await connected(pair.a);
      const { contact, job } = await queued(pair.a);
      const next = `access-${randomUUID()}`;
      const fresh = encrypt(JSON.stringify({ accessKey: next, secretKey: SECRET, activityCode: '' }));
      lsq.refused.add(ACCESS);
      h.safeFetch.mockImplementationOnce(async (url: string, init: { headers: Record<string, string> }) => {
        await q('UPDATE crm_connections SET credentials_enc=$2 WHERE id=$1', [id, fresh]);
        return answer(url, init);
      });
      await run(pair.a, job);
      expect(await stored(pair.a)).toMatchObject({ status: 'active', credentials_enc: fresh, last_error_code: null });
      expect(await log(contact.id)).toMatchObject({ status: 'done', code: 'created' });
      expect(lsq.used[0]).toBe(ACCESS);
      expect(new Set(lsq.used.slice(1))).toEqual(new Set([next]));
    });
  });

  describe('the switch', () => {
    it('off with nothing stored: not offered, connect refused without a call, and contacts queue nothing', async () => {
      vi.stubEnv('CRM_LEADSQUARED_ENABLED', '');
      expect((await LIST(await request(pair.a, 'owner', 'GET', ''))).status).toBe(404);
      expect((await connect(pair.a)).status).toBe(503);
      await newContact(pair.a);
      expect(await jobs(pair.a)).toEqual([]);
      expect(h.safeFetch).not.toHaveBeenCalled();
    });

    it('off with a connection: a queued job calls nobody, and an admin still sees and disconnects it', async () => {
      await connected(pair.a);
      const { job } = await queued(pair.a);
      vi.stubEnv('CRM_LEADSQUARED_ENABLED', 'TRUE');
      await run(pair.a, job);
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect((await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json()).providers).toMatchObject([{ provider: 'leadsquared', available: false }]);
      expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/leadsquared'), ctx(P))).status).toBe(200);
      expect(await stored(pair.a)).toBeUndefined();
    });
  });
});
