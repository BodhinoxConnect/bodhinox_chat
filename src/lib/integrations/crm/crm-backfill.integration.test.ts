/// <reference types="vite/client" />
// left-b on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: "Send existing contacts" (no duplicates, stop and resume, limit,
// tenancy) and "Send later changes" (the trigger, only what changed, unclear outcomes), privacy and the switch. Nothing leaves this process.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as LIST } from '@/app/api/integrations/crm/route';
import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { DELETE as STOP, GET as PREVIEW, POST as START } from '@/app/api/integrations/crm/[provider]/backfill/route';
import { POST as RETRY } from '@/app/api/integrations/crm/[provider]/log/[id]/retry/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { withLeaseScope } from '@/lib/jobs/lease';
import { listNeedsReview, resolveNeedsReview } from '@/lib/needs-review/review';
import { runContactErasure } from '@/lib/privacy/contact-erasure';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { CRM_BACKFILL_PAGE } from './backfill';
import { handleCrmSyncJob } from './sync';

type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for HubSpot. */
const hub = {
  people: [] as { id: string; phone?: string }[], creates: 0, updates: [] as { id: string; properties: Record<string, string> }[],
  onUpdate: null as null | (() => Reply), onCreate: null as null | (() => Promise<unknown>),
  reset() { Object.assign(this, { people: [], creates: 0, updates: [], onUpdate: null, onCreate: null }); },
};
async function answer(url: string, init: { method?: string; body?: string }): Promise<Reply> {
  const path = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : {};
  if (path.endsWith('/contacts/search')) {
    const wanted = body.filterGroups[0].filters[0].value as string;
    return reply(200, { results: hub.people.filter((p) => p.phone === wanted).map((p) => ({ id: p.id, properties: { phone: p.phone } })) });
  }
  if (path.endsWith('/batch/read')) return reply(200, { results: [] });
  if (init.method === 'PATCH') {
    const id = path.split('/').at(-1)!;
    hub.updates.push({ id, properties: body.properties });
    return hub.onUpdate ? hub.onUpdate() : reply(200, { id });
  }
  if (path.endsWith('/contacts')) {
    const id = String(9000 + hub.creates++);
    hub.people.push({ id, phone: body.properties.phone });
    await hub.onCreate?.();
    return reply(201, { id });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const P = { provider: 'hubspot' };
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

describe.skipIf(!fixtureDatabaseUrls())('CRM backfill and later changes (real database)', { timeout: 180_000 }, () => {
  let pair: TenantPair;
  let serial = 0;

  const connection = async (t: TenantFixture, changes = false) => (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,
      token_expires_at,external_account_id,external_label,push_new_contacts,push_contact_changes)
    VALUES($1,'hubspot',$2,now() + interval '1 hour','4242','Shop portal',false,$3) RETURNING id::text AS id`,
  [t.accountId, encrypt(JSON.stringify({ access_token: 'test-access', refresh_token: 'test-refresh' })), changes]))[0].id;
  /** Contacts that were there before, written as the owner: the triggers leave that role alone. */
  const existing = async (t: TenantFixture, count: number, over: { phone?: string; email?: string } = {}) => {
    const rows: { id: string; phone: string }[] = [];
    for (let i = 0; i < count; i += 1) {
      const phone = over.phone ?? `+9197${String(Date.now() % 10_000).padStart(4, '0')}${String(++serial).padStart(4, '0')}`;
      const [{ id }] = await q<{ id: string }>("INSERT INTO contacts(account_id,user_id,name,phone,email) VALUES($1,$2,'Asha Secretname',$3,$4) RETURNING id::text AS id",
        [t.accountId, t.users.owner.userId, phone, over.email ?? null]);
      rows.push({ id, phone });
    }
    return rows;
  };
  type Job = { id: string; tenant_id: string; payload: Record<string, unknown>; dedupe_key: string; run_at: Date };
  const jobs = (t: TenantFixture, kind?: string) => q<Job>(`SELECT id::text AS id, tenant_id::text AS tenant_id, payload, dedupe_key, run_at FROM jobs
    WHERE tenant_id=$1 AND type='crm.sync' AND ($2::text IS NULL OR payload->>'kind'=$2) ORDER BY run_at, id`, [t.accountId, kind ?? null]);
  const run = (t: TenantFixture, job: Job, attempts = 1) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts, maxAttempts: 5 }), job.id);
  const ran = new Set<string>();
  /** Runs what is queued, in lane order, until nothing new is left. */
  const drain = async (t: TenantFixture, kind?: string) => {
    for (;;) {
      const job = (await jobs(t, kind)).find((j) => !ran.has(j.id));
      if (!job) return;
      ran.add(job.id);
      await run(t, job);
    }
  };
  const request = (t: TenantFixture, role: FixtureRole, method: string, path = '/hubspot/backfill', body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `/api/integrations/crm${path}`, body, options);
  const start = async (t: TenantFixture, role: FixtureRole = 'admin') => START(await request(t, role, 'POST'), ctx(P));
  const stop = async (t: TenantFixture, role: FixtureRole = 'admin') => STOP(await request(t, role, 'DELETE'), ctx(P));
  const preview = async (t: TenantFixture) => (await PREVIEW(await request(t, 'admin', 'GET'), ctx(P))).json();
  const latest = async (connectionId: string) => (await q<{ id: string; status: string; stop_code: string | null; queued: number; walked: number }>(
    'SELECT id::text AS id, status, stop_code, queued, walked FROM crm_backfill_runs WHERE connection_id=$1 ORDER BY created_at DESC LIMIT 1', [connectionId]))[0];
  const log = async (contactId: string, kind: string) => (await q<{ id: string; status: string; code: string | null }>(
    'SELECT id::text AS id, status, code FROM crm_sync_log WHERE subject_id=$1 AND kind=$2', [contactId, kind]))[0];
  const links = (connectionId: string) => q<{ contact_id: string; origin: string }>(
    'SELECT contact_id::text AS contact_id, origin FROM crm_record_links WHERE connection_id=$1', [connectionId]);

  beforeAll(async () => { pair = await createTenantPair({ label: 'leftb' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret', CRM_BACKFILL_ENABLED: 'true' }))
      vi.stubEnv(k, v);
    hub.reset();
    ran.clear();
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
    // The fixture's own contacts would be picked too.
    await q("UPDATE contacts SET phone='' WHERE account_id=ANY($1::uuid[])", [accounts]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('send existing contacts', () => {
    it('two runs add nobody twice; somebody already there is linked; a contact without a phone is left out', async () => {
      const id = await connection(pair.a);
      const [known] = await existing(pair.a, 1);
      await existing(pair.a, 5);
      const [silent] = await existing(pair.a, 1, { phone: '' });
      hub.people.push({ id: '11', phone: known.phone });
      expect(await preview(pair.a)).toMatchObject({ eligible: 6, will_send: 6, cap: 2000, run: null, fields: { core: ['first_name', 'last_name', 'phone', 'email', 'company', 'city'], custom: [] } });
      const started = await start(pair.a);
      expect(started.status).toBe(202);
      expect(started.headers.get('cache-control')).toContain('no-store');
      await drain(pair.a);
      expect(hub.creates).toBe(5);
      const linked = await links(id);
      expect(linked).toHaveLength(6);
      expect(linked.find((l) => l.contact_id === known.id)?.origin).toBe('found');
      expect(linked.some((l) => l.contact_id === silent.id)).toBe(false);
      expect(await latest(id)).toMatchObject({ status: 'done', stop_code: null, queued: 6, walked: 6 });
      expect((await preview(pair.a)).eligible).toBe(0);
      const before = (await jobs(pair.a, 'contact_push')).length;
      expect((await start(pair.a)).status).toBe(202);
      await drain(pair.a);
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(before);
      expect(hub.creates).toBe(5);
      expect(await latest(id)).toMatchObject({ status: 'done', queued: 0 });
      const audit = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.crm_backfill_start'", [pair.a.accountId]);
      expect(audit[0].metadata).toEqual({ provider: 'hubspot', cap: 2000 });
    });

    it('stops between pages and a new run continues with the rest', async () => {
      const id = await connection(pair.a);
      await existing(pair.a, 250);
      await start(pair.a);
      const [first] = await jobs(pair.a, 'backfill_page');
      await run(pair.a, first);
      ran.add(first.id);
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(CRM_BACKFILL_PAGE);
      expect((await q("SELECT 1 FROM crm_sync_log WHERE connection_id=$1 AND status='working'", [id]))).toHaveLength(CRM_BACKFILL_PAGE);
      // The next page waits behind this page's contacts.
      const queued = await jobs(pair.a);
      expect(queued.at(-1)?.payload.kind).toBe('backfill_page');
      expect((await stop(pair.a)).status).toBe(200);
      expect((await stop(pair.a)).status).toBe(404);
      const second = (await jobs(pair.a, 'backfill_page')).find((j) => !ran.has(j.id))!;
      await run(pair.a, second);
      ran.add(second.id);
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(CRM_BACKFILL_PAGE);
      expect(await latest(id)).toMatchObject({ status: 'stopped', stop_code: 'stopped_by_admin' });
      expect((await start(pair.a)).status).toBe(202);
      await drain(pair.a);
      expect(await latest(id)).toMatchObject({ status: 'done', queued: 150, walked: 150 });
      const pushes = await jobs(pair.a, 'contact_push');
      expect(pushes).toHaveLength(250);
      expect(new Set(pushes.map((j) => j.payload.subjectId)).size).toBe(250);
      expect(hub.creates).toBe(250);
    });

    it('a page that runs again after a crash queues nobody twice', async () => {
      const id = await connection(pair.a);
      await existing(pair.a, 4);
      await start(pair.a);
      const [page] = await jobs(pair.a, 'backfill_page');
      await run(pair.a, page);
      expect(await latest(id)).toMatchObject({ status: 'done', queued: 4, walked: 4 });
      await run(pair.a, page);
      // Even from the state before the page: the contacts count as tried.
      await q("UPDATE crm_backfill_runs SET status='running', cursor_contact_id=NULL, queued=0, walked=0, finished_at=NULL WHERE connection_id=$1", [id]);
      await run(pair.a, page);
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(4);
      expect(await latest(id)).toMatchObject({ status: 'done', queued: 0, walked: 0 });
    });

    it('a page that runs again after it was saved does not walk on', async () => {
      const id = await connection(pair.a);
      await existing(pair.a, 150);
      await start(pair.a);
      const [page] = await jobs(pair.a, 'backfill_page');
      await run(pair.a, page);
      await run(pair.a, page);
      expect(await latest(id)).toMatchObject({ status: 'running', queued: 100, walked: 100 });
      expect(await jobs(pair.a, 'backfill_page')).toHaveLength(2);
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(CRM_BACKFILL_PAGE);
    });

    it('contacts whose try never reached the CRM go with the next run, and nobody is added twice', async () => {
      const id = await connection(pair.a);
      const [signIn, lost, refused] = await existing(pair.a, 3);
      await start(pair.a);
      const [page] = await jobs(pair.a, 'backfill_page');
      await run(pair.a, page);
      ran.add(page.id);
      const push = async (contactId: string) => (await jobs(pair.a, 'contact_push')).find((j) => j.payload.subjectId === contactId)!;
      await q("UPDATE crm_connections SET status='token_invalid' WHERE id=$1", [id]);
      await run(pair.a, await push(signIn.id));
      await q("UPDATE crm_connections SET status='active' WHERE id=$1", [id]);
      expect(await log(signIn.id, 'contact_push')).toMatchObject({ status: 'failed', code: 'reconnect_needed' });
      await q("UPDATE crm_sync_log SET status='failed', code='rejected' WHERE subject_id=$1", [refused.id]);
      expect((await preview(pair.a)).eligible).toBe(1);
      await q('ALTER TABLE crm_sync_log DISABLE TRIGGER set_updated_at');
      try { await q("UPDATE crm_sync_log SET updated_at=now() - interval '31 minutes' WHERE subject_id=$1", [lost.id]); }
      finally { await q('ALTER TABLE crm_sync_log ENABLE TRIGGER set_updated_at'); }
      expect((await preview(pair.a)).eligible).toBe(2);
      const old = await push(lost.id);
      for (const job of await jobs(pair.a, 'contact_push')) ran.add(job.id);
      await start(pair.a);
      await drain(pair.a);
      // The first run's job was only late.
      await run(pair.a, old);
      expect(hub.creates).toBe(2);
      expect((await links(id)).map((l) => l.contact_id).sort()).toEqual([signIn.id, lost.id].sort());
      expect(await latest(id)).toMatchObject({ status: 'done', queued: 2 });
    });

    it('stops at the limit, and the next run sends the rest', async () => {
      const id = await connection(pair.a);
      await existing(pair.a, 5);
      await start(pair.a);
      await q('UPDATE crm_backfill_runs SET cap=3 WHERE connection_id=$1', [id]);
      await drain(pair.a);
      expect(await latest(id)).toMatchObject({ status: 'done', stop_code: 'cap_reached', queued: 3 });
      expect(await jobs(pair.a, 'contact_push')).toHaveLength(3);
      await start(pair.a);
      await drain(pair.a);
      expect(await latest(id)).toMatchObject({ status: 'done', stop_code: null, queued: 2 });
      expect(hub.creates).toBe(5);
    });

    it('one run at a time; one that lost its job gives way after 30 minutes', async () => {
      const id = await connection(pair.a);
      const both = await Promise.all([start(pair.a), start(pair.a)]);
      expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
      expect((await both.find((r) => r.status === 409)!.json()).code).toBe('backfill_running');
      const old = await latest(id);
      await q('ALTER TABLE crm_backfill_runs DISABLE TRIGGER set_updated_at');
      try { await q("UPDATE crm_backfill_runs SET updated_at=now() - interval '31 minutes' WHERE id=$1", [old.id]); }
      finally { await q('ALTER TABLE crm_backfill_runs ENABLE TRIGGER set_updated_at'); }
      expect((await preview(pair.a)).run).toMatchObject({ id: old.id, status: 'stopped', stop_code: 'stalled' });
      expect((await start(pair.a)).status).toBe(202);
      expect(await q('SELECT status, stop_code FROM crm_backfill_runs WHERE id=$1', [old.id])).toEqual([{ status: 'stopped', stop_code: 'stalled' }]);
      expect((await latest(id)).id).not.toBe(old.id);
    });

    it('a broken sign-in or a paused workspace stops the run without queuing anybody', async () => {
      const id = await connection(pair.a);
      await existing(pair.a, 2);
      await start(pair.a);
      const [page] = await jobs(pair.a, 'backfill_page');
      await q("UPDATE crm_connections SET status='token_invalid' WHERE id=$1", [id]);
      expect((await (await start(pair.a)).json()).code).toBe('reconnect_needed');
      await run(pair.a, page);
      expect(await latest(id)).toMatchObject({ status: 'stopped', stop_code: 'reconnect_needed', queued: 0 });
      await q("UPDATE crm_connections SET status='active' WHERE id=$1", [id]);
      await start(pair.a);
      await q('UPDATE accounts SET is_demo=true WHERE id=$1', [pair.a.accountId]);
      try { await drain(pair.a); } finally { await q('UPDATE accounts SET is_demo=false WHERE id=$1', [pair.a.accountId]); }
      expect(await latest(id)).toMatchObject({ status: 'stopped', stop_code: 'workspace_paused', queued: 0 });
      expect(await jobs(pair.a, 'contact_push')).toEqual([]);
    });

    it("never touches another workspace's contacts or run, and only an admin with the origin and CSRF proof may start or stop", async () => {
      const id = await connection(pair.a);
      const ours = await existing(pair.a, 3);
      await existing(pair.b, 3);
      await start(pair.a);
      const run1 = await latest(id);
      expect((await PREVIEW(await request(pair.b, 'admin', 'GET'), ctx(P))).status).toBe(404);
      expect((await stop(pair.b)).status).toBe(404);
      const seen = await withTenant(pair.b.users.owner.context, async (tx) => [
        (await tx.$queryRaw<unknown[]>`SELECT id FROM crm_backfill_runs`).length, await tx.$executeRaw`UPDATE crm_backfill_runs SET status='stopped'`]);
      expect(seen).toEqual([0, 0]);
      // A job of B that names A's run and connection does nothing.
      await handleCrmSyncJob(pair.b.accountId, { connectionId: id, kind: 'backfill_page', subjectId: run1.id }, { attempts: 1, maxAttempts: 5 });
      await drain(pair.a);
      const pushes = await jobs(pair.a, 'contact_push');
      expect(pushes.map((j) => j.payload.subjectId).sort()).toEqual(ours.map((c) => c.id).sort());
      expect(await jobs(pair.b)).toEqual([]);
      for (const role of ['viewer', 'agent'] as const) {
        expect((await PREVIEW(await request(pair.a, role, 'GET'), ctx(P))).status, role).toBe(403);
        expect((await start(pair.a, role)).status, role).toBe(403);
        expect((await stop(pair.a, role)).status, role).toBe(403);
        expect(await withTenant(pair.a.users[role].context, (tx) => tx.$queryRaw`SELECT id FROM crm_backfill_runs`), role).toEqual([]);
      }
      for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }])
        expect((await START(await request(pair.a, 'owner', 'POST', undefined, undefined, options), ctx(P))).status).toBe(403);
    });
  });

  describe('send later changes', () => {
    /** A contact linked by a backfill, so what was sent is remembered. */
    const linked = async (email?: string) => {
      const id = await connection(pair.a, true);
      const [contact] = await existing(pair.a, 1, { email });
      await start(pair.a);
      await drain(pair.a);
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]);
      return { id, contact };
    };
    const change = (contactId: string, set: (tx: TenantTransaction) => Promise<unknown>) => withTenant(pair.a.users.agent.context, set).then(() => contactId);
    const setEmail = (id: string, email: string | null) => change(id, (tx) => tx.$executeRaw`UPDATE contacts SET email=${email} WHERE id=${id}::uuid`);
    const state = async (contactId: string) => (await q<{ pushed_hashes: Record<string, string> | null; push_seq: number }>(
      'SELECT pushed_hashes, push_seq FROM crm_record_links WHERE contact_id=$1', [contactId]))[0];
    const direct = (connectionId: string, contactId: string) =>
      handleCrmSyncJob(pair.a.accountId, { connectionId, kind: 'contact_update', subjectId: contactId }, { attempts: 1, maxAttempts: 5 });
    const owner = () => ({ ...pair.a.users.owner.context, userId: pair.a.users.owner.userId });

    it('a change queues one job per window for a linked contact, and nothing in every other case', async () => {
      const { id, contact } = await linked('old@shop.example');
      await setEmail(contact.id, 'one@shop.example');
      const [job, ...rest] = await jobs(pair.a);
      expect(rest).toEqual([]);
      expect(job.payload).toEqual({ connectionId: id, kind: 'contact_update', subjectId: contact.id });
      expect(job.dedupe_key).toMatch(new RegExp(`^crm:${id}:contact_update:${contact.id}:\\d+$`));
      // However many more: this window and the next (or one more when the clock moved on).
      for (const n of [2, 3, 4]) await setEmail(contact.id, `n${n}@shop.example`);
      expect((await jobs(pair.a)).length).toBeLessThanOrEqual(3);
      await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]);
      await setEmail(contact.id, 'n4@shop.example');
      await change(contact.id, async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bulk_action', 'on', true)`;
        await tx.$executeRaw`UPDATE contacts SET email='bulk@shop.example' WHERE id=${contact.id}::uuid`;
      });
      const [other] = await existing(pair.a, 1);
      await setEmail(other.id, 'unlinked@shop.example');
      await q('UPDATE crm_connections SET push_contact_changes=false WHERE id=$1', [id]);
      await setEmail(contact.id, 'off@shop.example');
      expect(await jobs(pair.a)).toEqual([]);
      // A failure to queue never fails the contact.
      await q('UPDATE crm_connections SET push_contact_changes=true WHERE id=$1', [id]);
      await q(`ALTER TABLE jobs ADD CONSTRAINT leftb_no_crm CHECK (type <> 'crm.sync' OR tenant_id <> '${pair.a.accountId}') NOT VALID`);
      try { await setEmail(contact.id, 'kept@shop.example'); } finally { await q('ALTER TABLE jobs DROP CONSTRAINT leftb_no_crm'); }
      expect(await q('SELECT email FROM contacts WHERE id=$1', [contact.id])).toEqual([{ email: 'kept@shop.example' }]);
    });

    it('sends only what changed, once, and never an emptied value', async () => {
      const { id, contact } = await linked('old@shop.example');
      const before = await state(contact.id);
      expect(before).toMatchObject({ push_seq: 0, pushed_hashes: { email: expect.stringMatching(/^[0-9a-f]{16}$/) } });
      await setEmail(contact.id, 'new@shop.example');
      const [job] = await jobs(pair.a);
      await run(pair.a, job);
      expect(hub.updates).toEqual([{ id: '9000', properties: { email: 'new@shop.example' } }]);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'done', code: 'updated' });
      const after = await state(contact.id);
      expect(after.push_seq).toBe(1);
      expect(after.pushed_hashes?.email).not.toBe(before.pushed_hashes?.email);
      await run(pair.a, job);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'done', code: 'nothing_new' });
      await setEmail(contact.id, null);
      await direct(id, contact.id);
      expect(hub.updates).toHaveLength(1);
      expect(await jobs(pair.a, 'contact_push')).toEqual([]);
    });

    it('a value that goes back and forth is sent every time', async () => {
      const { id, contact } = await linked('a@shop.example');
      for (const email of ['b@shop.example', 'a@shop.example', 'b@shop.example', 'a@shop.example']) {
        await setEmail(contact.id, email);
        await direct(id, contact.id);
      }
      expect(hub.updates.map((u) => u.properties.email)).toEqual(['b@shop.example', 'a@shop.example', 'b@shop.example', 'a@shop.example']);
      expect((await state(contact.id)).push_seq).toBe(4);
    });

    it('an older link: a record that was found keeps its values, one we made gets ours once', async () => {
      const { id, contact } = await linked('a@shop.example');
      await q("UPDATE crm_record_links SET pushed_hashes=NULL, origin='found' WHERE contact_id=$1", [contact.id]);
      await direct(id, contact.id);
      expect(hub.updates).toEqual([]);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'skipped', code: 'starting_point' });
      expect((await state(contact.id)).pushed_hashes).toHaveProperty('email');
      await q("UPDATE crm_record_links SET pushed_hashes=NULL, origin='created' WHERE contact_id=$1", [contact.id]);
      await direct(id, contact.id);
      await direct(id, contact.id);
      expect(hub.updates.map((u) => u.properties)).toEqual([{ firstname: 'Asha', lastname: 'Secretname', phone: contact.phone, email: 'a@shop.example' }]);
    });

    it('a contact edited while its first push is on its way: the edit goes out as a normal change, once, and only when changes are sent', async () => {
      for (const changes of [true, false]) {
        await q('DELETE FROM crm_connections WHERE account_id=$1', [pair.a.accountId]);
        hub.reset();
        const id = await connection(pair.a, changes);
        const [contact] = await existing(pair.a, 1, { email: 'old@shop.example' });
        hub.onCreate = () => setEmail(contact.id, 'new@shop.example');
        await handleCrmSyncJob(pair.a.accountId, { connectionId: id, kind: 'contact_push', subjectId: contact.id, manual: true }, { attempts: 1, maxAttempts: 5 });
        const queued = await jobs(pair.a, 'contact_update');
        expect(queued).toHaveLength(changes ? 1 : 0);
        if (!changes) continue;
        expect(queued[0].payload).toEqual({ connectionId: id, kind: 'contact_update', subjectId: contact.id });
        expect(queued[0].dedupe_key).toMatch(new RegExp(`^crm:${id}:contact_update:${contact.id}:\\d+$`));
        await run(pair.a, queued[0]);
        expect(hub.updates.map((u) => u.properties)).toEqual([{ email: 'new@shop.example' }]);
        await q("DELETE FROM jobs WHERE tenant_id=$1 AND type='crm.sync'", [pair.a.accountId]);
        // Nothing edited: nothing queued.
        const [quiet] = await existing(pair.a, 1);
        hub.onCreate = null;
        await handleCrmSyncJob(pair.a.accountId, { connectionId: id, kind: 'contact_push', subjectId: quiet.id, manual: true }, { attempts: 1, maxAttempts: 5 });
        expect(await jobs(pair.a, 'contact_update')).toEqual([]);
      }
    });

    it('stopped between the update and remembering it: settled first, then the newer value goes out', async () => {
      const { id, contact } = await linked('a@shop.example');
      await setEmail(contact.id, 'b@shop.example');
      await direct(id, contact.id);
      const sent = await state(contact.id);
      // Back to before the update was remembered, and the contact has changed back meanwhile.
      await q("UPDATE crm_record_links SET push_seq=0, pushed_hashes=pushed_hashes || jsonb_build_object('email', 'old') WHERE contact_id=$1", [contact.id]);
      await setEmail(contact.id, 'a@shop.example');
      await direct(id, contact.id);
      expect(hub.updates).toHaveLength(1);
      expect(await state(contact.id)).toEqual(sent);
      const next = (await jobs(pair.a)).find((j) => j.dedupe_key.endsWith(':s1'))!;
      await run(pair.a, next);
      expect(hub.updates.map((u) => u.properties.email)).toEqual(['b@shop.example', 'a@shop.example']);
    });

    it('an unclear update stops the next ones until an admin decides', async () => {
      const { id, contact } = await linked('a@shop.example');
      hub.onUpdate = () => reply(500, {});
      await setEmail(contact.id, 'b@shop.example');
      const [job] = await jobs(pair.a);
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'unknown', code: 'outcome_unknown' });
      hub.onUpdate = null;
      await setEmail(contact.id, 'c@shop.example');
      await expect(direct(id, contact.id)).rejects.toBeInstanceOf(UncertainDispatchError);
      expect(hub.updates).toHaveLength(1);
      const item = (await listNeedsReview(owner(), {})).items.find((i) => i.kind === 'crm')!;
      expect(item.contact?.id).toBe(contact.id);
      await resolveNeedsReview(owner(), item.id, 'was_sent');
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'done', code: 'marked_sent' });
      // What it held is not known, so the current value goes out under the next number, without another change of the contact.
      const reviewed = (await jobs(pair.a)).find((j) => j.dedupe_key.endsWith(`:reviewed:${item.id}`))!;
      await run(pair.a, reviewed);
      await run(pair.a, (await jobs(pair.a)).find((j) => j.dedupe_key.endsWith(':s1'))!);
      expect(hub.updates.map((u) => u.properties.email)).toEqual(['b@shop.example', 'c@shop.example']);
      expect((await state(contact.id)).push_seq).toBe(2);
    });

    it('an unclear update that did arrive, while the contact changed back: the older value goes out again', async () => {
      const { contact } = await linked('a@shop.example');
      hub.onUpdate = () => reply(500, {});
      await setEmail(contact.id, 'b@shop.example');
      await expect(run(pair.a, (await jobs(pair.a))[0])).rejects.toBeInstanceOf(UncertainDispatchError);
      hub.onUpdate = null;
      await setEmail(contact.id, 'a@shop.example');
      const item = (await listNeedsReview(owner(), {})).items.find((i) => i.kind === 'crm')!;
      await resolveNeedsReview(owner(), item.id, 'was_sent');
      for (const end of [`:reviewed:${item.id}`, ':s1']) await run(pair.a, (await jobs(pair.a)).find((j) => j.dedupe_key.endsWith(end))!);
      expect(hub.updates.map((u) => u.properties.email)).toEqual(['b@shop.example', 'a@shop.example']);
    });

    it('"Try again" in the log sends an unclear update once more; a definite refusal is logged with its reason', async () => {
      const { id, contact } = await linked('a@shop.example');
      hub.onUpdate = () => reply(500, {});
      await setEmail(contact.id, 'b@shop.example');
      const [job] = await jobs(pair.a);
      await expect(run(pair.a, job)).rejects.toBeInstanceOf(UncertainDispatchError);
      await q("UPDATE jobs SET status='failed' WHERE id=$1", [job.id]);
      hub.onUpdate = null;
      const row = await log(contact.id, 'contact_update');
      expect((await RETRY(await request(pair.a, 'admin', 'POST', `/hubspot/log/${row.id}/retry`), ctx({ ...P, id: row.id }))).status).toBe(200);
      const copies = (await jobs(pair.a)).filter((j) => j.dedupe_key.startsWith('needs-review:'));
      expect(copies).toHaveLength(1);
      await run(pair.a, copies[0]);
      expect(hub.updates).toHaveLength(2);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'done', code: 'updated' });
      hub.onUpdate = () => reply(400, {});
      await setEmail(contact.id, 'c@shop.example');
      await direct(id, contact.id);
      expect(await log(contact.id, 'contact_update')).toMatchObject({ status: 'failed' });
      expect(await q("SELECT status FROM outbound_intents WHERE idempotency_key LIKE '%:contact_update:1'")).toEqual([{ status: 'failed' }]);
      expect((await state(contact.id)).push_seq).toBe(1);
    });

    it('an admin turns it on and off; Zoho without the change access is refused', async () => {
      await connection(pair.a);
      const patch = async (provider: string, on: unknown, role: FixtureRole = 'admin') =>
        PATCH(await request(pair.a, role, 'PATCH', `/${provider}`, { push_contact_changes: on }), ctx({ provider }));
      const on = await patch('hubspot', true);
      expect(on.status).toBe(200);
      expect((await on.json()).settings.backfill).toEqual({ push_contact_changes: true, changes_ready: true });
      expect((await patch('hubspot', 'yes')).status).toBe(400);
      expect((await patch('hubspot', false, 'agent')).status).toBe(403);
      expect((await (await patch('hubspot', false)).json()).settings.backfill.push_contact_changes).toBe(false);
      await q(`INSERT INTO crm_connections(account_id,provider,credentials_enc,external_account_id,external_label) VALUES($1,'zoho','test-only','in:1','Shop')`, [pair.a.accountId]);
      const refused = await patch('zoho', true);
      expect([refused.status, (await refused.json()).code]).toEqual([400, 'missing_scopes']);
      expect((await patch('zoho', false)).status).toBe(200);
    });

    it('keeps nothing about the person in jobs, logs, runs or send records, and erasing removes the link', async () => {
      const lines: unknown[] = [];
      for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
      const { id, contact } = await linked('asha@secret.example');
      await setEmail(contact.id, 'asha2@secret.example');
      for (const job of await jobs(pair.a)) await run(pair.a, job);
      hub.onUpdate = () => reply(400, { message: 'asha3@secret.example' });
      await setEmail(contact.id, 'asha3@secret.example');
      await direct(id, contact.id);
      expect(lines.length).toBeGreaterThan(0);
      const rows = [await jobs(pair.a)];
      for (const table of ['crm_sync_log', 'crm_backfill_runs', 'outbound_intents', 'crm_record_links'])
        rows.push(await q(`SELECT * FROM ${table} WHERE account_id=$1`, [pair.a.accountId]));
      const text = JSON.stringify([lines, rows]);
      for (const secret of ['Secretname', 'secret.example', contact.phone.slice(1), 'test-access']) expect(text).not.toContain(secret);
      expect(await runContactErasure(pair.a.accountId, { contactId: contact.id })).toMatchObject({ contacts: 1, crmLinks: 1 });
      expect(await links(id)).toEqual([]);
      expect(await q('SELECT 1 FROM crm_sync_log WHERE connection_id=$1', [id])).toEqual([]);
    });
  });

  it('switched off: no route, no setting, no call, no log row, and a new link remembers nothing', async () => {
    const id = await connection(pair.a, true);
    const [contact] = await existing(pair.a, 1);
    await start(pair.a);
    const [page] = await jobs(pair.a, 'backfill_page');
    vi.stubEnv('CRM_BACKFILL_ENABLED', '');
    for (const [name, response] of [['GET', await PREVIEW(await request(pair.a, 'admin', 'GET'), ctx(P))], ['POST', await start(pair.a)], ['DELETE', await stop(pair.a)]] as const)
      expect(response.status, name).toBe(404);
    const refused = await PATCH(await request(pair.a, 'admin', 'PATCH', '/hubspot', { push_contact_changes: false }), ctx(P));
    expect([refused.status, (await refused.json()).code]).toEqual([503, 'not_enabled']);
    const [entry] = (await (await LIST(await request(pair.a, 'admin', 'GET', ''))).json()).providers;
    expect(entry.connection.settings).not.toHaveProperty('backfill');
    await run(pair.a, page);
    const payload = { connectionId: id, subjectId: contact.id };
    for (const extra of [{ kind: 'contact_update' }, { kind: 'contact_push', manual: true, backfill: true }])
      await handleCrmSyncJob(pair.a.accountId, { ...payload, ...extra }, { attempts: 1, maxAttempts: 5 });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await q('SELECT 1 FROM crm_sync_log WHERE connection_id=$1', [id])).toEqual([]);
    await handleCrmSyncJob(pair.a.accountId, { ...payload, kind: 'contact_push', manual: true }, { attempts: 1, maxAttempts: 5 });
    expect(await q('SELECT origin, pushed_hashes, push_seq FROM crm_record_links WHERE contact_id=$1', [contact.id])).toEqual([{ origin: 'created', pushed_hashes: null, push_seq: 0 }]);
  });
});
