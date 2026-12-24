// v1.4-q on PostgreSQL with the constrained roles: "Require two-step login for everyone", sessions that may only set
// it up, the settings route and the console's break-glass. Only the mail transport is fake.
import { randomBytes, randomUUID } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string }[] }));
vi.mock('./email', async (original) => ({
  ...(await original<typeof import('./email')>()),
  sendAuthEmail: async (message: { to: string; subject: string; text: string }) => { mail.sent.push(message); },
}));
import { GET as ruleGET, PUT as rulePUT } from '@/app/api/account/security/mfa/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { platformResetMemberMfa } from '@/lib/platform/db';
import { leaveAccount } from '@/lib/repositories/memberships';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { cookieNames } from './cookies';
import { hashToken } from './csrf';
import { completeGooglePendingMfa, resendGooglePendingCode, signInWithGoogle } from './google-oidc';
import { handleAuthGet, handleAuthPost } from './http';
import { encryptMfaSecret, enrollMfa, getMfaInfo, verifyMfaEnrollment } from './mfa';
import { hashPassword } from './password';
import { login, SESSION_LIFETIME_MS, switchTenant, type NewSession } from './service';
import { resolveEnrollmentSession, resolveSession } from './session';

const password = 'A-long-test-password-42';
const DAY = 86_400_000;

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-q] two-step login required for the team', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  async function person(accounts: TenantFixture[] = [t.a]): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Rule person',$3,now())`, [id, email, await hashPassword(password)]);
    for (const [index, account] of accounts.entries())
      await query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-$3::int*interval '1 day')", [account.accountId, id, 9 - index]);
    return { id, email };
  }
  /** `days` from now until the rule is in force; negative: the grace is over. */
  const rule = (account: TenantFixture, days: number | null, allowEmail = true) => query(
    `INSERT INTO account_security_settings(account_id,require_mfa,require_mfa_from,mfa_allow_email) VALUES($1,$2::int IS NOT NULL,now()+$2::int*interval '1 day',$3)
     ON CONFLICT(account_id) DO UPDATE SET require_mfa=EXCLUDED.require_mfa,require_mfa_from=EXCLUDED.require_mfa_from,mfa_allow_email=EXCLUDED.mfa_allow_email`,
    [account.accountId, days, allowEmail]);
  async function factor(userId: string, kind: 'totp' | 'email', recovery: string[] = []): Promise<string> {
    const secret = generateSecret();
    await query(`INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes) VALUES($1,$2,$3,now(),$4)
      ON CONFLICT(user_id) DO UPDATE SET kind=EXCLUDED.kind,secret_encrypted=EXCLUDED.secret_encrypted,verified_at=now(),recovery_hashes=EXCLUDED.recovery_hashes,last_used_step=NULL`,
      [userId, kind, kind === 'totp' ? encryptMfaSecret(secret) : '', recovery.map(hashToken)]);
    // Sessions from before the factor count as having passed it, as after an enrolment.
    await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [userId]);
    return secret;
  }
  const signIn = (p: { email: string }, mfaCode?: string, accountId?: string) =>
    login({ email: p.email, password, accountId, mfaCode }, { userAgent: null, ip: '203.0.113.9' });
  const request = (s: NewSession, path = '/api/auth/session', body?: unknown) => new Request(new URL(path, process.env.APP_URL), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `${cookieNames().access}=${encodeURIComponent(s.accessToken)}`, origin: new URL(process.env.APP_URL!).origin,
      'sec-fetch-site': 'same-origin', 'x-csrf-token': s.csrfToken, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const row = async (s: NewSession) => (await query('SELECT account_id,enrollment_only,expires_at,revoked_at,mfa_verified_at FROM auth_sessions WHERE id=$1', [s.sessionId]))[0];
  const codeIn = (text: string) => text.match(/\b\d{6}\b/)![0];

  beforeAll(async () => {
    t = await createTenantPair({ label: 'mfarule' });
    await ensureFixtureAuthEnv();
    if (process.env.TEST_PLATFORM_DATABASE_URL) process.env.PLATFORM_DATABASE_URL = process.env.TEST_PLATFORM_DATABASE_URL;
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://rule.integration.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'crm@example.invalid');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', 'ab'.repeat(32));
    mail.sent = [];
    await query('DELETE FROM account_security_settings WHERE account_id = ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]]);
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

  it('after the grace, a member without a second step may only set one up; then the same session opens the app', async () => {
    await rule(t.a, -1);
    const p = await person();
    const s = await signIn(p);
    expect(s.enrollmentOnly).toBe(true);
    expect((await row(s)).enrollment_only).toBe(true);
    expect(await resolveSession(request(s))).toBeNull();
    const context = (await resolveEnrollmentSession(request(s)))!;
    expect(context).toMatchObject({ userId: p.id, enrollmentOnly: true });
    expect((await (await handleAuthGet(request(s), 'session')).json()).session).toMatchObject({ mfaRequired: true });
    expect(await getMfaInfo(context)).toEqual({ enabled: false, method: null,
      policy: { required: true, enforced: true, satisfied: false, dueAt: null, allowEmail: true, emailAvailable: true } });
    const { secret } = await enrollMfa(context, password);
    expect(await verifyMfaEnrollment(context, await generate({ secret }))).toHaveLength(10);
    expect(await resolveSession(request(s))).toMatchObject({ userId: p.id });
    expect((await row(s)).enrollment_only).toBe(false);
  });

  it('inside the grace the session is a full one that ends with the grace; an authenticator gives a normal one', async () => {
    await rule(t.a, 3);
    const p = await person();
    const s = await signIn(p);
    const [{ require_mfa_from: from }] = await query('SELECT require_mfa_from FROM account_security_settings WHERE account_id=$1', [t.a.accountId]);
    expect(s.enrollmentOnly).toBe(false);
    expect(s.expiresAt.getTime()).toBe(from.getTime());
    expect((await row(s)).expires_at.getTime()).toBe(from.getTime());
    const [{ expires_at: refresh }] = await query('SELECT max(expires_at) AS expires_at FROM auth_refresh_tokens WHERE session_id=$1', [s.sessionId]);
    expect(refresh.getTime()).toBeLessThanOrEqual(from.getTime());
    expect((await (await handleAuthGet(request(s), 'session')).json()).session).toMatchObject({ mfaRequired: false, mfaDueAt: from.toISOString() });

    const secured = await person();
    const secret = await factor(secured.id, 'totp');
    const normal = await signIn(secured, await generate({ secret }));
    expect(normal.enrollmentOnly).toBe(false);
    expect(normal.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_LIFETIME_MS - 60_000);
  });

  it('authenticator only: someone with email codes switches in place, and the codes work until the app is confirmed', async () => {
    await rule(t.a, -1, false);
    const p = await person();
    await factor(p.id, 'email', ['RECOVERY-ONE', 'RECOVERY-TWO']);
    const s = await signIn(p, 'RECOVERY-ONE');
    expect(s.enrollmentOnly).toBe(true);
    const context = (await resolveEnrollmentSession(request(s)))!;
    const { secret } = await enrollMfa(context, password);
    await expect(verifyMfaEnrollment(context, '000000')).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect((await query('SELECT kind,verified_at IS NOT NULL AS on FROM auth_mfa_factors WHERE user_id=$1', [p.id]))[0]).toEqual({ kind: 'email', on: true });
    await verifyMfaEnrollment(context, await generate({ secret }));
    expect((await query('SELECT kind,pending_secret_encrypted,pending_created_at FROM auth_mfa_factors WHERE user_id=$1', [p.id]))[0])
      .toEqual({ kind: 'totp', pending_secret_encrypted: null, pending_created_at: null });
    expect(await resolveSession(request(s))).toMatchObject({ userId: p.id });
    const blocked = await handleAuthPost(request(s, '/api/auth/mfa-enroll', { currentPassword: password, method: 'email' }), 'mfa-enroll');
    expect((await blocked.json()).error.code).toBe('mfa_email_not_allowed');
  });

  it('switching into an enforced workspace is refused without a second step, and capped during its grace', async () => {
    const p = await person([t.a, t.b]);
    const s = await signIn(p);
    const context = (await resolveSession(request(s)))!;
    expect(context.accountId).toBe(t.a.accountId);
    await rule(t.b, -1);
    await expect(switchTenant(context, t.b.accountId)).rejects.toMatchObject({ status: 403, code: 'mfa_enrollment_required' });
    expect((await row(s)).account_id).toBe(t.a.accountId);
    await rule(t.b, 2);
    const { expiresAt: until } = await switchTenant(context, t.b.accountId);
    expect(until.getTime()).toBeLessThanOrEqual(Date.now() + 2 * DAY);
    expect(await row(s)).toMatchObject({ account_id: t.b.accountId, expires_at: until });
  });

  it('leaving a workspace into an enforced one leaves a session that may only set it up', async () => {
    const p = await person([t.a, t.b]);
    const s = await signIn(p);
    await rule(t.b, -1);
    await leaveAccount((await resolveSession(request(s)))!);
    expect(await row(s)).toMatchObject({ account_id: t.b.accountId, enrollment_only: true });
    expect(await resolveSession(request(s))).toBeNull();
  });

  it('Google sign-in follows the same rule, and emails a code to someone who uses email codes', async () => {
    await rule(t.a, -1);
    const p = await person();
    const identity = { subject: `g-${randomUUID()}`, email: p.email, name: 'Rule person' };
    await query("INSERT INTO auth_identities(user_id,provider,subject,email) VALUES($1,'google',$2,$3)", [p.id, identity.subject, p.email]);
    const first = await signInWithGoogle(identity, null);
    expect(first).toMatchObject({ kind: 'session', session: { enrollmentOnly: true } });
    await factor(p.id, 'email');
    expect(await signInWithGoogle(identity, null)).toEqual({ kind: 'mfa', userId: p.id, method: 'email', sent: true });
    expect(await query('SELECT channel,attempts FROM auth_mfa_challenges WHERE user_id=$1', [p.id])).toEqual([{ channel: 'email', attempts: 0 }]);
    expect(mail.sent.map((m) => m.to)).toEqual([p.email]);
    // Asking for a new code has its own limit: five requests leave the tries to enter one.
    const pending = { userId: p.id, next: '/', invite: null, jti: randomUUID() };
    for (let i = 0; i < 5; i += 1) expect(await resendGooglePendingCode(pending)).toBe(true);
    await expect(resendGooglePendingCode(pending)).rejects.toMatchObject({ status: 429 });
    expect((await completeGooglePendingMfa(pending, codeIn(mail.sent[0].text), null)).accessToken).toBeTruthy();
  });

  it('the owner sets the rule: own second step first, a code to loosen it, a new grace when it gets stricter during one', async () => {
    const owner = t.a.users.owner;
    const url = '/api/account/security/mfa';
    const put = async (body: unknown, user = owner, options = {}) => {
      const response = await rulePUT(await signedRequest(user, 'PUT', url, body, options));
      return { status: response.status, body: await response.json() };
    };
    const ON = { requireMfa: true, allowEmail: true }, OFF = { requireMfa: false, allowEmail: true };
    expect((await put(ON)).body.error.code).toBe('owner_mfa_required');
    await factor(owner.userId, 'email');
    expect((await put({ requireMfa: true, allowEmail: false })).body.error.code).toBe('owner_mfa_required');
    const saved = await put(ON);
    expect(saved.status).toBe(200);
    expect(Math.abs(Date.parse(saved.body.graceEndsAt) - Date.now() - 7 * DAY)).toBeLessThan(60_000);
    expect(saved.body.members.find((m: { userId: string }) => m.userId === owner.userId).method).toBe('email');

    expect((await put(OFF)).body.error).toMatchObject({ code: 'mfa_required', method: 'email', sent: true });
    expect((await put({ ...OFF, mfaCode: 'WRONG-CODE' })).body.error.code).toBe('mfa_invalid');
    const recovery = ['OWNER-ONE', 'OWNER-TWO', 'OWNER-THREE'];
    await factor(owner.userId, 'totp', recovery);
    const graceIn = (days: number) => query("UPDATE account_security_settings SET require_mfa_from=now()+$2::int*interval '1 day' WHERE account_id=$1", [t.a.accountId, days]);
    await graceIn(2);
    const extended = await put({ requireMfa: true, allowEmail: false });
    expect(Date.parse(extended.body.graceEndsAt)).toBeGreaterThan(Date.now() + 6 * DAY);
    expect((await put({ ...ON, mfaCode: recovery[2] })).status).toBe(200);
    await graceIn(-1);
    // A member is waiting to enrol under the rule now in force.
    const waiting = await signIn(await person());
    expect(waiting.enrollmentOnly).toBe(true);
    const strict = await put({ requireMfa: true, allowEmail: false });
    // The grace is over and stays over: someone held on the setup page is not let in for another week.
    expect(Date.parse(strict.body.graceEndsAt)).toBeLessThan(Date.now());
    expect((await signIn(await person())).enrollmentOnly).toBe(true);
    expect((await put(ON)).body.error).toEqual({ message: expect.any(String), code: 'mfa_required' });
    expect((await put({ ...ON, mfaCode: recovery[0] })).status).toBe(200);
    expect((await row(waiting)).enrollment_only).toBe(true);
    expect(await put({ ...OFF, mfaCode: recovery[1] })).toMatchObject({ status: 200, body: { requireMfa: false, graceEndsAt: null } });
    expect((await row(waiting)).enrollment_only).toBe(false);

    const audit = await query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='account.mfa_requirement_updated' ORDER BY created_at", [t.a.accountId]);
    expect(audit.map((a) => a.metadata)).toEqual([
      { require_mfa: true, allow_email: true }, { require_mfa: true, allow_email: false }, { require_mfa: true, allow_email: true },
      { require_mfa: true, allow_email: false }, { require_mfa: true, allow_email: true }, { require_mfa: false, allow_email: true },
    ]);
  });

  it('each workspace reads and changes only its own rule, by role, with CSRF', async () => {
    await rule(t.b, 5, false);
    const url = '/api/account/security/mfa';
    const before = await query('SELECT * FROM account_security_settings WHERE account_id=$1', [t.b.accountId]);
    await signedRequest(t.a.users.owner, 'GET', url);
    await factor(t.a.users.owner.userId, 'totp');
    const own = await (await ruleGET(await signedRequest(t.a.users.admin, 'GET', url))).json();
    expect(own).toMatchObject({ requireMfa: false, allowEmail: true });
    const foreign = new Set(Object.values(t.b.users).map((u) => u.userId));
    expect(own.members.length).toBeGreaterThanOrEqual(4);
    expect(own.members.some((m: { userId: string }) => foreign.has(m.userId))).toBe(false);
    for (const role of ['agent', 'viewer'] as const) expect((await ruleGET(await signedRequest(t.a.users[role], 'GET', url))).status).toBe(403);
    const body = { requireMfa: true, allowEmail: true };
    expect((await rulePUT(await signedRequest(t.a.users.admin, 'PUT', url, body))).status).toBe(403);
    expect((await rulePUT(await signedRequest(t.a.users.owner, 'PUT', url, body, { omitCsrf: true }))).status).toBe(403);
    expect((await rulePUT(await signedRequest(t.a.users.owner, 'PUT', url, { ...body, extra: 1 }))).status).toBe(400);
    expect((await rulePUT(await signedRequest(t.a.users.owner, 'PUT', url, body))).status).toBe(200);
    expect(await query('SELECT * FROM account_security_settings WHERE account_id=$1', [t.b.accountId])).toEqual(before);
  });

  it.skipIf(!process.env.TEST_PLATFORM_DATABASE_URL)('the console resets a locked-out member of that workspace only, with a trail on both sides', async () => {
    await rule(t.a, -1);
    const p = await person();
    const secret = await factor(p.id, 'totp');
    const s = await signIn(p, await generate({ secret }));
    const reset = (accountId: string, userId = p.id) =>
      platformResetMemberMfa({ accountId, userId, adminEmail: 'Ops@bodhinox.test', reason: 'Lost the phone, checked by call' });
    expect(await reset(t.b.accountId)).toEqual({ member: false, changed: false });
    expect(await query('SELECT 1 FROM auth_mfa_factors WHERE user_id=$1', [p.id])).toHaveLength(1);
    expect(await reset(t.a.accountId)).toEqual({ member: true, changed: true });
    expect(await query('SELECT 1 FROM auth_mfa_factors WHERE user_id=$1', [p.id])).toHaveLength(0);
    expect((await row(s)).revoked_at).not.toBeNull();
    expect(await reset(t.a.accountId)).toEqual({ member: true, changed: false });
    const trail = await query("SELECT id,admin_email,target_account_id,reason FROM platform_audit_log WHERE action='member.mfa_reset' AND target_ref=$1", [p.id]);
    expect(trail).toEqual([{ id: expect.any(String), admin_email: 'ops@bodhinox.test', target_account_id: t.a.accountId, reason: 'Lost the phone, checked by call' }]);
    expect(await query("SELECT account_id,metadata FROM audit_logs WHERE action='platform.member_mfa_reset' AND resource_id=$1", [p.id])).toEqual([
      { account_id: t.a.accountId, metadata: { platform_admin_email: 'ops@bodhinox.test', platform_audit_id: trail[0].id, reason: 'Lost the phone, checked by call' } }]);
    expect((await signIn(p)).enrollmentOnly).toBe(true);
  });

  it('with the switch off a saved rule does nothing, and nothing new answers', async () => {
    await rule(t.a, -1, false);
    await rule(t.b, -1);
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    const p = await person([t.a, t.b]);
    const s = await signIn(p);
    expect(s.enrollmentOnly).toBe(false);
    expect((await row(s)).enrollment_only).toBe(false);
    expect(s.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_LIFETIME_MS - 60_000);
    // A session left over from when the switch was on is a full one again.
    await query('UPDATE auth_sessions SET enrollment_only=true WHERE id=$1', [s.sessionId]);
    const context = (await resolveSession(request(s)))!;
    expect(context).not.toHaveProperty('enrollmentOnly');
    const session = (await (await handleAuthGet(request(s), 'session')).json()).session;
    expect(session.mfaRequired).toBe(false);
    expect(session).not.toHaveProperty('mfaDueAt');
    expect(await (await handleAuthGet(request(s), 'mfa')).json()).toEqual({ enabled: false, passwordSet: true });
    for (const [action, body] of [['mfa-enroll', { currentPassword: password, method: 'email' }], ['mfa-email-send', {}]] as const)
      expect((await handleAuthPost(request(s, `/api/auth/${action}`, body), action)).status, action).toBe(404);
    await switchTenant(context, t.b.accountId);
    expect((await row(s)).account_id).toBe(t.b.accountId);
    expect((await ruleGET(await signedRequest(t.a.users.owner, 'GET', '/api/account/security/mfa'))).status).toBe(404);
    // Someone who set up email codes while it was on is still asked for one.
    await factor(p.id, 'email');
    await expect(signIn(p)).rejects.toMatchObject({ code: 'mfa_required', method: 'email', sent: true });
    expect((await signIn(p, codeIn(mail.sent.at(-1)!.text))).enrollmentOnly).toBe(false);
  });
});
