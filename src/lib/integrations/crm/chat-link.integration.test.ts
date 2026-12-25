/// <reference types="vite/client" />
// v2.1-k the "Bodhinox chat" link field on a real PostgreSQL, with a stand-in for HubSpot behind safeFetch: the column grant and its policy,
// field checks, the job queued with the new link only, one write at most, the switch and tenancy. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { PATCH } from '@/app/api/integrations/crm/[provider]/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { withLeaseScope } from '@/lib/jobs/lease';
import { encrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { handleCrmSyncJob } from './sync';

type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });
const hub = { people: [] as { id: string; phone: string }[], patches: [] as { id: string; body: unknown }[] };
async function answer(url: string, init: { method?: string; body?: string }): Promise<Reply> {
  const path = new URL(url).pathname;
  const body = init.body ? JSON.parse(init.body) : {};
  if (path.endsWith('/contacts/search')) {
    const wanted = body.filterGroups[0].filters[0].value as string;
    return reply(200, { results: hub.people.filter((p) => p.phone === wanted).map((p) => ({ id: p.id, properties: { phone: p.phone } })) });
  }
  if (path.includes('/properties/')) return reply(200, { results: [
    { name: 'size', label: 'Size', type: 'number' }, { name: 'bodhinox_chat', label: 'Bodhinox chat', type: 'string' },
    { name: 'notes_text', label: 'Notes', type: 'string' }, { name: 'phone', label: 'Phone', type: 'string' }] });
  const patched = /\/contacts\/(\d+)$/.exec(path);
  if (patched && init.method === 'PATCH') {
    hub.patches.push({ id: patched[1], body });
    return reply(200, { id: patched[1], properties: body.properties });
  }
  return reply(500, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const ctx = { params: Promise.resolve({ provider: 'hubspot' }) };

describe.skipIf(!fixtureDatabaseUrls())('CRM chat-link field (real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let serial = 0;
  const connection = async (t: TenantFixture, field: string | null = null) =>
    (await q<{ id: string }>(`INSERT INTO crm_connections(account_id,provider,credentials_enc,token_expires_at,external_account_id,external_label,connected_by,chat_link_field)
      VALUES($1,'hubspot',$2,$3,'4242','Shop portal',$4,$5) RETURNING id::text AS id`,
    [t.accountId, encrypt(JSON.stringify({ access_token: `test-${randomUUID()}`, refresh_token: 'r' })), new Date(Date.now() + 1_800_000),
      t.users.owner.userId, field]))[0].id;
  const newContact = async (t: TenantFixture) => {
    const phone = `+9197${String(Date.now() % 100_000).padStart(5, '0')}${String(++serial).padStart(3, '0')}`;
    const [row] = await withTenant(t.users.agent.context, (tx) => tx.$queryRaw<{ id: string }[]>`INSERT INTO contacts(account_id, user_id, name, phone)
      VALUES(${t.accountId}::uuid, ${t.users.owner.userId}::uuid, 'Asha Secretname', ${phone}) RETURNING id::text AS id`);
    return { id: row.id, phone };
  };
  type Job = { id: string; payload: Record<string, unknown>; dedupe_key: string };
  const jobs = (t: TenantFixture, kind: string) => q<Job>(
    "SELECT id::text AS id, payload, dedupe_key FROM jobs WHERE tenant_id=$1 AND type='crm.sync' AND payload->>'kind'=$2 ORDER BY created_at, id", [t.accountId, kind]);
  const run = (t: TenantFixture, job: Job) =>
    withLeaseScope(() => undefined, () => handleCrmSyncJob(t.accountId, job.payload, { attempts: 1, maxAttempts: 5 }), job.id);
  const log = async (contactId: string, kind: string) => (await q<{ status: string; code: string | null; external_id: string | null }>(
    'SELECT status, code, external_id FROM crm_sync_log WHERE subject_id=$1 AND kind=$2', [contactId, kind]))[0];
  /** A new contact, sent and linked to the HubSpot person with its number. */
  const pushed = async (t: TenantFixture, externalId: string) => {
    const contact = await newContact(t);
    hub.people.push({ id: externalId, phone: contact.phone });
    await run(t, (await jobs(t, 'contact_push')).find((j) => j.payload.subjectId === contact.id)!);
    return contact;
  };
  const save = async (t: TenantFixture, body: unknown, role: 'admin' | 'agent' = 'admin') =>
    PATCH(await signedRequest(t.users[role], 'PATCH', '/api/integrations/crm/hubspot', body), ctx);

  beforeAll(async () => { pair = await createTenantPair({ label: 'v21k' }); }, 120_000);
  beforeEach(async () => {
    for (const [k, v] of Object.entries({ CRM_HUBSPOT_ENABLED: 'true', CRM_HUBSPOT_CLIENT_ID: 'cid', CRM_HUBSPOT_CLIENT_SECRET: 'test-only-secret',
      CRM_HUBSPOT_REDIRECT_URI: '', APP_URL: 'https://app.test' })) vi.stubEnv(k, v);
    Object.assign(hub, { people: [], patches: [] });
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    const accounts = [pair.a.accountId, pair.b.accountId];
    await q('DELETE FROM crm_connections WHERE account_id=ANY($1::uuid[])', [accounts]);
    await q("DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[]) AND type='crm.sync'", [accounts]);
    await q("DELETE FROM outbound_intents WHERE account_id=ANY($1::uuid[]) AND idempotency_key LIKE '%:crm:%'", [accounts]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('an admin picks and clears the field through the app role; an agent cannot, by the route or by the table rule', async () => {
    const id = await connection(pair.a);
    const picked = await save(pair.a, { chat_link_field: 'bodhinox_chat' });
    expect(picked.status).toBe(200);
    expect((await picked.json()).settings.chat_link_field).toBe('bodhinox_chat');
    expect((await save(pair.a, { chat_link_field: 'notes_text' }, 'agent')).status).toBe(403);
    for (const role of ['viewer', 'agent'] as const)
      expect(await withTenant(pair.a.users[role].context, (tx) => tx.$executeRaw`UPDATE crm_connections SET chat_link_field='notes_text'`), role).toBe(0);
    expect(await q('SELECT chat_link_field FROM crm_connections WHERE id=$1', [id])).toEqual([{ chat_link_field: 'bodhinox_chat' }]);
    const cleared = await save(pair.a, { chat_link_field: null });
    expect((await cleared.json()).settings.chat_link_field).toBeNull();
    const audit = await q<{ metadata: Record<string, unknown> }>(
      "SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='integrations.crm_settings' ORDER BY created_at DESC LIMIT 2", [pair.a.accountId]);
    expect(audit.map((row) => row.metadata.chat_link)).toEqual([false, true]);
    // Workspace B's connection is not touched.
    const other = await connection(pair.b, 'notes_text');
    expect(await q('SELECT chat_link_field FROM crm_connections WHERE id=$1', [other])).toEqual([{ chat_link_field: 'notes_text' }]);
  });

  it('refuses a number field, an unknown field and one the field map fills', async () => {
    await connection(pair.a);
    expect((await save(pair.a, { chat_link_field: 'size' })).status).toBe(400);
    expect((await save(pair.a, { chat_link_field: 'nope' })).status).toBe(400);
    expect((await save(pair.a, { chat_link_field: 'phone' })).status).toBe(400);
    expect((await save(pair.a, { chat_link_field: 42 })).status).toBe(400);
    const [field] = await q<{ id: string }>("INSERT INTO custom_fields(account_id,user_id,field_name,field_type) VALUES($1,$2,$3,'text') RETURNING id::text AS id",
      [pair.a.accountId, pair.a.users.owner.userId, `crm ${randomUUID()}`]);
    expect((await save(pair.a, { field_map: [{ custom_field_id: field.id, target: 'notes_text' }], chat_link_field: 'notes_text' })).status).toBe(400);
    expect((await save(pair.a, { field_map: [{ custom_field_id: field.id, target: 'notes_text' }] })).status).toBe(200);
    expect((await save(pair.a, { chat_link_field: 'notes_text' })).status).toBe(400);
    expect((await save(pair.a, { chat_link_field: 'bodhinox_chat' })).status).toBe(200);
    // A new map may not take the saved link field either.
    expect((await save(pair.a, { field_map: [{ custom_field_id: field.id, target: 'bodhinox_chat' }] })).status).toBe(400);
  });

  it('a new link queues one chat-link job in its transaction; none without the field or for a link that existed', async () => {
    const id = await connection(pair.a, 'bodhinox_chat');
    const contact = await pushed(pair.a, '501');
    const queued = await jobs(pair.a, 'chat_link');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ payload: { connectionId: id, kind: 'chat_link', subjectId: contact.id }, dedupe_key: `crm:chat_link:${id}:${contact.id}` });
    expect(JSON.stringify(queued)).not.toMatch(/Secretname|inbox\/open/);
    expect(JSON.stringify(queued)).not.toContain(contact.phone.slice(1));
    // The contact job again: the link is there already.
    await run(pair.a, (await jobs(pair.a, 'contact_push')).find((j) => j.payload.subjectId === contact.id)!);
    expect(await jobs(pair.a, 'chat_link')).toHaveLength(1);
    await q('UPDATE crm_connections SET chat_link_field=NULL WHERE id=$1', [id]);
    await pushed(pair.a, '502');
    expect(await jobs(pair.a, 'chat_link')).toHaveLength(1);
    expect(await jobs(pair.b, 'chat_link')).toEqual([]);
  });

  it('writes the link once however often the job runs, and logs neither the link nor the number', async () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...args) => { lines.push(args); });
    await connection(pair.a, 'bodhinox_chat');
    const contact = await pushed(pair.a, '601');
    const [job] = await jobs(pair.a, 'chat_link');
    await run(pair.a, job);
    await run(pair.a, job);
    const digits = contact.phone.slice(1);
    expect(hub.patches).toEqual([{ id: '601', body: { properties: { bodhinox_chat: `https://app.test/inbox/open?phone=${digits}` } } }]);
    expect(await log(contact.id, 'chat_link')).toMatchObject({ status: 'done', code: 'link_written', external_id: '601' });
    const text = JSON.stringify([lines, await q('SELECT * FROM crm_sync_log WHERE account_id=$1', [pair.a.accountId])]);
    expect(text).not.toContain(digits);
    expect(text).not.toContain('inbox/open');
  });

  it('with the switch off a queued job calls nobody and logs nothing', async () => {
    await connection(pair.a, 'bodhinox_chat');
    const contact = await pushed(pair.a, '701');
    const [job] = await jobs(pair.a, 'chat_link');
    h.safeFetch.mockClear();
    vi.stubEnv('CRM_HUBSPOT_ENABLED', 'false');
    await run(pair.a, job);
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await log(contact.id, 'chat_link')).toBeUndefined();
  });

  it("a job naming another workspace's connection or contact touches nothing", async () => {
    const theirs = await connection(pair.b, 'bodhinox_chat');
    const ours = await connection(pair.a, 'bodhinox_chat');
    const contact = await pushed(pair.a, '801');
    h.safeFetch.mockClear();
    await handleCrmSyncJob(pair.a.accountId, { connectionId: theirs, kind: 'chat_link', subjectId: contact.id }, { attempts: 1, maxAttempts: 5 });
    await handleCrmSyncJob(pair.b.accountId, { connectionId: ours, kind: 'chat_link', subjectId: contact.id }, { attempts: 1, maxAttempts: 5 });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await q('SELECT 1 FROM crm_sync_log WHERE connection_id=$1', [theirs])).toEqual([]);
  });
});
