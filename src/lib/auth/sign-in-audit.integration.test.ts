// v1.4-o on PostgreSQL (identity role): every sign-in, sign-out, revocation, password reset and wrong
// second step leaves one audit row with the caller's address, in the right workspaces and no other.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generate, generateSecret } from 'otplib';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { runDataRetentionSweep } from '@/lib/jobs/data-retention';
import { deleteMyAccount } from './account-deletion';
import { cookieNames } from './cookies';
import { hashToken, randomToken } from './csrf';
import { revokeDeviceSession, revokeOtherDeviceSessions } from './device-sessions';
import { linkGoogleIdentity, signInWithGoogle, unlinkGoogleIdentity } from './google-oidc';
import { handleAuthPost } from './http';
import { encryptMfaSecret } from './mfa';
import { hashPassword } from './password';
import { login, resetPassword, revokeSessions, rotateRefreshToken, switchTenant } from './service';
import type { AuthContext } from './session';

const IP = '203.0.113.9';
const password = 'A-long-test-password-42';

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-o] sign-in audit on a real database', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  /** A verified person who belongs to both workspaces (oldest membership: A). */
  async function person(withMfa = false): Promise<{ id: string; email: string; secret: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`, secret = generateSecret();
    users.push(id);
    await query('INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,$3,$4,now())', [id, email, 'Audit person', await hashPassword(password)]);
    await query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$3,'agent',now()-interval '1 day'),($2,$3,'agent',now())", [t.a.accountId, t.b.accountId, id]);
    if (withMfa) await query('INSERT INTO auth_mfa_factors(id,user_id,secret_encrypted,recovery_hashes,verified_at) VALUES($1,$2,$3,$4,now())', [randomUUID(), id, encryptMfaSecret(secret), []]);
    return { id, email, secret };
  }
  const trail = (userId: string) => query(`SELECT action, account_id, resource_id, metadata, host(ip) AS ip FROM audit_logs WHERE user_id=$1 ORDER BY created_at, id`, [userId]);
  const context = (userId: string, sessionId: string, accountId = t.a.accountId) => ({ userId, accountId, sessionId, role: 'agent' }) as AuthContext;

  /** Runs `work` while every audit insert for this person fails, as with a broken or locked audit table. */
  async function withAuditFailing<T>(userId: string, work: () => Promise<T>): Promise<T> {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await query(`CREATE FUNCTION test_audit_down() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit down ${userId}'; END $$`);
    await query(`CREATE TRIGGER test_audit_down BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.user_id = '${userId}') EXECUTE FUNCTION test_audit_down()`);
    try {
      const result = await work();
      expect(errors).toHaveBeenCalledWith('[auth] audit entry not written', expect.stringMatching(/^auth\./), expect.any(String));
      expect(JSON.stringify(errors.mock.calls)).not.toContain(userId);
      return result;
    } finally {
      await query('DROP TRIGGER test_audit_down ON audit_logs');
      await query('DROP FUNCTION test_audit_down()');
      errors.mockRestore();
    }
  }
  const open = async (userId: string) => (await query('SELECT id FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at', [userId])).map((r) => r.id);

  afterEach(() => vi.unstubAllEnvs());
  beforeAll(async () => {
    t = await createTenantPair({ label: 'signin' });
    await ensureFixtureAuthEnv();
    process.env.AUTH_MFA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  }, 120_000);
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    if (users.length) {
      await query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM accounts WHERE owner_user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a browser and a token-client sign-in each write auth.sign_in with X-Real-IP, not a forged hop', async () => {
    const p = await person();
    const csrf = randomToken();
    // Token clients need an https APP_URL; CI's is http.
    vi.stubEnv('APP_URL', 'https://app.example.test');
    const origin = new URL(process.env.APP_URL!).origin;
    const browser = await handleAuthPost(new Request(`${origin}/api/auth/login`, { method: 'POST', body: JSON.stringify({ email: p.email, password }),
      headers: { 'content-type': 'application/json', origin, cookie: `${cookieNames().csrf}=${csrf}`, 'x-csrf-token': csrf, 'x-real-ip': IP, 'x-forwarded-for': '192.0.2.1' } }), 'login');
    expect(browser.status).toBe(200);
    const token = await handleAuthPost(new Request(`${origin}/api/auth/token-login`, { method: 'POST', body: JSON.stringify({ clientMode: 'token', email: p.email, password }),
      headers: { 'content-type': 'application/json', 'x-real-ip': '2001:db8::1' } }), 'token-login');
    expect(token.status).toBe(200);
    const sessions = await query('SELECT id FROM auth_sessions WHERE user_id=$1 ORDER BY created_at', [p.id]);
    expect(await trail(p.id)).toEqual([IP, '2001:db8::1'].map((ip, i) => (
      { action: 'auth.sign_in', account_id: t.a.accountId, resource_id: sessions[i].id, metadata: {}, ip })));
  });

  it('signs in without an address, and records nothing for a wrong password', async () => {
    const p = await person();
    await expect(login({ email: p.email, password: 'wrong' }, { ip: IP })).rejects.toMatchObject({ status: 401 });
    expect(await trail(p.id)).toEqual([]);
    await login({ email: p.email, password }, { ip: 'not an address' });
    expect(await trail(p.id)).toMatchObject([{ action: 'auth.sign_in', ip: null }]);
  });

  it('a wrong second step is recorded once per 15 minutes; a missing one is not; the refusal is unchanged', async () => {
    const p = await person(true);
    await expect(login({ email: p.email, password }, { ip: IP })).rejects.toMatchObject({ code: 'mfa_required' });
    expect(await trail(p.id)).toEqual([]);
    for (let i = 0; i < 3; i++)
      await expect(login({ email: p.email, password, mfaCode: '000000' }, { ip: IP })).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await trail(p.id)).toEqual([{ action: 'auth.mfa_failed', account_id: t.a.accountId, resource_id: p.id, metadata: {}, ip: IP }]);
    await login({ email: p.email, password, mfaCode: await generate({ secret: p.secret }) }, { ip: IP });
    expect((await trail(p.id)).map((r) => r.action)).toEqual(['auth.mfa_failed', 'auth.sign_in']);
  });

  it('sign-out, sign-out everywhere and ending other devices are recorded with their counts', async () => {
    const p = await person();
    const sessions = [];
    for (let i = 0; i < 5; i++) sessions.push((await login({ email: p.email, password })).sessionId);
    const [s1, s2, s3] = sessions;
    await revokeSessions(context(p.id, s1), false, IP);
    expect(await revokeDeviceSession(context(p.id, s2), s3, IP)).toBe(true);
    expect(await revokeDeviceSession(context(p.id, s2), s3, IP)).toBe(false); // Already ended: no second row.
    expect(await revokeOtherDeviceSessions(context(p.id, s2), IP)).toBe(2);
    expect(await revokeOtherDeviceSessions(context(p.id, s2), IP)).toBe(0);
    await login({ email: p.email, password });
    await revokeSessions(context(p.id, s2), true, IP);
    const rows = (await trail(p.id)).filter((r) => r.action !== 'auth.sign_in');
    const row = (action: string, resource_id: string, metadata: object) => ({ action, account_id: t.a.accountId, resource_id, metadata, ip: IP });
    expect(rows).toEqual([row('auth.sign_out', s1, {}), row('auth.sessions_revoked', s2, { count: 1 }),
      row('auth.sessions_revoked', s2, { count: 2 }), row('auth.sessions_revoked', s2, { count: 2 })]);
    expect((await query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1 AND revoked_at IS NULL', [p.id]))[0].n).toBe(0);
  });

  it('with the audit table failing, signing out still ends the session, clears the cookies and answers 200', async () => {
    const p = await person();
    for (const action of ['logout', 'logout-all']) {
      const issued = await login({ email: p.email, password });
      const origin = new URL(process.env.APP_URL!).origin;
      const response = await withAuditFailing(p.id, () => handleAuthPost(new Request(`${origin}/api/auth/${action}`, { method: 'POST',
        headers: { origin, cookie: `${cookieNames().access}=${issued.accessToken}; ${cookieNames().csrf}=${issued.csrfToken}`, 'x-csrf-token': issued.csrfToken } }), action));
      expect(response.status).toBe(200);
      const cleared = response.headers.getSetCookie().join('\n');
      for (const name of [cookieNames().access, cookieNames().refresh]) expect(cleared).toMatch(new RegExp(`${name}=;[^\n]*(Max-Age=0|1970)`));
      expect(await open(p.id)).toEqual([]);
    }
  });

  it('with the audit table failing, ending other devices still ends them', async () => {
    const p = await person();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await login({ email: p.email, password })).sessionId);
    const ctx = context(p.id, ids[0]);
    expect(await withAuditFailing(p.id, () => revokeDeviceSession(ctx, ids[1]))).toBe(true);
    expect((await open(p.id)).sort()).toEqual([ids[0], ids[2], ids[3]].sort());
    expect(await withAuditFailing(p.id, () => revokeOtherDeviceSessions(ctx))).toBe(2);
    expect(await open(p.id)).toEqual([ids[0]]);
  });

  it('with the audit table failing, the right password signs in and a reset link changes the password once', async () => {
    const p = await person();
    const { sessionId } = await withAuditFailing(p.id, () => login({ email: p.email, password }, { ip: IP }));
    expect(await open(p.id)).toEqual([sessionId]);
    const token = randomToken(), changed = 'Another-test-password-42';
    await query("INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at) VALUES($1,$2,'reset',$3,now()+interval '1 hour')", [randomUUID(), p.id, hashToken(token)]);
    await withAuditFailing(p.id, () => resetPassword(token, changed));
    expect(await open(p.id)).toEqual([]);
    await expect(resetPassword(token, 'A-third-test-password-42')).rejects.toMatchObject({ code: 'link_invalid' });
    await expect(login({ email: p.email, password })).rejects.toMatchObject({ status: 401 });
    expect((await login({ email: p.email, password: changed })).sessionId).toBeTruthy();
  });

  it('a password reset is recorded in each workspace the person belongs to and in no other', async () => {
    const p = await person(), loner = await person();
    await query('DELETE FROM account_memberships WHERE user_id=$1 AND account_id=$2', [loner.id, t.b.accountId]);
    for (const { id } of [p, loner]) {
      const token = randomToken();
      await query("INSERT INTO auth_verifications(id,user_id,purpose,token_hash,expires_at) VALUES($1,$2,'reset',$3,now()+interval '1 hour')", [randomUUID(), id, hashToken(token)]);
      await resetPassword(token, 'Another-test-password-42', undefined, IP);
    }
    const rows = await trail(p.id);
    expect(rows.map((r) => r.account_id).sort()).toEqual([t.a.accountId, t.b.accountId].sort());
    for (const row of rows) expect(row).toMatchObject({ action: 'auth.password_reset', resource_id: p.id, ip: IP });
    expect((await trail(loner.id)).map((r) => r.account_id)).toEqual([t.a.accountId]);
  });

  it('workspace switch, token reuse, Google link, sign-in and unlink carry the address', async () => {
    const p = await person();
    const issued = await login({ email: p.email, password });
    await switchTenant(context(p.id, issued.sessionId), t.b.accountId, IP);
    const ctx = context(p.id, issued.sessionId, t.b.accountId);
    const subject = `g-${randomUUID()}`;
    await linkGoogleIdentity(ctx, { subject, email: p.email, name: '' }, IP);
    expect((await signInWithGoogle({ subject, email: p.email, name: '' }, null, null, { ip: IP })).kind).toBe('session');
    expect(await unlinkGoogleIdentity(ctx, password, IP)).toBe(true);
    const refresh = () => new Request('https://x/api/auth/refresh', { method: 'POST',
      headers: { origin: new URL(process.env.APP_URL!).origin, 'x-csrf-token': issued.csrfToken, 'x-real-ip': IP } });
    await rotateRefreshToken(issued.refreshToken, refresh());
    await expect(rotateRefreshToken(issued.refreshToken, refresh())).rejects.toMatchObject({ status: 401 });
    expect((await trail(p.id)).map((r) => [r.action, r.ip])).toEqual([['auth.sign_in', null], ['auth.tenant_switch', IP],
      ['auth.google_linked', IP], ['auth.google_sign_in', IP], ['auth.google_unlinked', IP], ['auth.refresh_reuse', IP]]);
  });

  it('a new Google account carries the address too', async () => {
    const signup = await signInWithGoogle({ subject: `g-${randomUUID()}`, email: `${randomUUID()}@example.invalid`, name: 'New' }, null, null, { ip: IP });
    expect(signup.kind).toBe('session');
    const [created] = await query("SELECT user_id, host(ip) AS ip FROM audit_logs WHERE action='auth.google_signup' ORDER BY created_at DESC LIMIT 1");
    users.push(created.user_id);
    expect(created.ip).toBe(IP);
  });

  it('a deleted account leaves no address after the next clean-up, in any workspace, and everyone else keeps theirs', async () => {
    const p = await person(), other = await person();
    await login({ email: other.email, password }, { ip: IP });
    const { sessionId } = await login({ email: p.email, password }, { ip: IP });
    await switchTenant(context(p.id, sessionId), t.b.accountId, IP);
    await query('DELETE FROM account_memberships WHERE user_id=$1 AND account_id=$2', [p.id, t.b.accountId]); // Left before deleting.
    await deleteMyAccount(context(p.id, sessionId), { password });
    expect((await trail(p.id)).filter((r) => r.action === 'member.account_deleted').map((r) => r.ip)).toEqual([null]);
    await runDataRetentionSweep();
    const rows = await trail(p.id);
    expect(rows.map((r) => [r.action, r.ip])).toEqual([['auth.sign_in', null], ['auth.tenant_switch', null], ['member.account_deleted', null]]);
    expect((await trail(other.id)).map((r) => r.ip)).toEqual([IP]);
  });

  it('the identity role still cannot read the audit log', async () => {
    await expect(getAuthPrisma().$queryRaw`SELECT 1 FROM audit_logs`).rejects.toThrow(/permission denied/);
  });
});
