// TOKEN_SESSION_SLIDING_ENABLED on PostgreSQL with the constrained roles: how long a phone app session lives, what
// still ends or cuts it at once, the limit on renewals, and that website sessions and the switch being off are as before.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { generate } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { executeMembershipRpc, leaveAccount } from '@/lib/repositories/memberships';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { deleteMyAccount } from './account-deletion';
import { hashToken, randomToken } from './csrf';
import { createRole, updateRole } from './custom-role-store';
import type { CustomRole } from './custom-roles';
import { listDeviceSessions, listMemberSessions, revokeDeviceSession, revokeMemberSession } from './device-sessions';
import { handleAuthPost } from './http';
import { disableMfa, enrollMfa, verifyMfaEnrollment } from './mfa';
import { saveMfaRule } from './mfa-policy';
import { hashPassword } from './password';
import { confirmEmailChange, login, resetPassword, revokeSessions, rotateRefreshToken, switchTenant, updatePassword } from './service';
import { resolveSession } from './session';
import { clearSessionCacheForTests } from './session-cache';

const ORIGIN = 'https://token.integration.test';
const password = 'A-long-test-password-42';
const DAY = 86_400_000;
type Tokens = { access_token: string; refresh_token: string; csrf_token: string; refresh_expires_at: string };

describe.skipIf(!fixtureDatabaseUrls())('phone app sessions', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  async function person(accounts: TenantFixture[] = [t.a]): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Phone person',$3,now())", [id, email, await hashPassword(password)]);
    for (const [index, account] of accounts.entries())
      await query("INSERT INTO account_memberships(account_id,user_id,role,created_at) VALUES($1,$2,'agent',now()-$3::int*interval '1 day')", [account.accountId, id, 9 - index]);
    return { id, email };
  }
  const post = (action: string, body: object) => handleAuthPost(new Request(`${ORIGIN}/api/auth/${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ clientMode: 'token', ...body }),
  }), action);
  async function phone(p: { email: string }): Promise<Tokens> {
    const response = await post('token-login', { email: p.email, password });
    expect(response.status).toBe(200);
    return response.json();
  }
  const renew = (s: Tokens) => post('token-refresh', { refreshToken: s.refresh_token, csrfToken: s.csrf_token });
  async function renewed(s: Tokens): Promise<Tokens> {
    const response = await renew(s);
    expect(response.status).toBe(200);
    return response.json();
  }
  const opens = async (s: Tokens) => (await resolveSession(new Request(`${ORIGIN}/api/contacts`, { headers: { authorization: `Bearer ${s.access_token}` } }))) !== null;
  const context = async (s: Tokens) => (await resolveSession(new Request(`${ORIGIN}/api/contacts`, { headers: { authorization: `Bearer ${s.access_token}` } })))!;
  const website = (s: { refreshToken: string; csrfToken: string }) => rotateRefreshToken(s.refreshToken, new Request(`${ORIGIN}/api/auth/refresh`, {
    method: 'POST', headers: { origin: ORIGIN, 'x-csrf-token': s.csrfToken } }));
  const row = async (userId: string) => (await query('SELECT id,created_at,expires_at,revoked_at,client_mode FROM auth_sessions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [userId]))[0];
  /** As if `days` went by for this person's sessions. */
  async function pass(userId: string, days: number): Promise<void> {
    await query("UPDATE auth_refresh_tokens SET expires_at=expires_at-$2::int*interval '1 day' WHERE session_id IN (SELECT id FROM auth_sessions WHERE user_id=$1)", [userId, days]);
    await query("UPDATE auth_sessions SET created_at=created_at-$2::int*interval '1 day',expires_at=expires_at-$2::int*interval '1 day' WHERE user_id=$1", [userId, days]);
    clearSessionCacheForTests();
  }
  /** Days from now until the session ends. */
  const daysLeft = async (userId: string) => ((await row(userId)).expires_at.getTime() - Date.now()) / DAY;
  const rule = (account: TenantFixture, days: number | null) => query(
    `INSERT INTO account_security_settings(account_id,require_mfa,require_mfa_from) VALUES($1,$2::int IS NOT NULL,now()+$2::int*interval '1 day')
     ON CONFLICT(account_id) DO UPDATE SET require_mfa=EXCLUDED.require_mfa,require_mfa_from=EXCLUDED.require_mfa_from,mfa_allow_email=true`, [account.accountId, days]);
  const factor = async (userId: string, kind: 'totp' | 'email') => {
    await query("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,$2,'',now())", [userId, kind]);
    await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [userId]);
  };
  /** The token of an emailed link, stored as the mail step stores it. */
  async function link(userId: string, purpose: 'reset' | 'change_email', metadata: object = {}): Promise<string> {
    const token = randomToken();
    await query("INSERT INTO auth_verifications(user_id,purpose,token_hash,expires_at,metadata) VALUES($1,$2,$3,now()+interval '1 hour',$4)", [userId, purpose, hashToken(token), metadata]);
    return token;
  }
  /** The statement docs/deployment/railway.md requires at every switch-off, exactly as written there. */
  const switchOffUpdate = () => readFileSync('docs/deployment/railway.md', 'utf8').match(/UPDATE auth_sessions SET expires_at = [^;]+;/)![0];
  const ownerOf = (account: TenantFixture) => ({ accountId: account.accountId, userId: account.users.owner.userId, role: 'owner' as const });

  beforeAll(async () => {
    t = await createTenantPair({ label: 'tokensession' });
    await ensureFixtureAuthEnv();
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('APP_URL', ORIGIN);
    vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', 'true');
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', randomBytes(32).toString('hex'));
    await query('DELETE FROM auth_rate_limits');
    await query('DELETE FROM account_security_settings WHERE account_id = ANY($1::uuid[])', [[t.a.accountId, t.b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    if (users.length) {
      await query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('ends 60 days after the last renewal, and each renewal moves that forward', async () => {
    const p = await person();
    let s = await phone(p);
    expect((await row(p.id)).client_mode).toBe('token');
    expect(await daysLeft(p.id)).toBeCloseTo(60, 2);
    await pass(p.id, 59);
    s = await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(60, 2);
    expect(new Date(s.refresh_expires_at).getTime()).toBe((await row(p.id)).expires_at.getTime());
    expect(await opens(s)).toBe(true);
    await pass(p.id, 60);
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
  });

  it('ends 180 days after the sign-in, however much it is used', async () => {
    const p = await person();
    let s = await phone(p);
    for (const days of [50, 50, 50]) {
      await pass(p.id, days);
      s = await renewed(s);
    }
    expect(await daysLeft(p.id)).toBeCloseTo(30, 2);
    await pass(p.id, 29);
    s = await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(1, 2);
    await pass(p.id, 1);
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
  });

  it('a website session keeps its 7 days, also when its tokens are renewed as a phone', async () => {
    const p = await person();
    const s = await login({ email: p.email, password });
    expect((await row(p.id)).client_mode).toBeNull();
    expect(await daysLeft(p.id)).toBeCloseTo(7, 2);
    await pass(p.id, 3);
    const next = await website(s);
    expect(await daysLeft(p.id)).toBeCloseTo(4, 2);
    const asPhone = await renewed({ access_token: '', refresh_token: next.refreshToken, csrf_token: next.csrfToken, refresh_expires_at: '' });
    expect(await daysLeft(p.id)).toBeCloseTo(4, 2);
    await pass(p.id, 4);
    expect(await opens(asPhone)).toBe(false);
    expect((await renew(asPhone)).status).toBe(401);
  });

  it('a phone session renewed through the website route is not made longer', async () => {
    const p = await person();
    const s = await phone(p);
    await pass(p.id, 10);
    await website({ refreshToken: s.refresh_token, csrfToken: s.csrf_token });
    expect(await daysLeft(p.id)).toBeCloseTo(50, 2);
  });

  it('sign out, a password change, a revoke by the person or an admin and a removal end it at once', async () => {
    const ends: Record<string, (p: { id: string; email: string }, s: Tokens) => Promise<unknown>> = {
      signOut: async (_p, s) => revokeSessions(await context(s)),
      signOutEverywhere: async (_p, s) => revokeSessions(await context(s), true),
      password: async (_p, s) => updatePassword(await context(s), 'Changed-test-password-42', password),
      ownRevoke: async (p) => revokeDeviceSession({ userId: p.id, accountId: t.a.accountId, sessionId: randomUUID() }, (await row(p.id)).id),
      adminRevoke: async (p) => revokeMemberSession(ownerOf(t.a), (await row(p.id)).id),
      passwordReset: async (p) => resetPassword(await link(p.id, 'reset'), 'Changed-test-password-42'),
      emailChange: async (p) => confirmEmailChange(await link(p.id, 'change_email', { newEmail: `${randomUUID()}@example.invalid`, oldEmail: p.email })),
      accountDeletion: async (_p, s) => deleteMyAccount(await context(s), { password }),
      removal: (p) => executeMembershipRpc('remove_account_member', { p_user_id: p.id }, ownerOf(t.a)),
    };
    for (const [name, end] of Object.entries(ends)) {
      const p = await person();
      const first = await phone(p);
      await pass(p.id, 20);
      const s = await renewed(first);
      expect(await opens(s), name).toBe(true);
      await end(p, s);
      expect(await opens(s), name).toBe(false);
      expect((await renew(s)).status, name).toBe(401);
      expect((await row(p.id)).revoked_at, name).not.toBeNull();
    }
  });

  it('a disabled person is out at once', async () => {
    const p = await person();
    const s = await phone(p);
    await query('UPDATE auth_users SET disabled_at=now() WHERE id=$1', [p.id]);
    clearSessionCacheForTests();
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
  });

  it('setting two-step login up ends the other phones and keeps this one; turning it off ends every session', async () => {
    const p = await person();
    const other = await phone(p);
    let s = await phone(p);
    const current = await context(s);
    const { secret } = await enrollMfa(current, password);
    const codes = await verifyMfaEnrollment(current, await generate({ secret }));
    expect(await opens(other)).toBe(false);
    expect((await renew(other)).status).toBe(401);
    await pass(p.id, 20);
    s = await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(60, 2);
    await disableMfa(await context(s), password, codes[0]);
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
  });

  it('leaving a workspace into one with a two-step rule: cut to its deadline, or only able to set it up', async () => {
    await rule(t.b, 2);
    const [inGrace, late] = [await person([t.a, t.b]), await person([t.a, t.b])];
    let s = await phone(inGrace);
    await leaveAccount(await context(s));
    expect(await daysLeft(inGrace.id)).toBeCloseTo(2, 2);
    s = await renewed(s);
    expect(await daysLeft(inGrace.id)).toBeCloseTo(2, 2);
    expect((await context(s)).accountId).toBe(t.b.accountId);

    await rule(t.b, -1);
    s = await phone(late);
    await pass(late.id, 3);
    await leaveAccount(await context(s));
    s = await renewed(s);
    expect(await opens(s)).toBe(false);
    expect(await daysLeft(late.id)).toBeCloseTo(4, 2);
    await pass(late.id, 4);
    expect((await renew(s)).status).toBe(401);
  });

  it('a second step the session has not passed stops it at once', async () => {
    const p = await person();
    const s = await phone(p);
    await query("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,'totp','',now())", [p.id]);
    clearSessionCacheForTests();
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
  });

  it('a renewal never moves the end past the two-step deadline of the workspace', async () => {
    await rule(t.a, 3);
    const p = await person();
    const s = await renewed(await phone(p));
    expect(await daysLeft(p.id)).toBeCloseTo(3, 2);
    // Once the person meets the rule there is no deadline any more.
    await factor(p.id, 'totp');
    await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(60, 2);
  });

  it('saving the rule cuts the longer sessions of people who do not meet it, in that workspace only', async () => {
    const [open, secured, elsewhere, site] = [await person(), await person(), await person([t.b]), await person()];
    const s = await phone(open);
    for (const p of [secured, elsewhere]) await phone(p);
    await login({ email: site.email, password });
    await factor(secured.id, 'totp');
    await pass(open.id, 20);
    await renewed(s);
    // Not the 7 days the cut gives, so a website session that is cut by mistake shows.
    await query("UPDATE auth_sessions SET expires_at=now()+interval '30 days' WHERE user_id=$1", [site.id]);
    await saveMfaRule(ownerOf(t.a), { requireMfa: true, allowEmail: true }, true);
    expect(await daysLeft(open.id)).toBeCloseTo(7, 2);
    expect(await daysLeft(secured.id)).toBeCloseTo(60, 2);
    expect(await daysLeft(elsewhere.id)).toBeCloseTo(60, 2);
    expect(await daysLeft(site.id)).toBeCloseTo(30, 2);
  });

  it.each([[false, 7], [true, 60]])('people with SMS codes, while codes are accepted and SMS is %s', async (allowSms, days) => {
    const p = await person();
    const s = await phone(p);
    await query("INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,phone,verified_at) VALUES($1,'sms','','+919876543210',now())", [p.id]);
    await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [p.id]);
    await saveMfaRule(ownerOf(t.a), { requireMfa: true, allowEmail: true, allowSms }, true);
    expect(await daysLeft(p.id)).toBeCloseTo(days, 2);
    // The next renewal judges the same.
    await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(days, 2);
    await saveMfaRule(ownerOf(t.a), { requireMfa: false, allowEmail: true, allowSms: true }, true);
  });

  it('a renewal under way while the rule is saved is cut as well', async () => {
    const p = await person();
    await phone(p);
    await query("UPDATE auth_sessions SET expires_at=now()+interval '1 day' WHERE user_id=$1", [p.id]);
    const renewal = await fixtureOwnerPool().connect();
    let saving: Promise<unknown> | undefined;
    try {
      await renewal.query('BEGIN');
      await renewal.query("UPDATE auth_sessions SET expires_at=now()+interval '60 days' WHERE user_id=$1", [p.id]);
      saving = saveMfaRule(ownerOf(t.a), { requireMfa: true, allowEmail: true }, true);
      await vi.waitFor(async () => expect((await query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'UPDATE auth_sessions s%'"))[0].n).toBe(1), { timeout: 10_000 });
      await renewal.query('COMMIT');
    } finally {
      renewal.release();
    }
    await saving;
    expect(await daysLeft(p.id)).toBeCloseTo(7, 2);
  });

  it('authenticator only, after the grace: a session with email codes has the 7 days of a website session, no more', async () => {
    const [old, recent] = [await person(), await person()];
    const sessions = [await phone(old), await phone(recent)];
    for (const p of [old, recent]) await factor(p.id, 'email');
    await rule(t.a, -1);
    await pass(old.id, 20);
    await pass(recent.id, 2);
    await saveMfaRule(ownerOf(t.a), { requireMfa: true, allowEmail: false }, true);
    expect(await opens(sessions[0])).toBe(false);
    expect((await renew(sessions[0])).status).toBe(401);
    await renewed(sessions[1]);
    expect(await daysLeft(recent.id)).toBeCloseTo(5, 2);
  });

  it('a deadline that passed without a cut ends the session at its next renewal, for good', async () => {
    const p = await person();
    const s = await phone(p);
    await pass(p.id, 20);
    await rule(t.a, -1);
    expect((await renew(s)).status).toBe(401);
    expect(await opens(s)).toBe(false);
    await rule(t.a, null);
    expect((await renew(s)).status).toBe(401);
  });

  it('a switch into a workspace with a deadline takes that deadline', async () => {
    await rule(t.b, 2);
    const p = await person([t.a, t.b]);
    const s = await phone(p);
    expect(await daysLeft(p.id)).toBeCloseTo(60, 2);
    await switchTenant(await context(s), t.b.accountId);
    expect(await daysLeft(p.id)).toBeCloseTo(2, 2);
    await renewed(s);
    expect(await daysLeft(p.id)).toBeCloseTo(2, 2);
  });

  it('a custom role counts as on the website, and an edit of it at the next request, also weeks after the sign-in', async () => {
    const p = await person();
    let s = await phone(p);
    const browser = async () => (await login({ email: p.email, password })).accessToken;
    /** What the member may do in each part of the app, or 'refused'. */
    const sees = (accessToken: string) => Promise.all(['conversations/search', 'contacts', 'reports', 'notifications/devices'].map((path) =>
      resolveSession(new Request(`${ORIGIN}/api/${path}`, { headers: { authorization: `Bearer ${accessToken}` } }))
        .then((c) => ({ role: c?.role, custom: c?.customRole }), (error: { status?: number }) => ({ role: `refused ${error.status}`, custom: undefined }))));
    const both = async () => {
      const app = await sees(s.access_token);
      expect(app).toEqual(await sees(await browser()));
      return app.map((area) => area.role);
    };
    const edit = (access: CustomRole['access']) => ({ name: 'Phone role', access, restricted: [] });
    expect(await both()).toEqual(['agent', 'agent', 'agent', 'agent']);

    const role = await createRole(ownerOf(t.a), { ...edit({ chats: 'admin', reports: 'none' }), base_role: 'admin' });
    await executeMembershipRpc('set_member_role', { p_user_id: p.id, p_custom_role_id: role.id }, ownerOf(t.a));
    // Being given a role signs the member out everywhere, the phone too.
    expect(await opens(s)).toBe(false);
    expect((await renew(s)).status).toBe(401);
    s = await phone(p);
    expect(await both()).toEqual(['admin', 'agent', 'refused 403', 'agent']);

    await pass(p.id, 30);
    s = await renewed(s);
    expect(await both()).toEqual(['admin', 'agent', 'refused 403', 'agent']);
    // No renewal in between: the same access token.
    await updateRole(ownerOf(t.a), role.id, edit({ chats: 'none', contacts: 'viewer', reports: 'viewer' }));
    expect(await both()).toEqual(['refused 403', 'viewer', 'viewer', 'viewer']);
    // Only the owner sees and ends the phone session of a member whose role is based on admin.
    const seenBy = async (acting: { accountId: string; userId: string; role: 'owner' | 'admin' }) => (await listMemberSessions(acting)).some((session) => session.userId === p.id);
    const admin = { accountId: t.a.accountId, userId: t.a.users.admin.userId, role: 'admin' as const };
    expect([await seenBy(ownerOf(t.a)), await seenBy(admin)]).toEqual([true, false]);
    expect(await revokeMemberSession(admin, (await context(s)).sessionId)).toBe(false);

    await executeMembershipRpc('set_member_role', { p_user_id: p.id, p_new_role: 'agent' }, ownerOf(t.a));
    expect(await opens(s)).toBe(false);
    s = await phone(p);
    expect(await both()).toEqual(['agent', 'agent', 'agent', 'agent']);
  });

  it('two renewals at the same moment: one wins, the other counts as reuse and ends the session, as before', async () => {
    const p = await person();
    const s = await phone(p);
    const answers = await Promise.all([renew(s), renew(s)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner: Tokens = await answers.find((r) => r.status === 200)!.json();
    expect(await opens(winner)).toBe(false);
    expect((await renew(winner)).status).toBe(401);
    expect(await query("SELECT count(*)::int AS n FROM audit_logs WHERE action='auth.refresh_reuse' AND user_id=$1", [p.id])).toEqual([{ n: 1 }]);
  });

  it('a stolen old refresh token ends the session weeks later, also when the member is over the limit', async () => {
    const p = await person();
    const stolen = await phone(p);
    let s = await renewed(stolen);
    await pass(p.id, 40);
    s = await renewed(s);
    for (let i = 0; i < RATE_LIMITS.tokenRefresh.limit - 2; i++) s = await renewed(s);
    expect((await renew(s)).status).toBe(429);
    expect((await renew(stolen)).status).toBe(401);
    expect((await row(p.id)).revoked_at).not.toBeNull();
    expect(await opens(s)).toBe(false);
  });

  it('the limit is per member, answers 429 with retry_after_seconds and uses nothing up', async () => {
    const [p, other] = [await person(), await person()];
    let s = await phone(p);
    for (let i = 0; i < RATE_LIMITS.tokenRefresh.limit; i++) s = await renewed(s);
    const refused = await renew(s);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
    const body = await refused.json();
    expect(body.retry_after_seconds).toBeGreaterThan(0);
    expect(body.retry_after_seconds).toBeLessThanOrEqual(900);
    // A second phone of the same member shares the limit; another member does not.
    expect((await renew(await phone(p))).status).toBe(429);
    await renewed(await phone(other));
    await query('DELETE FROM auth_rate_limits');
    await renewed(s);
  });

  it('deleting a session finds replaced tokens by index, and that index is valid', async () => {
    expect(await query(`SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def FROM pg_index i
      WHERE i.indexrelid='auth_refresh_tokens_replacement_idx'::regclass`)).toEqual([{ valid: true,
      def: 'CREATE INDEX auth_refresh_tokens_replacement_idx ON public.auth_refresh_tokens USING btree (replacement_id) WHERE (replacement_id IS NOT NULL)' }]);
  });

  describe('with the switch off', () => {
    it('a phone session has 7 days, is not moved forward and has no renewal limit', async () => {
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', '');
      const p = await person();
      let s = await phone(p);
      expect(await daysLeft(p.id)).toBeCloseTo(7, 2);
      const end = (await row(p.id)).expires_at.getTime();
      for (let i = 0; i <= RATE_LIMITS.tokenRefresh.limit; i++) s = await renewed(s);
      expect((await row(p.id)).expires_at.getTime()).toBe(end);
      expect(new Date(s.refresh_expires_at).getTime()).toBe(end);
      await pass(p.id, 7);
      expect((await renew(s)).status).toBe(401);
    });

    it('a session made while it was on ends 7 days after its sign-in everywhere, and stays ended', async () => {
      const p = await person([t.a, t.b]);
      const s = await phone(p);
      await pass(p.id, 8);
      const c = await context(s);
      expect(c.userId).toBe(p.id);
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', '');
      clearSessionCacheForTests();
      const id = (await row(p.id)).id;
      expect(await opens(s)).toBe(false);
      expect(await listDeviceSessions(c)).toEqual([]);
      expect((await listMemberSessions(ownerOf(t.a))).map((r) => r.id)).not.toContain(id);
      expect(await revokeMemberSession(ownerOf(t.a), id)).toBe(false);
      await expect(switchTenant(c, t.b.accountId)).rejects.toMatchObject({ status: 401 });
      expect((await renew(s)).status).toBe(401);
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', 'true');
      clearSessionCacheForTests();
      expect(await opens(s)).toBe(false);
      expect((await renew(s)).status).toBe(401);
    });

    it('a phone that is silent while the switch goes off and on again stays out after the UPDATE of the runbook', async () => {
      const [silent, recent, site] = [await person(), await person(), await person()];
      const sessions = [await phone(silent), await phone(recent)];
      await login({ email: site.email, password });
      await query("UPDATE auth_sessions SET expires_at=now()+interval '30 days' WHERE user_id=$1", [site.id]);
      await pass(silent.id, 8);
      await pass(recent.id, 2);
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', '');
      // Nothing asked the app about it, so without the UPDATE the row still says signed in.
      expect(await daysLeft(silent.id)).toBeCloseTo(52, 2);
      await query(switchOffUpdate());
      await query(switchOffUpdate());
      expect(await daysLeft(silent.id)).toBeCloseTo(-1, 2);
      expect(await daysLeft(recent.id)).toBeCloseTo(5, 2);
      expect(await daysLeft(site.id)).toBeCloseTo(30, 2);
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', 'true');
      clearSessionCacheForTests();
      expect(await opens(sessions[0])).toBe(false);
      expect((await renew(sessions[0])).status).toBe(401);
      await renewed(sessions[1]);
      expect(await daysLeft(recent.id)).toBeCloseTo(60, 2);
    });

    it('one made while it was on and still inside its 7 days goes on with what is left of them', async () => {
      const p = await person();
      const s = await phone(p);
      await pass(p.id, 2);
      vi.stubEnv('TOKEN_SESSION_SLIDING_ENABLED', '');
      clearSessionCacheForTests();
      expect(await opens(s)).toBe(true);
      const next = await renewed(s);
      expect(await daysLeft(p.id)).toBeCloseTo(5, 2);
      expect((new Date(next.refresh_expires_at).getTime() - Date.now()) / DAY).toBeCloseTo(5, 2);
    });
  });
});
