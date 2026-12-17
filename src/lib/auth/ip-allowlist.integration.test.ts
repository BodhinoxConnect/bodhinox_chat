// v1.4-s on PostgreSQL with the constrained roles: a workspace that can only be opened from chosen addresses. Sign-in,
// live sessions, refresh, workspace switch, API keys, tenancy and the console's break-glass.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET as listGET, PUT as listPUT } from '@/app/api/account/ip-allowlist/route';
import { POST as metaWebhookPOST } from '@/app/api/whatsapp/webhook/route';
import { POST as breakGlassPOST } from '@/app/api/platform/tenants/[id]/ip-allowlist/disable/route';
import { generateApiKey } from '@/lib/api-keys/keys';
import { disconnectDatabases, getAuthPrisma, getPrisma } from '@/lib/db/prisma';
import { platformDisableIpAllowlist } from '@/lib/platform/db';
import { apiKeyRequest, cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { requireApiKey } from './api-context';
import { cookieNames } from './cookies';
import { handleAuthPost } from './http';
import { clearIpAllowlistForTests, loadIpAllowlist, saveIpAllowlist } from './ip-allowlist';
import { encryptMfaSecret } from './mfa';
import { hashPassword } from './password';
import { hashToken } from './csrf';
import { login, rotateRefreshToken, switchTenant, type NewSession } from './service';
import { resolveEnrollmentSession, resolveSession } from './session';

const password = 'A-long-test-password-42';
const IN = '203.0.113.9', OUT = '198.51.100.9';

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-s] a workspace opened only from allowed addresses', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** Memberships from oldest to newest. */
  async function person(accounts: TenantFixture[] = [t.a]): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Address person',$3,now())`, [id, email, await hashPassword(password)]);
    for (const [index, account] of accounts.entries())
      await query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-$3::int*interval '1 day')", [account.accountId, id, 9 - index]);
    return { id, email };
  }
  async function allow(account: TenantFixture, ranges: string[] = ['203.0.113.0/24'], keys = false) {
    await query(`INSERT INTO account_ip_allowlist(account_id,enabled,apply_to_api_keys,entries) VALUES($1,true,$2,$3)
      ON CONFLICT(account_id) DO UPDATE SET enabled=true,apply_to_api_keys=EXCLUDED.apply_to_api_keys,entries=EXCLUDED.entries`,
      [account.accountId, keys, JSON.stringify(ranges.map((range) => ({ range, label: '' })))]);
    clearIpAllowlistForTests();
  }
  const signIn = (p: { email: string }, ip: string | null, accountId?: string, mfaCode?: string) =>
    login({ email: p.email, password, accountId, mfaCode }, { userAgent: null, ip });
  const address = (ip: string | null): Record<string, string> => (ip ? { 'x-real-ip': ip } : {});
  const asCookie = (s: NewSession, ip: string | null, extra: Record<string, string> = {}) => new Request(new URL('/api/auth/session', process.env.APP_URL), {
    headers: { cookie: `${cookieNames().access}=${encodeURIComponent(s.accessToken)}`, origin: new URL(process.env.APP_URL!).origin,
      'sec-fetch-site': 'same-origin', 'x-csrf-token': s.csrfToken, ...address(ip), ...extra } });
  const asBearer = (s: NewSession, ip: string | null) => new Request(new URL('/api/auth/session', process.env.APP_URL), {
    headers: { authorization: `Bearer ${s.accessToken}`, ...address(ip) } });
  const refresh = (token: string, s: NewSession, ip: string | null) => rotateRefreshToken(token, asCookie(s, ip));
  const sessions = async (userId: string) => query('SELECT account_id,revoked_at FROM auth_sessions WHERE user_id=$1', [userId]);
  const refusals = async (userId: string) => query("SELECT account_id,host(ip) AS ip,metadata FROM audit_logs WHERE user_id=$1 AND action='auth.ip_refused'", [userId]);
  const listUrl = '/api/account/ip-allowlist';

  beforeAll(async () => {
    t = await createTenantPair({ label: 'iplist' });
    await ensureFixtureAuthEnv();
    if (process.env.TEST_PLATFORM_DATABASE_URL) process.env.PLATFORM_DATABASE_URL = process.env.TEST_PLATFORM_DATABASE_URL;
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('IP_ALLOWLIST_ENABLED', 'true');
    vi.stubEnv('RATE_LIMIT_REAL_IP_ENABLED', 'true');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    await query('DELETE FROM account_ip_allowlist WHERE account_id = ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]]);
    clearIpAllowlistForTests();
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    if (users.length) {
      await query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('signs in from an allowed address only; refusals leave no session and one audit row', async () => {
    await allow(t.a);
    const p = await person();
    for (const ip of [OUT, null, OUT]) await expect(signIn(p, ip)).rejects.toMatchObject({ code: 'ip_not_allowed', status: 403 });
    expect(await sessions(p.id)).toEqual([]);
    expect(await refusals(p.id)).toEqual([{ account_id: t.a.accountId, ip: OUT, metadata: {} }]);
    await signIn(p, IN);
    expect(await sessions(p.id)).toEqual([{ account_id: t.a.accountId, revoked_at: null }]);
  });

  it('a wrong second step is reported as that, and the address only after a right one', async () => {
    await allow(t.a);
    const p = await person(), secret = generateSecret();
    await query("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp',$2,now())", [p.id, encryptMfaSecret(secret)]);
    await expect(signIn(p, OUT)).rejects.toMatchObject({ code: 'mfa_required' });
    await expect(signIn(p, OUT, undefined, '000000')).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(signIn(p, OUT, undefined, await generate({ secret }))).rejects.toMatchObject({ code: 'ip_not_allowed' });
  });

  it('a right second step from a refused address is used up, so it opens nothing later', async () => {
    await allow(t.a);
    const p = await person(), secret = generateSecret(), recovery = 'AAAA-BBBB-CCCC';
    await query("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes) VALUES($1,'totp',$2,now(),$3)", [p.id, encryptMfaSecret(secret), [hashToken(recovery)]]);
    for (const code of [await generate({ secret }), recovery]) {
      await expect(signIn(p, OUT, undefined, code)).rejects.toMatchObject({ code: 'ip_not_allowed' });
      await expect(signIn(p, IN, undefined, code)).rejects.toMatchObject({ code: 'mfa_invalid' });
    }
    expect(await sessions(p.id)).toEqual([]);
    expect(await refusals(p.id)).toHaveLength(1);
  });

  it('someone in two workspaces lands in the one that allows the address, also when the other was used last', async () => {
    const p = await person([t.a, t.b]);
    await signIn(p, OUT, t.a.accountId);
    await allow(t.a);
    const s = await signIn(p, OUT);
    expect((await resolveSession(asCookie(s, OUT)))?.accountId).toBe(t.b.accountId);
    await expect(signIn(p, OUT, t.a.accountId)).rejects.toMatchObject({ code: 'ip_not_allowed' });
    await allow(t.b);
    await expect(signIn(p, OUT)).rejects.toMatchObject({ code: 'ip_not_allowed' });
  });

  it('a live session, also a cached one, works only from an allowed address and is not ended', async () => {
    const p = await person();
    const s = await signIn(p, OUT);
    expect(await resolveSession(asCookie(s, OUT))).toMatchObject({ userId: p.id });
    await allow(t.a);
    for (const make of [asCookie, asBearer]) {
      expect(await resolveSession(make(s, IN))).toMatchObject({ userId: p.id });
      expect(await resolveSession(make(s, OUT))).toBeNull();
      expect(await resolveSession(make(s, null))).toBeNull();
      expect(await resolveEnrollmentSession(make(s, OUT))).toBeNull();
      expect(await resolveSession(make(s, IN))).toMatchObject({ userId: p.id });
    }
    // A forwarded address never overrides the one the edge reports.
    for (const forged of [`${IN}, ${OUT}`, `${OUT}, ${IN}`, IN])
      expect(await resolveSession(asCookie(s, OUT, { 'x-forwarded-for': forged })), forged).toBeNull();
    expect((await sessions(p.id))[0].revoked_at).toBeNull();
  });

  it('a session that may only set up two-step login is refused too', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    const p = await person();
    const s = await signIn(p, IN);
    await query('UPDATE auth_sessions SET enrollment_only=true WHERE id=$1', [s.sessionId]);
    await allow(t.a);
    expect(await resolveEnrollmentSession(asCookie(s, IN))).toMatchObject({ enrollmentOnly: true });
    expect(await resolveEnrollmentSession(asCookie(s, OUT))).toBeNull();
  });

  it('a refused refresh uses nothing up, and reuse still ends the session from any address', async () => {
    const p = await person();
    const s = await signIn(p, IN);
    await allow(t.a);
    await expect(refresh(s.refreshToken, s, OUT)).rejects.toMatchObject({ code: 'ip_not_allowed' });
    await expect(refresh(s.refreshToken, s, null)).rejects.toMatchObject({ code: 'ip_not_allowed' });
    expect(await query('SELECT consumed_at FROM auth_refresh_tokens WHERE session_id=$1', [s.sessionId])).toEqual([{ consumed_at: null }]);
    expect((await refresh(s.refreshToken, s, IN)).refreshToken).not.toBe(s.refreshToken);
    await expect(refresh(s.refreshToken, s, OUT)).rejects.toMatchObject({ code: 'unauthorized' });
    expect((await sessions(p.id))[0].revoked_at).not.toBeNull();
  });

  it('the refresh route answers 403 with the reason, sets no cookie and leaves the token usable', async () => {
    const p = await person();
    const s = await signIn(p, IN);
    await allow(t.a);
    const names = cookieNames();
    const call = (ip: string) => handleAuthPost(new Request(new URL('/api/auth/refresh', process.env.APP_URL), {
      method: 'POST',
      headers: { origin: new URL(process.env.APP_URL!).origin, 'sec-fetch-site': 'same-origin', 'x-csrf-token': s.csrfToken,
        cookie: `${names.csrf}=${s.csrfToken}; ${names.refresh}=${s.refreshToken}`, ...address(ip) },
    }), 'refresh');
    const refused = await call(OUT);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe('ip_not_allowed');
    expect(refused.headers.getSetCookie()).toEqual([]);
    expect(await query('SELECT consumed_at FROM auth_refresh_tokens WHERE session_id=$1', [s.sessionId])).toEqual([{ consumed_at: null }]);
    const allowed = await call(IN);
    expect(allowed.status).toBe(200);
    expect(allowed.cookies.get(names.refresh)?.value).toBeTruthy();
  });

  it('a Meta webhook is accepted from any address', async () => {
    await allow(t.a, ['203.0.113.0/24'], true);
    vi.stubEnv('META_APP_SECRET', 'test-only-app-secret');
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: randomUUID(), changes: [] }] });
    const response = await metaWebhookPOST(new Request(new URL('/api/whatsapp/webhook', process.env.APP_URL), {
      method: 'POST', body: raw, headers: { ...address(OUT), 'x-hub-signature-256': `sha256=${createHmac('sha256', 'test-only-app-secret').update(raw).digest('hex')}` } }));
    expect(response.status).toBe(200);
    const { receipt_id: receipt } = await response.json();
    await query("DELETE FROM jobs WHERE dedupe_key=$1", [`webhook:${receipt}`]);
    expect(await query('DELETE FROM webhook_receipts WHERE id=$1 RETURNING id', [receipt])).toHaveLength(1);
  });

  it('switching into a workspace that refuses the address leaves the session where it was', async () => {
    const p = await person([t.a, t.b]);
    const s = await signIn(p, OUT);
    const context = (await resolveSession(asCookie(s, OUT)))!;
    await allow(t.b);
    await expect(switchTenant(context, t.b.accountId, OUT)).rejects.toMatchObject({ code: 'ip_not_allowed' });
    await expect(switchTenant(context, t.b.accountId)).rejects.toMatchObject({ code: 'ip_not_allowed' });
    expect((await sessions(p.id)).map((one) => one.account_id)).toEqual([t.a.accountId]);
    expect(await refusals(p.id)).toEqual([{ account_id: t.b.accountId, ip: OUT, metadata: {} }]);
    await switchTenant(context, t.b.accountId, IN);
    expect((await sessions(p.id)).map((one) => one.account_id)).toEqual([t.b.accountId]);
  });

  it('covers API keys only when the owner chose that', async () => {
    const key = generateApiKey();
    await query("INSERT INTO api_keys(account_id,created_by,name,key_prefix,key_hash,scopes) VALUES($1,$2,'address list',$3,$4,'{}')", [t.a.accountId, t.a.users.owner.userId, key.prefix, key.hash]);
    await query(`INSERT INTO account_entitlement_overrides(account_id,features,limits,reason,set_by_email) VALUES($1,'{"api_access":true}','{}','test','t@example.invalid')`, [t.a.accountId]);
    const call = (ip: string | null) => requireApiKey(apiKeyRequest(key.plaintext, 'GET', '/api/v1/me', undefined, address(ip)));
    await allow(t.a);
    expect((await call(OUT)).accountId).toBe(t.a.accountId);
    await allow(t.a, ['203.0.113.0/24'], true);
    for (const ip of [OUT, null]) await expect(call(ip)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect((await call(IN)).accountId).toBe(t.a.accountId);
  });

  it('the owner saves a list through the route; it applies at once, to this workspace only, and the audit row has counts only', async () => {
    const put = async (user: keyof TenantFixture['users'], body: unknown, ip = IN, omitCsrf = false) =>
      listPUT(await signedRequest(t.a.users[user], 'PUT', listUrl, body, { headers: address(ip), omitCsrf }));
    const body = { enabled: true, applyToApiKeys: false, entries: [{ range: '203.0.113.0/24', label: 'Office' }, { range: '2001:db8::/48', label: '' }] };
    const p = await person([t.a]), other = await person([t.b]);
    const s = await signIn(p, OUT), elsewhere = await signIn(other, OUT);
    expect(await resolveSession(asCookie(s, OUT))).not.toBeNull();
    expect((await put('admin', body)).status).toBe(403);
    expect((await put('owner', body, IN, true)).status).toBe(403);
    expect((await (await put('owner', body, OUT)).json()).error.code).toBe('current_ip_excluded');
    expect(await (await put('owner', body)).json()).toMatchObject({ ...body, currentIp: IN });
    expect(await resolveSession(asCookie(s, OUT))).toBeNull();
    expect(await resolveSession(asCookie(elsewhere, OUT))).not.toBeNull();
    expect(await (await listGET(await signedRequest(t.b.users.admin, 'GET', listUrl, undefined, { headers: address(OUT) }))).json()).toMatchObject({ enabled: false, entries: [] });
    const audit = await query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='account.ip_allowlist_updated'", [t.a.accountId]);
    expect(audit.map((row) => row.metadata)).toEqual([{ enabled: true, apply_to_api_keys: false, entries: 2, added: 2, removed: 0 }]);
  });

  it('rows stay inside the workspace, only its owner writes, and the table refuses a bad list', async () => {
    await allow(t.b);
    const { owner, admin } = t.a.users;
    expect(await loadIpAllowlist(owner.context)).toEqual({ enabled: false, applyToApiKeys: false, entries: [] });
    const list = { enabled: false, applyToApiKeys: false, entries: [] };
    await expect(saveIpAllowlist(admin.context, list)).rejects.toThrow();
    await expect(saveIpAllowlist({ ...owner.context, accountId: t.b.accountId, userId: owner.userId, role: 'viewer' }, list)).rejects.toThrow();
    // No workspace context at all: no row is visible.
    expect(await getPrisma().$queryRaw`SELECT 1 FROM account_ip_allowlist`).toEqual([]);
    await expect(getAuthPrisma().$executeRaw`UPDATE account_ip_allowlist SET enabled=false`).rejects.toThrow();
    const many = Array.from({ length: 51 }, () => ({ range: IN, label: '' }));
    for (const [enabled, entries] of [[false, many], [false, {}], [true, []]] as const)
      await expect(query('INSERT INTO account_ip_allowlist(account_id,enabled,entries) VALUES($1,$2,$3)', [t.a.accountId, enabled, JSON.stringify(entries)]))
        .rejects.toThrow(/account_ip_allowlist_entries_check/);
    expect(await query('SELECT enabled FROM account_ip_allowlist WHERE account_id=$1', [t.b.accountId])).toEqual([{ enabled: true }]);
  });

  // In CI a missing address fails here instead of skipping.
  it.skipIf(!process.env.TEST_PLATFORM_DATABASE_URL && !process.env.CI)('the console turns a list off, keeps its entries and leaves a trail on both sides', async () => {
    await allow(t.a);
    const p = await person();
    const off = (accountId: string, reason = 'Owner called back, locked out') => platformDisableIpAllowlist({ accountId, adminEmail: 'Ops@bodhinox.test', reason });
    await expect(off(randomUUID())).rejects.toMatchObject({ code: 'unknown_account' });
    await expect(off(t.a.accountId, 'short')).rejects.toMatchObject({ code: 'reason_required' });
    expect(await off(t.b.accountId)).toEqual({ changed: false });
    expect(await off(t.a.accountId)).toEqual({ changed: true });
    expect(await off(t.a.accountId)).toEqual({ changed: false });
    expect(await query('SELECT enabled,jsonb_array_length(entries) AS entries FROM account_ip_allowlist WHERE account_id=$1', [t.a.accountId])).toEqual([{ enabled: false, entries: 1 }]);
    const trail = await query("SELECT id,admin_email,reason,detail FROM platform_audit_log WHERE action='ip_allowlist.disabled' AND target_account_id=ANY($1::uuid[])", [[t.a.accountId, t.b.accountId]]);
    expect(trail).toEqual([{ id: expect.any(String), admin_email: 'ops@bodhinox.test', reason: 'Owner called back, locked out', detail: { entries: 1 } }]);
    expect(await query("SELECT account_id,user_id,metadata FROM audit_logs WHERE action='platform.ip_allowlist_disabled' AND account_id=ANY($1::uuid[])", [[t.a.accountId, t.b.accountId]])).toEqual([
      { account_id: t.a.accountId, user_id: null, metadata: { platform_admin_email: 'ops@bodhinox.test', platform_audit_id: trail[0].id, reason: 'Owner called back, locked out' } }]);
    clearIpAllowlistForTests();
    expect(await resolveSession(asCookie(await signIn(p, OUT), OUT))).toMatchObject({ userId: p.id });
    const grants = await query(`SELECT r AS role, has_function_privilege(r,'crm_platform_disable_ip_allowlist(uuid,text,text)','EXECUTE') AS runs
      FROM unnest(ARRAY['bodhinox_app','bodhinox_auth','bodhinox_platform','bodhinox_worker']) r ORDER BY 1`);
    expect(grants.filter((one) => one.runs).map((one) => one.role)).toEqual(['bodhinox_platform']);
  });

  it('with the switch off a saved list does nothing, no query is added and nothing new answers', async () => {
    await allow(t.a, ['203.0.113.0/24'], true);
    await allow(t.b);
    vi.stubEnv('IP_ALLOWLIST_ENABLED', '');
    const p = await person([t.a, t.b]);
    const s = await signIn(p, OUT);
    const read = vi.spyOn(getAuthPrisma(), '$queryRaw');
    const context = (await resolveSession(asCookie(s, OUT)))!;
    expect(context.accountId).toBe(t.a.accountId);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await resolveSession(asCookie(s, null))).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    await refresh(s.refreshToken, s, OUT);
    await switchTenant(context, t.b.accountId, OUT);
    const owner = t.a.users.owner;
    expect((await listGET(await signedRequest(owner, 'GET', listUrl))).status).toBe(404);
    expect((await listPUT(await signedRequest(owner, 'PUT', listUrl, {}))).status).toBe(404);
    expect((await breakGlassPOST(await signedRequest(owner, 'POST', `/api/platform/tenants/${t.a.accountId}/ip-allowlist/disable`, {}), { params: Promise.resolve({ id: t.a.accountId }) })).status).toBe(404);
  });

  it('the sign-in route says why', async () => {
    await allow(t.a);
    const p = await person();
    const csrf = 'c'.repeat(43);
    const response = await handleAuthPost(new Request(new URL('/api/auth/login', process.env.APP_URL), {
      method: 'POST',
      headers: { origin: new URL(process.env.APP_URL!).origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-csrf-token': csrf, cookie: `${cookieNames().csrf}=${csrf}`, ...address(OUT) },
      body: JSON.stringify({ email: p.email, password }),
    }), 'login');
    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe('ip_not_allowed');
    expect(response.cookies.get(cookieNames().access)?.value).toBeUndefined();
  });
});
