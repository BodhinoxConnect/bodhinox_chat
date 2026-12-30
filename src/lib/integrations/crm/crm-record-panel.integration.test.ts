/// <reference types="vite/client" />
// v2.1-h CRM details beside the chat on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: tenancy, roles and CSRF, masking,
// one refresh at a time, the refresh job, "Add to HubSpot", the chosen fields, privacy and the switch. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as PANEL } from '@/app/api/contacts/[id]/crm/route';
import { POST as ADD } from '@/app/api/contacts/[id]/crm/[provider]/add/route';
import { POST as REFRESH } from '@/app/api/contacts/[id]/crm/[provider]/refresh/route';
import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { GET as FIELDS } from '@/app/api/integrations/crm/[provider]/fields/route';
import { mergeContacts } from '@/lib/contacts/merge';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withLeaseScope } from '@/lib/jobs/lease';
import { buildWorkspaceExport, EXPORT_DOMAINS } from '@/lib/jobs/workspace-export';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { retryCrmLog } from './log';
import { handleCrmSyncJob } from './sync';

type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });
const PROPS = [
  { name: 'size', label: 'Shoe size', type: 'number' }, { name: 'notes', label: 'Notes <b>', type: 'string' },
  { name: 'secret_x', label: 'Secret', type: 'string', dataSensitivity: 'sensitive' }, { name: 'gone', label: 'Hidden', type: 'string', hidden: true },
];

/** The stand-in for HubSpot. */
const hub = {
  records: new Map<string, Record<string, string>>(),
  people: [] as { id: string; phone: string }[],
  reads: 0, creates: 0, busy: false,
  onRead: null as null | ((fields: string[]) => Reply),
  reset() { Object.assign(this, { records: new Map(), people: [], reads: 0, creates: 0, busy: false, onRead: null }); },
};
async function answer(url: string, init: { body?: string }): Promise<Reply> {
  const u = new URL(url), path = u.pathname;
  const body = init.body ? JSON.parse(init.body) : {};
  if (path.includes('/owners/')) return reply(200, { id: '77', firstName: 'Ravi', lastName: 'Owner' });
  if (path.endsWith('/contacts/lifecyclestage')) return reply(200, { options: [{ label: 'Sales qualified lead', value: 'salesqualifiedlead' }] });
  if (path.includes('/properties/')) return reply(200, { results: PROPS });
  if (path.endsWith('/contacts/search'))
    return reply(200, { results: hub.people.filter((p) => p.phone === body.filterGroups[0].filters[0].value).map((p) => ({ id: p.id, properties: { phone: p.phone } })) });
  if (path.endsWith('/batch/read')) return reply(200, { results: [] });
  const read = /\/contacts\/(\d+)$/.exec(path);
  if (read) {
    hub.reads += 1;
    const fields = (u.searchParams.get('properties') ?? '').split(',');
    if (hub.onRead) return hub.onRead(fields);
    const found = hub.records.get(read[1]);
    return found ? reply(200, { id: read[1], properties: found }) : reply(404, {});
  }
  if (path.endsWith('/contacts')) {
    if (hub.busy) return reply(429, {});
    hub.creates += 1;
    const id = String(5000 + hub.creates);
    hub.people.push({ id, phone: body.properties.phone });
    return reply(201, { id });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });
const ENV = { CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret' };
type Cached = { v: 1; core: Record<string, string>; extra: Record<string, string>; error: null; tried_at: null };
const cache = (core: Record<string, string>, extra: Record<string, string> = {}): Cached => ({ v: 1, core, extra, error: null, tried_at: null });

describe.skipIf(!fixtureDatabaseUrls())('CRM details beside the chat (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const connect = async (t: TenantFixture, display: { name: string; label: string }[] = []) =>
    (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,display_fields,push_new_contacts)
      VALUES($1,'hubspot',$2,now() + interval '1 hour','4242','Shop portal',$3,false) RETURNING id::text AS id`,
    [t.accountId, encrypt(JSON.stringify({ access_token: 'test-access', refresh_token: 'test-refresh' })), JSON.stringify(display)]))[0].id;
  const contact = async (t: TenantFixture, phone?: string) => {
    const number = phone ?? `+9197${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Asha Secretname',$3) RETURNING id::text AS id",
      [t.accountId, t.users.owner.userId, number]);
    return { id: row.id, phone: number };
  };
  const link = async (t: TenantFixture, connectionId: string, contactId: string, externalId = '901', cached: Cached | null = null, synced: Date | null = null) =>
    (await q<{ id: string }>(`INSERT INTO crm_record_links(account_id,connection_id,contact_id,external_object,external_id,origin,cached_fields,fields_synced_at)
      VALUES($1,$2,$3,'contact',$4,'found',$5,$6) RETURNING id::text AS id`, [t.accountId, connectionId, contactId, externalId, cached && JSON.stringify(cached), synced]))[0].id;
  const jobs = (t: TenantFixture, kind?: string) => q<{ id: string; payload: Record<string, unknown>; dedupe_key: string; max_attempts: number }>(
    `SELECT id::text AS id, payload, dedupe_key, max_attempts FROM jobs WHERE tenant_id=$1 AND type='crm.sync' AND ($2::text IS NULL OR payload->>'kind'=$2) ORDER BY created_at, id`,
    [t.accountId, kind ?? null]);
  const run = (t: TenantFixture, job: { id: string; payload: Record<string, unknown> }, attempts = 1, maxAttempts = 3) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts }), job.id);
  const refreshJob = (connectionId: string, linkId: string) => ({ id: randomUUID(), payload: { connectionId, kind: 'record_refresh', subjectId: linkId } });
  const stored = async (linkId: string) => (await q<{ cached_fields: Record<string, unknown> | null; fields_synced_at: Date | null }>(
    'SELECT cached_fields, fields_synced_at FROM crm_record_links WHERE id=$1', [linkId]))[0];
  const panel = async (t: TenantFixture, role: FixtureRole, contactId: string) =>
    PANEL(await signedRequest(t.users[role], 'GET', `/api/contacts/${contactId}/crm`), ctx({ id: contactId }));
  const post = async (route: 'refresh' | 'add', t: TenantFixture, role: FixtureRole, contactId: string, body: unknown = {}, options = {}) => {
    const request = await signedRequest(t.users[role], 'POST', `/api/contacts/${contactId}/crm/hubspot/${route}`, body, options);
    return (route === 'refresh' ? REFRESH : ADD)(request, ctx({ id: contactId, provider: 'hubspot' }));
  };

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21h' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v);
    hub.reset();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q('UPDATE account_memberships SET mask_phone_numbers=false WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('tenancy', () => {
    it("another workspace finds none of our contact's CRM details and queues nothing for it", async () => {
      const id = await connect(pair.a);
      const ours = await contact(pair.a);
      await link(pair.a, id, ours.id, '901', cache({ name: 'Secret Lead' }), new Date(0));
      await q("INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,contact_id,status,code) VALUES($1,$2,'contact_push',$3,$4,$4,'failed','rejected')",
        [pair.a.accountId, id, `contact_push:${ours.id}`, ours.id]);
      await connect(pair.b);
      expect((await panel(pair.b, 'owner', ours.id)).status).toBe(404);
      for (const route of ['refresh', 'add'] as const) expect((await post(route, pair.b, 'owner', ours.id)).status, route).toBe(404);
      expect(await jobs(pair.a)).toEqual([]);
      expect(await jobs(pair.b)).toEqual([]);
      const seen = await withTenant(pair.b.users.owner.context, (tx) => tx.$queryRaw<{ n: number }[]>`
        SELECT ((SELECT count(*) FROM crm_record_links) + (SELECT count(*) FROM crm_sync_log))::int AS n`);
      expect(seen[0].n).toBe(0);
      const own = await (await panel(pair.a, 'viewer', ours.id)).json();
      expect(own.records).toMatchObject([{ provider: 'hubspot', linked: true, name: 'Secret Lead', can_act: false }]);
    });

    it('a member below admin reads only contact_push log rows of the own workspace, and never the credentials', async () => {
      const id = await connect(pair.a);
      for (const kind of ['contact_push', 'record_refresh'])
        await q("INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,status) VALUES($1,$2,$3,$4,gen_random_uuid(),'done')",
          [pair.a.accountId, id, kind, `${kind}:${randomUUID()}`]);
      const kinds = (role: FixtureRole) => withTenant(pair.a.users[role].context, (tx) => tx.$queryRaw<{ kind: string }[]>`SELECT kind FROM crm_sync_log ORDER BY kind`);
      expect(await kinds('agent')).toEqual([{ kind: 'contact_push' }]);
      expect(await kinds('viewer')).toEqual([{ kind: 'contact_push' }]);
      expect(await kinds('admin')).toEqual([{ kind: 'contact_push' }, { kind: 'record_refresh' }]);
      expect(await withTenant(pair.b.users.agent.context, (tx) => tx.$queryRaw`SELECT kind FROM crm_sync_log`)).toEqual([]);
      await expect(withTenant(pair.a.users.agent.context, (tx) => tx.$queryRaw`SELECT credentials_enc FROM crm_connections`)).rejects.toThrow(/permission denied/);
      const body = JSON.stringify(await (await panel(pair.a, 'owner', (await contact(pair.a)).id)).json());
      for (const secret of ['test-access', 'test-refresh', 'credentials', 'api_base']) expect(body).not.toContain(secret);
    });
  });

  describe('roles, CSRF and limits', () => {
    it('a viewer reads but cannot refresh or add; both need the origin and CSRF proof', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      await link(pair.a, id, person.id);
      const other = await contact(pair.a);
      expect((await panel(pair.a, 'viewer', person.id)).status).toBe(200);
      expect((await post('refresh', pair.a, 'viewer', person.id)).status).toBe(403);
      expect((await post('add', pair.a, 'viewer', other.id)).status).toBe(403);
      for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }]) {
        expect((await post('refresh', pair.a, 'agent', person.id, {}, options)).status).toBe(403);
        expect((await post('add', pair.a, 'agent', other.id, {}, options)).status).toBe(403);
      }
      expect(await jobs(pair.a)).toEqual([]);
    });

    it('answers 429 past the limit', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      await link(pair.a, id, person.id, '901', cache({}), new Date());
      const answers: number[] = [];
      for (let i = 0; i < 31; i += 1) answers.push((await post('refresh', pair.a, 'agent', person.id)).status);
      expect(answers.slice(0, 30).every((s) => s < 300)).toBe(true);
      expect(answers[30]).toBe(429);
    });
  });

  it('masks phone numbers inside CRM values for a masked member, and not for an admin', async () => {
    const id = await connect(pair.a, [{ name: 'notes', label: 'Notes' }]);
    const person = await contact(pair.a);
    await link(pair.a, id, person.id, '901', cache({ name: 'Asha +91 98765 43210', company: 'Call 9876543210' }, { notes: 'alt +919876500000' }), new Date());
    await q("UPDATE account_memberships SET mask_phone_numbers=true WHERE account_id=$1 AND role IN ('agent','admin')", [pair.a.accountId]);
    const masked = JSON.stringify(await (await panel(pair.a, 'agent', person.id)).json());
    for (const digits of ['98765 43210', '9876543210', '919876500000']) expect(masked).not.toContain(digits);
    expect(masked).toContain('Asha');
    const full = JSON.stringify(await (await panel(pair.a, 'admin', person.id)).json());
    expect(full).toContain('+91 98765 43210');
    expect(full).toContain('+919876500000');
  });

  describe('refresh', () => {
    it('two requests at once queue one job; a fresh copy queues none; a second job soon after calls nobody', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      const linkId = await link(pair.a, id, person.id);
      const answers = await Promise.all([post('refresh', pair.a, 'agent', person.id), post('refresh', pair.a, 'admin', person.id)]);
      expect(answers.map((r) => r.status)).toEqual([202, 202]);
      const bodies = await Promise.all(answers.map((r) => r.json()));
      expect(bodies.every((b) => b.queued === true && typeof b.requested_at === 'string')).toBe(true);
      const queued = await jobs(pair.a, 'record_refresh');
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ payload: { connectionId: id, kind: 'record_refresh', subjectId: linkId }, max_attempts: 3 });
      expect(JSON.stringify(queued)).not.toMatch(/Secretname|\+91/);
      hub.records.set('901', { firstname: 'Asha', lastname: 'Rao' });
      await run(pair.a, queued[0]);
      expect(hub.reads).toBe(1);
      // A second job, such as one queued a moment earlier by somebody else: no call.
      await run(pair.a, refreshJob(id, linkId));
      expect(hub.reads).toBe(1);
      expect(await (await post('refresh', pair.a, 'agent', person.id, { auto: true })).json()).toEqual({ queued: false });
      expect(await jobs(pair.a, 'record_refresh')).toHaveLength(1);
    });

    it('stores the five rows and the chosen fields, and moves the time only after a good read', async () => {
      const id = await connect(pair.a, [{ name: 'size', label: 'Shoe size' }]);
      const person = await contact(pair.a);
      const linkId = await link(pair.a, id, person.id);
      hub.records.set('901', { firstname: 'Asha', lastname: 'Rao', hubspot_owner_id: '77', lifecyclestage: 'salesqualifiedlead', company: '<b>Shop</b>', size: '42',
        notes_last_updated: '2026-12-01T10:00:00.000Z' });
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      await post('refresh', pair.a, 'agent', person.id);
      await run(pair.a, (await jobs(pair.a, 'record_refresh'))[0]);
      const first = await stored(linkId);
      expect(first.cached_fields).toMatchObject({ v: 1, core: { name: 'Asha Rao', owner: 'Ravi Owner', stage: 'Sales qualified lead', company: '<b>Shop</b>',
        last_activity: '2026-12-01T10:00:00.000Z' }, extra: { size: '42' }, error: null });
      expect(first.fields_synced_at).not.toBeNull();
      const [record] = (await (await panel(pair.a, 'agent', person.id)).json()).records;
      expect(record).toMatchObject({ linked: true, name: 'Asha Rao', extra: [{ label: 'Shoe size', value: '42' }], url: 'https://app.hubspot.com/contacts/4242/record/0-1/901',
        error: null, stale: false, can_act: true });

      // One chosen field the CRM refuses: the five rows stay, the field is empty, and it says so.
      await q(`UPDATE crm_connections SET display_fields='[{"name":"size","label":"Shoe size"},{"name":"deleted_one","label":"Old"}]' WHERE id=$1`, [id]);
      hub.onRead = (fields) => (fields.includes('deleted_one') ? reply(400, { message: 'Asha Secretname' }) : reply(200, { properties: { firstname: 'Asha', lastname: 'Rao' } }));
      await run(pair.a, refreshJob(id, linkId));
      expect((await stored(linkId)).cached_fields).toMatchObject({ core: { name: 'Asha Rao' }, error: 'fields_refused' });

      // Gone in HubSpot: the old values stay.
      await q("UPDATE crm_record_links SET fields_synced_at=now() - interval '1 hour' WHERE id=$1", [linkId]);
      hub.onRead = () => reply(404, {});
      const before = await stored(linkId);
      await run(pair.a, refreshJob(id, linkId));
      const missing = await stored(linkId);
      expect(missing.cached_fields).toMatchObject({ core: { name: 'Asha Rao' }, error: 'record_missing' });
      expect(missing.fields_synced_at).toEqual(before.fields_synced_at);

      // Busy: tried again, and the last attempt says so without moving the time.
      hub.onRead = () => reply(429, {});
      const job = refreshJob(id, linkId);
      await expect(run(pair.a, job, 1)).rejects.toMatchObject({ kind: 'rate_limited' });
      await run(pair.a, job, 3);
      const down = await stored(linkId);
      expect(down.cached_fields).toMatchObject({ core: { name: 'Asha Rao' }, error: 'unreachable' });
      expect(down.fields_synced_at).toEqual(before.fields_synced_at);
      expect(JSON.stringify(lines)).not.toMatch(/Asha|Rao|Secretname|Shop|test-access|hubapi/);
    });

    it('v3.4-d: with fields ticked for the AI it also asks whether the number finds this record alone, and a failed question costs nothing', async () => {
      vi.stubEnv('AI_CRM_READ_ENABLED', 'true');
      const id = await connect(pair.a, [{ name: 'size', label: 'Shoe size' }]);
      const person = await contact(pair.a);
      const linkId = await link(pair.a, id, person.id);
      const digits = person.phone.slice(1);
      hub.records.set('901', { firstname: 'Asha', size: '42' });
      const searches = () => h.safeFetch.mock.calls.filter(([url]) => String(url).endsWith('/contacts/search')).length;
      const refresh = async () => {
        await q("UPDATE crm_record_links SET fields_synced_at=NULL WHERE id=$1", [linkId]);
        await run(pair.a, refreshJob(id, linkId));
        const row = await stored(linkId);
        expect(row.fields_synced_at).not.toBeNull();
        expect(row.cached_fields).toMatchObject({ extra: { size: '42' }, error: null });
        return row.cached_fields!.phone;
      };
      // Nothing ticked, or switched off: not asked.
      expect(await refresh()).toBeUndefined();
      await q(`UPDATE crm_connections SET ai_read_fields='["size"]' WHERE id=$1`, [id]);
      vi.stubEnv('AI_CRM_READ_ENABLED', '');
      expect(await refresh()).toBeUndefined();
      expect(searches()).toBe(0);
      vi.stubEnv('AI_CRM_READ_ENABLED', 'true');
      // Linked by an email address: the CRM has another number, or another person under this one.
      expect(await refresh()).toBeNull();
      hub.people.push({ id: '902', phone: person.phone });
      expect(await refresh()).toBeNull();
      // A shared number.
      hub.people.push({ id: '901', phone: person.phone });
      expect(await refresh()).toBeNull();
      hub.people.shift();
      expect(await refresh()).toBe(digits);
      // "Send later changes" wrote to a record the CRM had before: the number there may be our own.
      await q('UPDATE crm_record_links SET push_seq=1 WHERE id=$1', [linkId]);
      expect(await refresh()).toBeNull();
      await q("UPDATE crm_record_links SET origin='created' WHERE id=$1", [linkId]);
      expect(await refresh()).toBe(digits);
      h.safeFetch.mockImplementation(async (url: string, init: { body?: string }) => (url.endsWith('/contacts/search') ? reply(429, {}) : answer(url, init)));
      expect(await refresh()).toBeNull();
    });

    it('a contact erased during the call changes nothing and does not fail the job', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      const linkId = await link(pair.a, id, person.id);
      h.safeFetch.mockImplementation(async (url: string, init: { body?: string }) => {
        if (/\/contacts\/\d+$/.test(new URL(url).pathname)) {
          await q('DELETE FROM contacts WHERE id=$1', [person.id]);
          return reply(200, { properties: { firstname: 'Late' } });
        }
        return answer(url, init);
      });
      await expect(run(pair.a, refreshJob(id, linkId))).resolves.toBeUndefined();
      expect(await q('SELECT 1 FROM crm_record_links WHERE id=$1', [linkId])).toEqual([]);
    });
  });

  describe('Add to HubSpot', () => {
    it('works while "Send new contacts" is off, links a person found, and creates once however often it is pressed', async () => {
      await connect(pair.a);
      const found = await contact(pair.a);
      hub.people.push({ id: '333', phone: found.phone });
      expect((await post('add', pair.a, 'agent', found.id)).status).toBe(202);
      const audit = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.crm_contact_add' AND resource_id=$2",
        [pair.a.accountId, found.id]);
      expect(audit.map((a) => a.metadata)).toEqual([{ provider: 'hubspot' }]);
      for (const job of await jobs(pair.a, 'contact_push')) await run(pair.a, job);
      expect(hub.creates).toBe(0);
      expect(await q('SELECT external_id FROM crm_record_links WHERE contact_id=$1', [found.id])).toEqual([{ external_id: '333' }]);
      expect((await (await post('add', pair.a, 'agent', found.id)).json())).toMatchObject({ linked: true });

      const fresh = await contact(pair.a);
      const answers = await Promise.all([post('add', pair.a, 'agent', fresh.id), post('add', pair.a, 'admin', fresh.id)]);
      expect(answers.map((r) => r.status)).toEqual([202, 202]);
      const queued = (await jobs(pair.a, 'contact_push')).filter((j) => j.payload.subjectId === fresh.id);
      expect(queued).toHaveLength(1);
      // Run it twice, as after a lost lease: the outbound intent stops a second create.
      await run(pair.a, queued[0]);
      await run(pair.a, queued[0]);
      expect(hub.creates).toBe(1);
      const [record] = (await (await panel(pair.a, 'agent', fresh.id)).json()).records;
      expect(record).toMatchObject({ linked: true, push: { status: 'done' } });
    });

    it('an admin Try again on a failed add still sends while "Send new contacts" is off, and creates once', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      hub.busy = true;
      expect((await post('add', pair.a, 'agent', person.id)).status).toBe(202);
      const [added] = await jobs(pair.a, 'contact_push');
      await run(pair.a, added, 3, 3);
      const [failed] = await q<{ id: string; status: string; code: string }>('SELECT id::text AS id, status, code FROM crm_sync_log WHERE connection_id=$1 AND subject_id=$2',
        [id, person.id]);
      expect(failed).toMatchObject({ status: 'failed', code: 'rate_limited' });
      hub.busy = false;
      const admin = { accountId: pair.a.accountId, userId: pair.a.users.admin.userId, sessionId: randomUUID(), role: 'admin' as const };
      expect(await retryCrmLog(admin, 'hubspot', failed.id)).toBe(true);
      const retry = (await jobs(pair.a, 'contact_push')).filter((j) => j.dedupe_key.startsWith('crm-retry:'));
      expect(retry).toHaveLength(1);
      expect(retry[0].payload).toMatchObject({ manual: true, subjectId: person.id });
      await run(pair.a, retry[0]);
      await run(pair.a, retry[0]);
      expect(hub.creates).toBe(1);
      expect(await q('SELECT external_id FROM crm_record_links WHERE contact_id=$1', [person.id])).toEqual([{ external_id: '5001' }]);
    });

    it('an unclear earlier try answers 409 and queues nothing; so does a contact without a phone', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      await q("INSERT INTO crm_sync_log(account_id,connection_id,kind,dedupe_key,subject_id,contact_id,status,code) VALUES($1,$2,'contact_push',$3,$4,$4,'unknown','outcome_unknown')",
        [pair.a.accountId, id, `contact_push:${person.id}`, person.id]);
      const unclear = await post('add', pair.a, 'agent', person.id);
      expect(unclear.status).toBe(409);
      expect((await unclear.json()).code).toBe('needs_review');
      const [record] = (await (await panel(pair.a, 'agent', person.id)).json()).records;
      expect(record.push).toMatchObject({ status: 'unknown' });
      const none = await contact(pair.a, '');
      const noPhone = await post('add', pair.a, 'agent', none.id);
      expect(noPhone.status).toBe(409);
      expect((await noPhone.json()).code).toBe('no_phone');
      expect(await jobs(pair.a)).toEqual([]);
    });
  });

  describe('chosen fields', () => {
    const save = async (role: FixtureRole, display_fields: unknown) =>
      PATCH(await signedRequest(pair.a.users[role], 'PATCH', '/api/integrations/crm/hubspot', { display_fields }), ctx({ provider: 'hubspot' }));

    it('only an admin chooses; at most 8, no duplicates, only what HubSpot lists, with its own labels', async () => {
      const id = await connect(pair.a);
      const listed = await (await FIELDS(await signedRequest(pair.a.users.admin, 'GET', '/api/integrations/crm/hubspot/fields?for=display'), ctx({ provider: 'hubspot' }))).json();
      expect(listed.fields.map((f: { name: string }) => f.name).sort()).toEqual(['notes', 'size']);
      expect((await save('agent', ['size'])).status).toBe(403);
      expect(await withTenant(pair.a.users.agent.context, (tx) => tx.$executeRaw`UPDATE crm_connections SET display_fields='[]'`)).toBe(0);
      for (const bad of [Array.from({ length: 9 }, (_, i) => `f${i}`), ['size', 'size'], ['secret_x'], ['gone'], [{ name: 'size', label: 'Mine' }], 'size'])
        expect((await save('admin', bad)).status, JSON.stringify(bad)).toBe(400);
      const ok = await save('admin', ['notes', 'size']);
      expect(ok.status).toBe(200);
      const fields = [{ name: 'notes', label: 'Notes <b>' }, { name: 'size', label: 'Shoe size' }];
      expect((await ok.json()).settings.display_fields).toEqual(fields);
      expect(await q('SELECT display_fields FROM crm_connections WHERE id=$1', [id])).toEqual([{ display_fields: fields }]);
    });
  });

  describe('privacy', () => {
    it('erasing the contact and disconnecting both remove the links and stored fields', async () => {
      const id = await connect(pair.a);
      const erased = await contact(pair.a);
      await link(pair.a, id, erased.id, '901', cache({ name: 'Gone Soon' }), new Date());
      expect(await runContactErasure(pair.a.accountId, { contactId: erased.id })).toMatchObject({ crmLinks: 1 });
      expect(await q("SELECT 1 FROM crm_record_links WHERE cached_fields::text LIKE '%Gone Soon%'")).toEqual([]);
      const kept = await contact(pair.a);
      await link(pair.a, id, kept.id, '902', cache({ name: 'Stays' }), new Date());
      await q('DELETE FROM crm_connections WHERE id=$1', [id]);
      expect(await q('SELECT 1 FROM crm_record_links WHERE account_id=$1', [pair.a.accountId])).toEqual([]);
    });

    it('merging two linked contacts leaves one readable record', async () => {
      const id = await connect(pair.a);
      const [keep, gone] = [await contact(pair.a), await contact(pair.a, '')];
      await link(pair.a, id, keep.id, '901', cache({ name: 'Kept' }), new Date());
      await link(pair.a, id, gone.id, '902', cache({ name: 'Merged' }), new Date());
      await mergeContacts({ accountId: pair.a.accountId, userId: pair.a.users.admin.userId, role: 'admin' }, keep.id, gone.id);
      const { records } = await (await panel(pair.a, 'agent', keep.id)).json();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ linked: true, name: 'Kept' });
    });

    it('the workspace export holds the links and no connection, and adds no file while there are none', async () => {
      const tables: string[] = EXPORT_DOMAINS.map((d) => d.table);
      expect(tables).toContain('crm_record_links');
      expect(tables).not.toContain('crm_connections');
      const sink = { write: async () => undefined, finish: async () => 0, abort: async () => undefined };
      expect(await buildWorkspaceExport(pair.a.accountId, randomUUID(), sink)).not.toHaveProperty('crm_record_links');
      const id = await connect(pair.a);
      await link(pair.a, id, (await contact(pair.a)).id, '903', cache({ name: 'Exported' }), new Date());
      expect(await buildWorkspaceExport(pair.a.accountId, randomUUID(), sink)).toMatchObject({ crm_record_links: 1 });
      expect(await buildWorkspaceExport(pair.b.accountId, randomUUID(), sink)).not.toHaveProperty('crm_record_links');
    });
  });

  describe('the switch', () => {
    it('off with a stored connection: an empty list, 404 on both actions, and a queued refresh calls nobody', async () => {
      const id = await connect(pair.a);
      const person = await contact(pair.a);
      const linkId = await link(pair.a, id, person.id, '901', cache({ name: 'Hidden' }), null);
      vi.stubEnv('CRM_HUBSPOT_ENABLED', 'false');
      expect(await (await panel(pair.a, 'owner', person.id)).json()).toEqual({ records: [] });
      for (const route of ['refresh', 'add'] as const) expect((await post(route, pair.a, 'owner', person.id)).status, route).toBe(404);
      await run(pair.a, refreshJob(id, linkId));
      expect(h.safeFetch).not.toHaveBeenCalled();
      expect(await jobs(pair.a)).toEqual([]);
    });
  });
});
