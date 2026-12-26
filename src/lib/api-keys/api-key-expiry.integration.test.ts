/// <reference types="vite/client" />
// v3.2-c on PostgreSQL: a renewed key's old secret lasts 24 hours and no longer, an expired or revoked key takes its
// secrets and its short-lived tokens with it, a token never does more than its key, nothing crosses workspaces, and
// with the switch off none of it exists. Runs against the disposable test database only.
import { NextRequest } from 'next/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

import { disconnectDatabases } from '@/lib/db/prisma';
import type { TenantContext } from '@/lib/db/tenant';
import { __resetRateLimitForTests } from '@/lib/rate-limit';
import {
  apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantFixture, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { runApiKeyExpiryReminders, scheduleApiKeyExpiryReminders } from './expiry-reminders';
import { generateApiKey } from './keys';
import { renewApiKey } from './renew';
import { API_TOKEN_PREFIX, mintApiToken } from './token';

const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
const by = (user: FixtureUser) => ({ accountId: user.context.accountId, userId: user.userId, role: user.context.role as NonNullable<TenantContext['role']> });

const me = async (secret: string) => (await import('@/app/api/v1/me/route')).GET(apiKeyRequest(secret, 'GET', '/api/v1/me'));
const status = async (secret: string) => (await me(secret)).status;
const contacts = async (secret: string) => (await import('@/app/api/v1/contacts/route')).GET(apiKeyRequest(secret, 'GET', '/api/v1/contacts'));
const addContact = async (secret: string) =>
  (await import('@/app/api/v1/contacts/route')).POST(apiKeyRequest(secret, 'POST', '/api/v1/contacts', { phone: '+919812345670' }));
const exchange = async (secret: string, body?: unknown) =>
  (await import('@/app/api/v1/token/route')).POST(apiKeyRequest(secret, 'POST', '/api/v1/token', body));
const tokenFor = async (secret: string, body?: unknown): Promise<string> => {
  const response = await exchange(secret, body);
  expect(response.status).toBe(200);
  return (await response.json()).data.token;
};

describe.skipIf(!fixtureDatabaseUrls())('API key expiry, renewal and tokens on PostgreSQL (v3.2-c)', { timeout: 60_000 }, () => {
  let pair: TenantPair;
  let a: TenantFixture, b: TenantFixture;

  async function newKey(t: TenantFixture, scopes: string[] = ['contacts:read'], times: { expires?: string; created?: string; revoked?: boolean } = {}) {
    const key = generateApiKey();
    const [row] = await q(
      `INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes,expires_at,created_at,revoked_at)
       VALUES($1,$2,'v32c key',$3,$4,$5,now()+$6::interval,now()-$7::interval,CASE WHEN $8 THEN now() END) RETURNING id::text AS id`,
      [t.accountId, t.users.owner.userId, key.prefix, key.hash, scopes, times.expires ?? null, times.created ?? '0', times.revoked === true]);
    return { id: row.id as string, secret: key.plaintext };
  }
  const row = async (id: string) => (await q('SELECT * FROM api_keys WHERE id=$1', [id]))[0];
  const fingerprint = async (id: string) => (await q('SELECT md5(to_jsonb(k)::text) AS h FROM api_keys k WHERE id=$1', [id]))[0].h;
  async function renew(t: TenantFixture, id: string, days: number | null = 90) {
    const renewed = await renewApiKey(by(t.users.admin), id, days);
    if (!renewed) throw new Error('not renewed');
    return renewed;
  }

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'v32c' });
    ({ a, b } = pair);
  }, 60_000);
  beforeEach(() => {
    __resetRateLimitForTests();
    vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true');
    if (!/^[0-9a-f]{64}$/i.test(process.env.ENCRYPTION_KEY ?? '')) vi.stubEnv('ENCRYPTION_KEY', 'ab'.repeat(32));
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    if (pair) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('the old secret works for 24 hours, then stops; the new one goes on', async () => {
    const { id, secret } = await newKey(a);
    const { key, plaintext } = await renew(a, id);
    expect(plaintext).not.toBe(secret);
    expect([await status(secret), await status(plaintext)]).toEqual([200, 200]);
    const [times] = await q(`SELECT previous_key_expires_at - now() AS left,
      previous_key_expires_at BETWEEN now()+interval '23 hours 59 minutes' AND now()+interval '24 hours' AS a_day,
      expires_at BETWEEN now()+interval '89 days 23 hours' AND now()+interval '90 days 1 hour' AS ninety FROM api_keys WHERE id=$1`, [id]);
    expect(times).toMatchObject({ a_day: true, ninety: true });
    expect(JSON.stringify(key)).not.toMatch(/hash/);

    // A token asked for with the old secret ends with it.
    await q("UPDATE api_keys SET previous_key_expires_at=now()+interval '2 minutes' WHERE id=$1", [id]);
    const short = (await (await exchange(secret)).json()).data;
    expect(short.expires_in).toBeLessThanOrEqual(120);
    expect((await (await exchange(plaintext)).json()).data.expires_in).toBeGreaterThan(800);

    await q("UPDATE api_keys SET previous_key_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    expect([await status(secret), await status(plaintext)]).toEqual([401, 200]);
  });

  it('a second renewal in the 24 hours keeps the oldest secret and its end, and stops the one in between', async () => {
    const { id, secret } = await newKey(a);
    const middle = (await renew(a, id)).plaintext;
    await q("UPDATE api_keys SET previous_key_expires_at=now()+interval '3 hours' WHERE id=$1", [id]);
    const end = (await row(id)).previous_key_expires_at;
    const latest = (await renew(a, id, null)).plaintext;
    expect([await status(secret), await status(middle), await status(latest)]).toEqual([200, 401, 200]);
    const after = await row(id);
    expect(after.previous_key_expires_at).toEqual(end);
    expect(after.expires_at).toBeNull();

    // Once the oldest has stopped, the next renewal gives the current secret its own 24 hours; the oldest stays dead.
    await q("UPDATE api_keys SET previous_key_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    const last = (await renew(a, id)).plaintext;
    expect([await status(secret), await status(middle), await status(latest), await status(last)]).toEqual([401, 401, 200, 200]);

    const audits = await q("SELECT user_id::text, metadata FROM audit_logs WHERE account_id=$1 AND action='api_key.renewed' AND resource_id=$2 ORDER BY created_at", [a.accountId, id]);
    expect(audits).toEqual([
      { user_id: a.users.admin.userId, metadata: { grace_hours: 24, expires_in_days: 90, replaced_pending: false } },
      { user_id: a.users.admin.userId, metadata: { grace_hours: 24, expires_in_days: null, replaced_pending: true } },
      { user_id: a.users.admin.userId, metadata: { grace_hours: 24, expires_in_days: 90, replaced_pending: false } },
    ]);
  });

  it('the old secret never outlives the expiry date it was given', async () => {
    const { id, secret } = await newKey(a, ['contacts:read'], { expires: '1 hour' });
    const end = (await row(id)).expires_at;
    const { key, plaintext } = await renew(a, id);
    const after = await row(id);
    expect(after.previous_key_expires_at).toEqual(end);
    expect(after.expires_at.getTime()).toBeGreaterThan(end.getTime());
    expect(key.previous_key_expires_at).toBe(end.toISOString());
    expect([await status(secret), await status(plaintext)]).toEqual([200, 200]);
  });

  it('two renewals at the same time both hold: the oldest secret and the last one work', async () => {
    const { id, secret } = await newKey(a);
    const both = await Promise.all([renew(a, id), renew(a, id)]);
    expect(await status(secret)).toBe(200);
    expect((await Promise.all(both.map((r) => status(r.plaintext)))).sort()).toEqual([200, 401]);
  });

  it('an expired key is refused with both secrets and its tokens, and cannot be renewed', async () => {
    const { id, secret } = await newKey(a);
    const { plaintext } = await renew(a, id);
    const token = await tokenFor(plaintext);
    expect(await status(token)).toBe(200);
    await q("UPDATE api_keys SET expires_at=now()-interval '1 second' WHERE id=$1", [id]);
    expect([await status(secret), await status(plaintext), await status(token)]).toEqual([401, 401, 401]);
    const before = await fingerprint(id);
    expect(await renewApiKey(by(a.users.admin), id, 30)).toBeNull();
    expect(await fingerprint(id)).toBe(before);
  });

  it('revoking a key ends both secrets and its tokens at the next call', async () => {
    const { id, secret } = await newKey(a);
    const { plaintext } = await renew(a, id);
    const tokens = [await tokenFor(plaintext), await tokenFor(secret)];
    expect(await Promise.all(tokens.map(status))).toEqual([200, 200]);
    const { DELETE } = await import('@/app/api/account/api-keys/[id]/route');
    expect((await callRoute(DELETE, await signedRequest(a.users.admin, 'DELETE', `/api/account/api-keys/${id}`), { id })).status).toBe(200);
    expect(await Promise.all([secret, plaintext, ...tokens].map(status))).toEqual([401, 401, 401, 401]);
    expect(await renewApiKey(by(a.users.admin), id, 30)).toBeNull();
  });

  it('a token cannot gain a scope, loses the ones its key loses, and cannot make another token', async () => {
    const { id, secret } = await newKey(a, ['contacts:read']);
    expect((await exchange(secret, { scopes: ['contacts:write'] })).status).toBe(403);
    const token = await tokenFor(secret, { scopes: ['contacts:read'] });
    expect((await contacts(token)).status).toBe(200);
    expect((await addContact(token)).status).toBe(403);
    expect((await exchange(token)).status).toBe(401);
    // The key gains a scope: the token does not. The key loses one: so does the token.
    await q("UPDATE api_keys SET scopes='{contacts:read,contacts:write}' WHERE id=$1", [id]);
    expect((await addContact(token)).status).toBe(403);
    await q("UPDATE api_keys SET scopes='{contacts:write}' WHERE id=$1", [id]);
    expect((await contacts(token)).status).toBe(403);
  });

  it('nothing crosses workspaces', async () => {
    const other = await newKey(b);
    const before = await fingerprint(other.id);
    expect(await renewApiKey(by(a.users.admin), other.id, 30)).toBeNull();
    expect(await fingerprint(other.id)).toBe(before);
    expect(await q("SELECT 1 FROM audit_logs WHERE resource_id=$1", [other.id])).toEqual([]);

    // Correctly signed for A but naming B's key; and A's token with B's key id written into its payload.
    expect(await status(mintApiToken({ keyId: other.id, accountId: a.accountId, scopes: ['contacts:read'], expiresAtMs: Date.now() + 60_000 }))).toBe(401);
    const own = await newKey(a);
    const token = await tokenFor(own.secret);
    const [payload, mac] = token.slice(API_TOKEN_PREFIX.length).split('.');
    const spliced = Buffer.from(Buffer.from(payload, 'base64url').toString().replace(own.id, other.id)).toString('base64url');
    expect(await status(`${API_TOKEN_PREFIX}${spliced}.${mac}`)).toBe(401);

    const listed = (await (await contacts(token)).json()).data.map((c: { id: string }) => c.id);
    expect(listed).toContain(a.contactId);
    expect(listed).not.toContain(b.contactId);
  });

  it('agents and viewers cannot renew, in the database either', async () => {
    const { id } = await newKey(a);
    const before = await fingerprint(id);
    for (const user of [a.users.agent, a.users.viewer]) {
      expect(await renewApiKey(by(user), id, 30).catch(() => null)).toBeNull();
    }
    expect(await fingerprint(id)).toBe(before);
    expect(await q("SELECT 1 FROM audit_logs WHERE resource_id=$1", [id])).toEqual([]);
  });

  it('the renew route: the new secret once, no hash, and the list shows when the old one ends', async () => {
    const { id, secret } = await newKey(a);
    const { POST } = await import('@/app/api/account/api-keys/[id]/renew/route');
    const url = `/api/account/api-keys/${id}/renew`;
    // The proxy refuses a cross-site call to every signed-in /api mutation before the route runs.
    const { proxy } = await import('@/proxy');
    for (const options of [{ omitCsrf: true }, { origin: 'https://evil.example' }])
      expect((await proxy(new NextRequest(await signedRequest(a.users.admin, 'POST', url, { expiresInDays: 30 }, options)))).status).toBe(403);
    const response = await callRoute(POST, await signedRequest(a.users.admin, 'POST', url, { expiresInDays: 30 }), { id });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toMatch(/hash/);
    const body = JSON.parse(text);
    expect([await status(secret), await status(body.plaintext)]).toEqual([200, 200]);

    const { GET } = await import('@/app/api/account/api-keys/route');
    const list = await (await callRoute(GET, await signedRequest(a.users.viewer, 'GET', '/api/account/api-keys'))).json();
    expect(list.api_key_expiry_enabled).toBe(true);
    const listed = list.keys.find((k: { id: string }) => k.id === id);
    expect(new Date(listed.previous_key_expires_at)).toEqual(new Date(body.previous_secret_expires_at));
    expect(JSON.stringify(list)).not.toMatch(/hash|reminded/);
  });

  it('owners and admins are told once per date, 7 days before', async () => {
    const mine = async () => (await q('SELECT account_id::text AS id FROM crm_api_key_expiry_due_accounts()'))
      .map((r) => r.id).filter((id) => [a.accountId, b.accountId].includes(id));
    const month = { created: '30 days' };
    // None of these is announced: not yet, a short life, revoked, already expired, no expiry.
    await newKey(b, [], { ...month, expires: '8 days' });
    await newKey(b, [], { expires: '3 days' });
    await newKey(b, [], { ...month, expires: '6 days', revoked: true });
    await newKey(b, [], { ...month, expires: '-1 hours' });
    await newKey(b, [], month);
    expect(await mine()).toEqual([]);

    const { id } = await newKey(a, [], { ...month, expires: '6 days' });
    expect(await mine()).toEqual([a.accountId]);
    expect(await scheduleApiKeyExpiryReminders()).toBeGreaterThanOrEqual(1);
    expect(await q("SELECT tenant_id::text AS id FROM jobs WHERE type='api_keys.expiry_reminders' AND tenant_id=ANY($1::uuid[])", [[a.accountId, b.accountId]])).toEqual([{ id: a.accountId }]);

    expect(await runApiKeyExpiryReminders(b.accountId)).toBe(0);
    expect(await runApiKeyExpiryReminders(a.accountId)).toBe(1);
    expect(await runApiKeyExpiryReminders(a.accountId)).toBe(0);
    expect(await mine()).toEqual([]);
    const notices = () => q(`SELECT account_id::text, user_id::text, type, title, body, link FROM notifications
      WHERE account_id=ANY($1::uuid[]) AND link='/settings?tab=api' ORDER BY user_id`, [[a.accountId, b.accountId]]);
    const told = await notices();
    expect(told.map((n) => n.user_id)).toEqual([a.users.owner.userId, a.users.admin.userId].sort());
    for (const n of told) {
      expect(n).toMatchObject({ account_id: a.accountId, type: 'automation_notice', title: 'API key "v32c key" expires soon' });
      expect(n.body).toContain('6 days');
    }
    const stamped = await row(id);
    expect(stamped.expiry_reminded_for).toEqual(stamped.expires_at);

    // Renewed for longer: re-armed. For a week or less: the admin has just chosen it, no alert.
    await renew(a, id, 30);
    expect((await row(id)).expiry_reminded_for).toBeNull();
    await q("UPDATE api_keys SET expires_at=now()+interval '5 days' WHERE id=$1", [id]);
    expect(await mine()).toEqual([a.accountId]);
    await renew(a, id, 7);
    expect(await mine()).toEqual([]);
    expect(await notices()).toHaveLength(told.length);
  });

  it('switch off: the current secret answers the same, and nothing else exists', async () => {
    const { id, secret } = await newKey(a);
    const { plaintext } = await renew(a, id);
    const token = await tokenFor(plaintext);
    await newKey(a, [], { created: '30 days', expires: '6 days' });
    const on = await (await me(plaintext)).json();

    vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
    expect(await (await me(plaintext)).json()).toEqual(on);
    expect([await status(secret), await status(token)]).toEqual([401, 401]);
    expect((await exchange(plaintext)).status).toBe(404);
    expect(await scheduleApiKeyExpiryReminders()).toBe(0);
    expect(await runApiKeyExpiryReminders(a.accountId)).toBe(0);
  });

  it('only the worker role may run the new functions', async () => {
    for (const fn of ['crm_resolve_api_key_v2(text)', 'crm_resolve_api_key_by_id(uuid)', 'crm_api_key_expiry_due_accounts()']) {
      expect(await q(`SELECT has_function_privilege('bodhinox_app',$1,'EXECUTE') AS app, has_function_privilege('bodhinox_auth',$1,'EXECUTE') AS auth,
        has_function_privilege('bodhinox_worker',$1,'EXECUTE') AS worker`, [fn])).toEqual([{ app: false, auth: false, worker: true }]);
    }
  });
});
