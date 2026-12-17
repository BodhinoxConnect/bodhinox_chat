// v1.4-o on PostgreSQL (identity role): every sign-in, sign-out, revocation, password reset and wrong
// second step leaves one audit row with the caller's address, in the right workspaces and no other.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generate, generateSecret } from 'otplib';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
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

  it('a new Google account and a deleted account carry the address too', async () => {
    const signup = await signInWithGoogle({ subject: `g-${randomUUID()}`, email: `${randomUUID()}@example.invalid`, name: 'New' }, null, null, { ip: IP });
    expect(signup.kind).toBe('session');
    const [created] = await query("SELECT user_id, host(ip) AS ip FROM audit_logs WHERE action='auth.google_signup' ORDER BY created_at DESC LIMIT 1");
    users.push(created.user_id);
    expect(created.ip).toBe(IP);
    const p = await person();
    const { sessionId } = await login({ email: p.email, password });
    await deleteMyAccount(context(p.id, sessionId), { password, ip: IP });
    const left = (await trail(p.id)).filter((r) => r.action !== 'auth.sign_in');
    expect(left.length).toBeGreaterThan(0);
    for (const row of left) expect(row.ip).toBe(IP);
  });

  it('the identity role still cannot read the audit log', async () => {
    await expect(getAuthPrisma().$queryRaw`SELECT 1 FROM audit_logs`).rejects.toThrow(/permission denied/);
  });
});
