/// <reference types="vite/client" />
// v2.4-g on a real PostgreSQL, with a stand-in for Mailchimp behind safeFetch: the settings routes (roles, Origin/CSRF, the switch, body cap,
// no key in any answer), the stored key (encrypted, worker-only), reconnecting, disconnecting and tenancy. Nothing leaves this process.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ safeFetch: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.safeFetch }));

import { GET as CONNECTION } from '@/app/api/integrations/email-tools/route';
import { DELETE, PATCH, POST } from '@/app/api/integrations/email-tools/mailchimp/route';
import { GET as LISTS } from '@/app/api/integrations/email-tools/mailchimp/lists/route';
import { GET as PUSHES } from '@/app/api/integrations/email-tools/pushes/route';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { decrypt } from '@/lib/whatsapp/encryption';
import { updateWebForm } from '@/lib/web-forms/service';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureRole, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';

const KEY = `${'a1'.repeat(16)}-us21`;
const OTHER_KEY = `${'b2'.repeat(16)}-us7`;
type Reply = { ok: true; status: number; body: string } | { ok: false; error: string };
const reply = (status: number, body: unknown): Reply => ({ ok: true, status, body: JSON.stringify(body) });

/** The stand-in for Mailchimp: the account follows the key's data centre. */
const mc = { accountFor: (dc: string) => (dc === 'us21' ? 'acct21' : 'acct7'), onRoot: null as null | (() => Reply), adds: 0 };
async function answer(url: string, init: { method?: string }): Promise<Reply> {
  const u = new URL(url);
  const dc = u.hostname.split('.')[0];
  if (u.pathname === '/3.0/') return mc.onRoot ? mc.onRoot() : reply(200, { account_id: mc.accountFor(dc), account_name: `Shop ${dc}` });
  if (u.pathname === '/3.0/lists') return reply(200, { lists: [{ id: 'list1', name: 'Leads' }, { id: 'list2', name: 'News' }] });
  if (u.pathname.endsWith('/merge-fields')) return reply(200, { merge_fields: [{ tag: 'FNAME' }, { tag: 'LNAME' }] });
  if (init.method === 'POST') { mc.adds += 1; return reply(200, { status: 'pending' }); }
  return reply(404, {});
}

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const URL_BASE = '/api/integrations/email-tools';

describe.skipIf(!fixtureDatabaseUrls())('Mailchimp connection (v2.4-g, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const request = (t: TenantFixture, role: FixtureRole, method: string, path: string, body?: unknown, options = {}) =>
    signedRequest(t.users[role], method, `${URL_BASE}${path}`, body, options);
  const connect = async (t: TenantFixture, apiKey = KEY) => POST(await request(t, 'admin', 'POST', '/mailchimp', { apiKey }));
  const row = async (t: TenantFixture) => (await q<{ id: string; credentials_enc: string; dc: string; list_id: string | null; external_account_id: string }>(
    'SELECT id::text AS id, credentials_enc, dc, list_id, external_account_id FROM email_tool_connections WHERE account_id=$1', [t.accountId]))[0];

  beforeAll(async () => { pair = await createTenantPair({ label: 'v24g' }); }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'true');
    process.env.ENCRYPTION_KEY ??= 'ab'.repeat(32);
    mc.onRoot = null; mc.adds = 0;
    h.safeFetch.mockReset();
    h.safeFetch.mockImplementation(answer);
    await q('DELETE FROM email_tool_connections WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    await q('DELETE FROM auth_rate_limits');
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('connects: the key is stored encrypted with its data centre and never comes back', async () => {
    const response = await connect(pair.a);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const text = await response.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/apiKey|credentials|"dc"/);
    expect(JSON.parse(text).connection).toMatchObject({ connected: true, provider: 'mailchimp', status: 'active', external_label: 'Shop us21', list_id: null });
    const stored = await row(pair.a);
    expect(stored.credentials_enc).not.toContain(KEY);
    expect(decrypt(stored.credentials_enc)).toBe(KEY);
    expect(stored.dc).toBe('us21');
    const got = await (await CONNECTION(await request(pair.a, 'admin', 'GET', ''))).text();
    expect(got).not.toContain(KEY);
    expect(got).not.toContain('us21.api');
    expect(JSON.parse(got).connection.external_label).toBe('Shop us21');
  });

  it('refuses a bad key with 400 invalid_key and never calls anywhere for it', async () => {
    for (const apiKey of ['nope', `${'a1'.repeat(16)}-us21.evil.com`, `${'a1'.repeat(16)}-localhost`]) {
      const response = await connect(pair.a, apiKey);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: 'invalid_key' });
    }
    expect(h.safeFetch).not.toHaveBeenCalled();
    mc.onRoot = () => reply(401, { title: 'API Key Invalid' });
    expect((await connect(pair.a)).status).toBe(400);
    mc.onRoot = () => reply(503, {});
    expect((await connect(pair.a)).status).toBe(502);
    expect(await row(pair.a)).toBeUndefined();
  });

  it('chooses an audience of the account, and reconnecting to another Mailchimp account clears it', async () => {
    await connect(pair.a);
    const lists = await (await LISTS(await request(pair.a, 'admin', 'GET', '/mailchimp/lists'))).json();
    expect(lists).toEqual({ lists: [{ id: 'list1', name: 'Leads' }, { id: 'list2', name: 'News' }] });
    expect((await PATCH(await request(pair.a, 'admin', 'PATCH', '/mailchimp', { listId: 'nope99' }))).status).toBe(400);
    const chosen = await PATCH(await request(pair.a, 'admin', 'PATCH', '/mailchimp', { listId: 'list1' }));
    expect(chosen.status).toBe(200);
    expect((await chosen.json()).connection).toMatchObject({ list_id: 'list1', list_name: 'Leads' });
    expect((await q('SELECT list_has_fname FROM email_tool_connections WHERE account_id=$1', [pair.a.accountId]))[0]).toEqual({ list_has_fname: true });
    await connect(pair.a);
    expect((await row(pair.a)).list_id).toBe('list1');
    await connect(pair.a, OTHER_KEY);
    expect(await row(pair.a)).toMatchObject({ list_id: null, dc: 'us7', external_account_id: 'acct7' });
  });

  it('disconnect deletes the key and the push log, also while the switch is off', async () => {
    await connect(pair.a);
    const { id } = await row(pair.a);
    await q(`INSERT INTO email_tool_pushes(account_id,connection_id,source,subject_id,dedupe_key,status) VALUES($1,$2,'flow',$3,'flow:x','done')`,
      [pair.a.accountId, id, randomUUID()]);
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
    const response = await DELETE(await request(pair.a, 'admin', 'DELETE', '/mailchimp'));
    expect(response.status).toBe(200);
    expect(await row(pair.a)).toBeUndefined();
    expect(await q('SELECT 1 FROM email_tool_pushes WHERE account_id=$1', [pair.a.accountId])).toEqual([]);
  });

  it('answers 404 while switched off, except DELETE', async () => {
    vi.stubEnv('EMAIL_TOOLS_ENABLED', 'false');
    expect((await CONNECTION(await request(pair.a, 'admin', 'GET', ''))).status).toBe(404);
    expect((await connect(pair.a)).status).toBe(404);
    expect((await PATCH(await request(pair.a, 'admin', 'PATCH', '/mailchimp', { listId: 'list1' }))).status).toBe(404);
    expect((await LISTS(await request(pair.a, 'admin', 'GET', '/mailchimp/lists'))).status).toBe(404);
    expect((await PUSHES(await request(pair.a, 'admin', 'GET', '/pushes'))).status).toBe(404);
    expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/mailchimp'))).status).toBe(200);
    expect(h.safeFetch).not.toHaveBeenCalled();
  });

  it('agents and viewers get 403; a change without Origin or CSRF proof is refused; an oversized body is 400', async () => {
    for (const role of ['agent', 'viewer'] as const) {
      expect((await CONNECTION(await request(pair.a, role, 'GET', ''))).status).toBe(403);
      expect((await PUSHES(await request(pair.a, role, 'GET', '/pushes'))).status).toBe(403);
      expect((await POST(await request(pair.a, role, 'POST', '/mailchimp', { apiKey: KEY }))).status).toBe(403);
      expect((await DELETE(await request(pair.a, role, 'DELETE', '/mailchimp'))).status).toBe(403);
    }
    expect((await POST(await request(pair.a, 'admin', 'POST', '/mailchimp', { apiKey: KEY }, { omitCsrf: true }))).status).toBe(403);
    expect((await PATCH(await request(pair.a, 'admin', 'PATCH', '/mailchimp', { listId: 'list1' }, { origin: 'https://evil.example' }))).status).toBe(403);
    expect((await DELETE(await request(pair.a, 'admin', 'DELETE', '/mailchimp', undefined, { omitCsrf: true }))).status).toBe(403);
    const big = await POST(await request(pair.a, 'admin', 'POST', '/mailchimp', { apiKey: KEY, pad: 'x'.repeat(5000) }));
    expect(big.status).toBe(400);
    expect(await big.json()).toEqual({ code: 'invalid_request' });
    expect(h.safeFetch).not.toHaveBeenCalled();
    expect(await row(pair.a)).toBeUndefined();
  });

  it('the app role cannot read the key or data centre and writes neither table; workspaces never see each other', async () => {
    await connect(pair.a);
    const { id } = await row(pair.a);
    await q(`INSERT INTO email_tool_pushes(account_id,connection_id,source,subject_id,dedupe_key,status) VALUES($1,$2,'flow',$3,'flow:y','done')`,
      [pair.a.accountId, id, randomUUID()]);
    const asApp = (t: TenantFixture, sql: string) => withTenant(t.users.owner.context, (tx) => tx.$queryRawUnsafe(sql), getPrisma());
    await expect(asApp(pair.a, 'SELECT credentials_enc FROM email_tool_connections')).rejects.toThrow(/permission denied/);
    await expect(asApp(pair.a, 'SELECT dc FROM email_tool_connections')).rejects.toThrow(/permission denied/);
    await expect(asApp(pair.a, `UPDATE email_tool_connections SET list_id='x'`)).rejects.toThrow(/permission denied/);
    await expect(asApp(pair.a, 'DELETE FROM email_tool_pushes')).rejects.toThrow(/permission denied/);
    await expect(asApp(pair.a, `INSERT INTO email_tool_connections(provider,credentials_enc,dc,external_account_id,external_label)
      VALUES('mailchimp','x','us1','a','b')`)).rejects.toThrow(/permission denied/);
    expect(await asApp(pair.a, 'SELECT id FROM email_tool_connections')).toHaveLength(1);
    expect(await asApp(pair.a, 'SELECT id FROM email_tool_pushes')).toHaveLength(1);
    // B's members, through the app and the worker, see nothing of A's.
    expect(await asApp(pair.b, 'SELECT id FROM email_tool_connections')).toEqual([]);
    expect(await asApp(pair.b, 'SELECT id FROM email_tool_pushes')).toEqual([]);
    const asWorker = (sql: string) => withTenant({ accountId: pair.b.accountId, role: 'owner' }, (tx) => tx.$queryRawUnsafe(sql), getWorkerPrisma());
    expect(await asWorker('SELECT id FROM email_tool_connections')).toEqual([]);
    expect(await asWorker('SELECT id FROM email_tool_pushes')).toEqual([]);
    const got = await (await CONNECTION(await request(pair.b, 'admin', 'GET', ''))).json();
    expect(got).toEqual({ connection: null });
    expect(await (await PUSHES(await request(pair.b, 'admin', 'GET', '/pushes'))).json()).toEqual({ pushes: [] });
    // The agent sees no pushes (admins only).
    expect(await withTenant(pair.a.users.agent.context, (tx) => tx.$queryRawUnsafe('SELECT id FROM email_tool_pushes'), getPrisma())).toEqual([]);
  });

  it("a member of B cannot set A's web form fields (404)", async () => {
    const [form] = await q<{ id: string }>(`INSERT INTO web_forms(account_id,public_key,name,definition,status) VALUES($1,$2,'Leads',$3::jsonb,'draft')
      RETURNING id::text AS id`, [pair.a.accountId, randomUUID().replace(/-/g, "").slice(0, 12), JSON.stringify({ version: 1, screens: [{ id: 'ONE', title: 'One', button_label: 'Send',
      fields: [{ id: 'email', type: 'email', label: 'Email', required: true }, { id: 'agree', type: 'opt_in', label: 'Yes', required: false }] }] })]);
    expect(await updateWebForm(pair.b.users.admin.context, form.id, { email_tool_email_field: 'email', email_tool_consent_field: 'agree' })).toBeNull();
    const own = await updateWebForm(pair.a.users.admin.context, form.id, { email_tool_email_field: 'email', email_tool_consent_field: 'agree' });
    expect(own).toMatchObject({ email_tool_email_field: 'email', email_tool_consent_field: 'agree' });
  });
});
