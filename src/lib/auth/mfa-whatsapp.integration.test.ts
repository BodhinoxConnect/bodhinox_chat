// v1.4-r on PostgreSQL (identity role): sign-in codes on WhatsApp, from the login phone to the session. Only Meta
// (fetch) is fake.
import { randomUUID } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { platformResetMemberMfa } from '@/lib/platform/db';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { deleteMyAccount } from './account-deletion';
import { cookieNames } from './cookies';
import { hashToken, randomToken } from './csrf';
import { resendGooglePendingCode, signInWithGoogle } from './google-oidc';
import { handleAuthGet, handleAuthPost } from './http';
import { encryptMfaSecret, enrollMfa, enrollWhatsAppMfa, getMfaInfo, sendEmailCodeForSession, startCodeChallenge, verifyMfaEnrollment } from './mfa';
import { saveMfaRule } from './mfa-policy';
import { hashPassword } from './password';
import { login, resetPassword, type NewSession } from './service';
import { resolveEnrollmentSession, resolveSession, type AuthContext } from './session';

const password = 'A-long-test-password-42';
const SYSTEM = { SYSTEM_WHATSAPP_PHONE_NUMBER_ID: '106540352242922', SYSTEM_WHATSAPP_TOKEN: 'system-token', SYSTEM_WHATSAPP_OTP_TEMPLATE: 'login_code' };

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-r] sign-in codes on WhatsApp', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  let sent: { to: string; code: string }[] = [];
  let outcome: 'sent' | 'refused' | 'timeout' = 'sent';
  let serial = 0;
  /** A number of their own for each person, so the daily limit of one number is never shared. */
  const newPhone = () => `9198${String(Date.now()).slice(-5)}${String((serial += 1)).padStart(3, '0')}`;

  const list = (userId: string, phone: string, verified = false) => query(
    `INSERT INTO auth_member_phones(account_id,user_id,phone,verified_at) VALUES($1,$2,$3,CASE WHEN $4::boolean THEN now() END)
     ON CONFLICT(account_id,user_id) DO UPDATE SET phone=EXCLUDED.phone,verified_at=EXCLUDED.verified_at`, [t.a.accountId, userId, phone, verified]);
  async function person(kind: 'whatsapp' | 'totp' | 'email' | null = 'whatsapp', recovery: string[] = []): Promise<{ id: string; email: string; phone: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`, phone = newPhone();
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Phone person',$3,now())`, [id, email, await hashPassword(password)]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, id]);
    if (kind === 'whatsapp') await list(id, phone, true);
    if (kind) await query(`INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes,whatsapp_phone,whatsapp_account_id) VALUES($1,$2,$3,now(),$4,$5,$6)`,
      [id, kind, kind === 'totp' ? encryptMfaSecret(generateSecret()) : '', recovery.map(hashToken), kind === 'whatsapp' ? phone : null, kind === 'whatsapp' ? t.a.accountId : null]);
    return { id, email, phone };
  }
  const signIn = (p: { email: string }, mfaCode?: string) => login({ email: p.email, password, mfaCode }, { userAgent: null, ip: '203.0.113.9' });
  const request = (s: NewSession, path = '/api/auth/session', body?: unknown) => new Request(new URL(path, process.env.APP_URL), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `${cookieNames().access}=${encodeURIComponent(s.accessToken)}`, origin: new URL(process.env.APP_URL!).origin,
      'sec-fetch-site': 'same-origin', 'x-csrf-token': s.csrfToken, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const contextOf = async (s: NewSession): Promise<AuthContext> => (await resolveEnrollmentSession(request(s)))!;
  const code = () => sent.at(-1)!.code;
  const wrong = (value: string) => String((Number(value) + 1) % 1_000_000).padStart(6, '0');
  const challenges = (userId: string) => query('SELECT attempts,delivery_unclear AS unclear,consumed_at IS NOT NULL AS used FROM auth_mfa_challenges WHERE user_id=$1 ORDER BY created_at', [userId]);
  const factorOf = async (userId: string) => (await query('SELECT kind,whatsapp_phone AS phone,whatsapp_account_id AS account,verified_at IS NOT NULL AS verified FROM auth_mfa_factors WHERE user_id=$1', [userId]))[0];
  const sessions = async (userId: string) => (await query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1', [userId]))[0].n;
  const asks = (wasSent: boolean) => ({ code: 'mfa_required', method: 'whatsapp', sent: wasSent });
  /** Past the one-minute gap. */
  const age = (userId: string) => query("UPDATE auth_mfa_challenges SET created_at=created_at-interval '2 minutes' WHERE user_id=$1", [userId]);
  const clearGlobalCap = () => query('DELETE FROM auth_rate_limits WHERE key = ANY($1)', [[`account:${t.a.accountId}`, 'global:application', 'new-global:application'].map((name) => hashToken(`mfa-whatsapp-${name}`))]);

  beforeAll(async () => {
    t = await createTenantPair({ label: 'mfawa' });
    await ensureFixtureAuthEnv();
    if (process.env.TEST_PLATFORM_DATABASE_URL) process.env.PLATFORM_DATABASE_URL = process.env.TEST_PLATFORM_DATABASE_URL;
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', 'true');
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', 'ef'.repeat(32));
    for (const [name, value] of Object.entries(SYSTEM)) vi.stubEnv(name, value);
    sent = [];
    outcome = 'sent';
    await clearGlobalCap();
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
      const message = JSON.parse(init.body);
      sent.push({ to: message.to, code: message.template.components[0].parameters[0].text });
      if (outcome === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (outcome === 'refused') return new Response(JSON.stringify({ error: { code: 131026 } }), { status: 400 });
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.test' }] }), { status: 200 });
    }));
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (t) await cleanupTenants([t.a.accountId, t.b.accountId]);
    if (users.length) {
      await query('DELETE FROM audit_logs WHERE user_id = ANY($1::uuid[])', [users]);
      await query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('a member confirms the listed number with their password and a code, then signs in with a code that works once', async () => {
    const p = await person(null);
    const s = await signIn(p);
    const context = await contextOf(s);
    expect(await getMfaInfo(context)).toEqual({ enabled: false, whatsapp: { available: true, phoneEnding: null, needsConfirmation: false } });
    await expect(enrollWhatsAppMfa(context, password)).rejects.toMatchObject({ status: 409, code: 'login_phone_missing' });
    await list(p.id, p.phone);
    expect((await getMfaInfo(context)).whatsapp).toEqual({ available: true, phoneEnding: p.phone.slice(-2), needsConfirmation: false });
    await expect(enrollWhatsAppMfa(context, 'not-the-password')).rejects.toMatchObject({ status: 401 });
    expect(sent).toHaveLength(0);

    const enrolled = await handleAuthPost(request(s, '/api/auth/mfa-enroll', { currentPassword: password, method: 'whatsapp' }), 'mfa-enroll');
    expect(await enrolled.json()).toEqual({ method: 'whatsapp', sent: true });
    expect(sent.map((m) => m.to)).toEqual([p.phone]);
    const [stored] = await query('SELECT * FROM auth_mfa_challenges WHERE user_id=$1', [p.id]);
    expect(JSON.stringify(stored)).not.toContain(p.phone);
    expect(stored).toMatchObject({ code_hash: expect.stringMatching(/^[a-f0-9]{64}$/), target_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(verifyMfaEnrollment(context, wrong(code()))).rejects.toMatchObject({ code: 'mfa_invalid' });
    const verified = await handleAuthPost(request(s, '/api/auth/mfa-verify', { code: code() }), 'mfa-verify');
    const { recoveryCodes } = await verified.json();
    expect(recoveryCodes).toHaveLength(10);
    expect(await factorOf(p.id)).toEqual({ kind: 'whatsapp', phone: p.phone, account: t.a.accountId, verified: true });
    expect(await query('SELECT verified_at IS NOT NULL AS ok FROM auth_member_phones WHERE user_id=$1', [p.id])).toEqual([{ ok: true }]);
    expect(await query("SELECT account_id,metadata FROM audit_logs WHERE user_id=$1 AND action='member.login_phone_confirmed'", [p.id]))
      .toEqual([{ account_id: t.a.accountId, metadata: {} }]);

    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(sent).toHaveLength(2);
    const last = code();
    expect((await signIn(p, last)).accessToken).toBeTruthy();
    await expect(signIn(p, last)).rejects.toMatchObject({ code: 'mfa_invalid' });
    // Already set up with this number. (Signing in with a recovery code: mfa-email-code.integration.test.ts.)
    await expect(enrollWhatsAppMfa(context, password)).rejects.toMatchObject({ status: 409 });
  });

  it('a refused message ends the code; an unclear one keeps it, and neither is sent again by the system', async () => {
    const refused = await person();
    outcome = 'refused';
    await expect(signIn(refused)).rejects.toMatchObject(asks(false));
    expect(sent).toHaveLength(1);
    expect(await challenges(refused.id)).toMatchObject([{ used: true }]);
    await expect(signIn(refused, code())).rejects.toMatchObject({ code: 'mfa_invalid' });

    sent = [];
    const late = await person();
    outcome = 'timeout';
    await expect(signIn(late)).rejects.toMatchObject(asks(false));
    await expect(signIn(late)).rejects.toMatchObject(asks(false));
    expect(sent).toHaveLength(1);
    expect(await challenges(late.id)).toMatchObject([{ unclear: true, used: false }]);
    expect((await signIn(late, code())).accessToken).toBeTruthy();
  });

  it('two sign-ins at once send one message, and one code gives one session; five wrong tries end a code', async () => {
    const p = await person();
    const asked = await Promise.allSettled([signIn(p), signIn(p)]);
    expect(asked.map((r) => r.status === 'rejected' && r.reason.code)).toEqual(['mfa_required', 'mfa_required']);
    expect(sent).toHaveLength(1);
    expect(await challenges(p.id)).toMatchObject([{ unclear: false }]);
    const results = await Promise.allSettled([signIn(p, code()), signIn(p, code())]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await sessions(p.id)).toBe(1);

    const guessed = await person();
    await expect(signIn(guessed)).rejects.toMatchObject(asks(true));
    for (let i = 0; i < 5; i += 1) await expect(signIn(guessed, wrong(code()))).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(signIn(guessed, code())).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await challenges(guessed.id)).toMatchObject([{ attempts: 5, used: false }]);
  });

  it('a request during the send waits for its result; one left without a result is not shown as sent', async () => {
    for (const result of ['sent', 'refused'] as const) {
      const p = await person();
      const answer = vi.mocked(fetch), reply = answer.getMockImplementation()!;
      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      answer.mockImplementationOnce(async (...args) => { await held; return reply(...args); });
      outcome = result;
      const before = answer.mock.calls.length;
      const first = startCodeChallenge(p.id);
      await vi.waitFor(() => expect(answer.mock.calls.length).toBe(before + 1));
      expect(await challenges(p.id)).toMatchObject([{ unclear: null, used: false }]);
      const second = startCodeChallenge(p.id);
      setTimeout(release, 600);
      expect(await Promise.all([first, second]), result).toEqual([result === 'sent', result === 'sent']);
      expect(answer.mock.calls.length).toBe(before + 1);
    }
    outcome = 'sent';
    const crashed = await person();
    expect(await startCodeChallenge(crashed.id)).toBe(true);
    await query("UPDATE auth_mfa_challenges SET delivery_unclear=NULL,created_at=now()-interval '11 seconds' WHERE user_id=$1", [crashed.id]);
    expect(await startCodeChallenge(crashed.id)).toBe(false);
  });

  it('limits messages per person, per number and per hour over all workspaces', async () => {
    const p = await person();
    const clearPerson = () => query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-whatsapp-send:${p.id}`)]);
    for (let i = 0; i < 10; i += 1) {
      if (i === 5) {
        await expect(signIn(p)).rejects.toMatchObject(asks(false));
        await clearPerson();
      }
      expect(await startCodeChallenge(p.id)).toBe(true);
      await age(p.id);
    }
    await clearPerson();
    expect(await startCodeChallenge(p.id)).toBe(false);
    expect(sent).toHaveLength(10);

    await clearGlobalCap();
    vi.stubEnv('SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT', '1');
    expect(await startCodeChallenge((await person()).id)).toBe(true);
    expect(await startCodeChallenge((await person()).id)).toBe(false);
    expect(sent).toHaveLength(11);
  });

  it('one workspace gets a quarter of the hour\'s codes, one number twenty a day over all its people, and a refused try costs the person nothing (v2.3-c)', async () => {
    vi.stubEnv('SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT', '8');
    for (const expected of [true, true, false]) expect(await startCodeChallenge((await person()).id)).toBe(expected);
    const p = await person(), keys = [`send:${p.id}`, `phone:${p.id}:${p.phone}`, `number:${p.phone}`].map((name) => hashToken(`mfa-whatsapp-${name}`));
    expect(await startCodeChallenge(p.id)).toBe(false);
    expect(await query('SELECT 1 FROM auth_rate_limits WHERE key = ANY($1)', [keys])).toEqual([]);
    await clearGlobalCap();
    await query("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,19,now()+interval '1 day')", [keys[2]]);
    expect(await startCodeChallenge(p.id)).toBe(true);
    await age(p.id);
    expect(await startCodeChallenge(p.id)).toBe(false);
  });

  it('codes to a number nobody confirmed have their own limits and never use up those of sign-ins', async () => {
    const victim = await person();
    const listing = async () => {
      const p = await person(null);
      await list(p.id, victim.phone);
      return contextOf(await signIn(p));
    };
    const b = await listing();
    expect((await enrollWhatsAppMfa(b, password)).sent).toBe(true);
    for (const expected of [true, true, false]) {
      await age(b.userId);
      expect(await sendEmailCodeForSession(b)).toBe(expected);
    }
    // Three a day for the number, whoever lists it; its owner still signs in.
    expect((await enrollWhatsAppMfa(await listing(), password)).sent).toBe(false);
    expect(sent).toHaveLength(3);
    await expect(signIn(victim)).rejects.toMatchObject(asks(true));

    // Five a day for a person over several numbers, also from someone whose second step is WhatsApp already.
    const roaming = await person('whatsapp', ['ROAM-ONE']);
    const r = await contextOf(await signIn(roaming, 'ROAM-ONE'));
    for (let i = 0; i < 6; i += 1) {
      await query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-whatsapp-send:${roaming.id}`)]);
      await list(roaming.id, newPhone());
      expect((await enrollWhatsAppMfa(r, password)).sent, String(i)).toBe(i < 5);
    }
    await query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-whatsapp-send:${roaming.id}`)]);
    await expect(signIn(roaming)).rejects.toMatchObject(asks(true));

    // The workspace's twenty a day, and the hourly limit over all workspaces.
    const accountKey = hashToken(`mfa-whatsapp-new-account:${t.a.accountId}`);
    const fresh = async () => {
      const p = await person(null);
      await list(p.id, p.phone);
      return contextOf(await signIn(p));
    };
    await query('UPDATE auth_rate_limits SET attempts=20 WHERE key=$1', [accountKey]);
    expect((await enrollWhatsAppMfa(await fresh(), password)).sent).toBe(false);
    await query('DELETE FROM auth_rate_limits WHERE key=$1', [accountKey]);
    await clearGlobalCap();
    vi.stubEnv('SYSTEM_WHATSAPP_OTP_HOURLY_LIMIT', '10');
    expect((await enrollWhatsAppMfa(await fresh(), password)).sent).toBe(true);
    expect((await enrollWhatsAppMfa(await fresh(), password)).sent).toBe(false);
    expect(await startCodeChallenge((await person()).id)).toBe(true);
  });

  it('a sign-in while the member confirms a new number does not look like a changed number', async () => {
    const p = await person('whatsapp', ['BETWEEN-ONE']);
    const context = await contextOf(await signIn(p, 'BETWEEN-ONE'));
    const next = newPhone();
    await list(p.id, next);
    expect((await enrollWhatsAppMfa(context, password)).sent).toBe(true);
    const newCode = code();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    await expect(verifyMfaEnrollment(context, newCode)).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await sendEmailCodeForSession(context, 'new-number')).toBe(true);
    expect(await verifyMfaEnrollment(context, code())).toHaveLength(10);
    expect(await factorOf(p.id)).toMatchObject({ phone: next, verified: true });
  });

  it('a changed number takes over only when the member confirms it; the old one keeps working until then', async () => {
    const p = await person('whatsapp', ['KEEP-ONE']);
    const s = await signIn(p, 'KEEP-ONE');
    const context = await contextOf(s);
    const next = newPhone();
    await list(p.id, next);
    expect((await getMfaInfo(context)).whatsapp).toEqual({ available: true, phoneEnding: next.slice(-2), needsConfirmation: true });
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(sent.at(-1)!.to).toBe(p.phone);
    const oldCode = code();
    // Without the password step nothing goes to the new number, and no code moves the second step to it.
    await expect(sendEmailCodeForSession(context, 'new-number')).rejects.toMatchObject({ status: 400 });
    await expect(verifyMfaEnrollment(context, oldCode)).rejects.toMatchObject({ status: 400 });

    expect(await enrollWhatsAppMfa(context, password)).toEqual({ method: 'whatsapp', sent: true });
    expect(sent.at(-1)!.to).toBe(next);
    if (oldCode !== code()) await expect(verifyMfaEnrollment(context, oldCode)).rejects.toMatchObject({ code: 'mfa_invalid' });
    const newCode = code();
    // A code to the new number does not sign in, because it is not confirmed.
    await expect(signIn(p, newCode)).rejects.toMatchObject({ code: 'mfa_invalid' });
    // The owner changes it again between the message and the code.
    const third = newPhone();
    await list(p.id, third);
    await expect(verifyMfaEnrollment(context, newCode)).rejects.toMatchObject({ status: 409, code: 'login_phone_changed' });
    expect(await factorOf(p.id)).toMatchObject({ phone: p.phone });
    const resend = await handleAuthPost(request(s, '/api/auth/mfa-email-send', { target: 'new-number' }), 'mfa-email-send');
    expect(await resend.json()).toEqual({ ok: true, sent: true });
    expect(sent.at(-1)!.to).toBe(third);
    expect(await verifyMfaEnrollment(context, code())).toHaveLength(10);
    expect(await factorOf(p.id)).toMatchObject({ phone: third, verified: true });
    expect((await getMfaInfo(context)).whatsapp?.needsConfirmation).toBe(false);
  });

  it('a number changed while the member is setting up is refused, and nothing changes', async () => {
    const p = await person(null);
    const context = await contextOf(await signIn(p));
    await list(p.id, p.phone);
    expect((await enrollWhatsAppMfa(context, password)).sent).toBe(true);
    await list(p.id, newPhone());
    await expect(verifyMfaEnrollment(context, code())).rejects.toMatchObject({ status: 409, code: 'login_phone_changed' });
    expect(await factorOf(p.id)).toMatchObject({ verified: false });
    expect(await challenges(p.id)).toMatchObject([{ used: false }]);
    expect((await signIn(p)).accessToken).toBeTruthy();
  });

  it('after the number was removed, the member signs in with a recovery code and confirms a new one', async () => {
    const p = await person('whatsapp', ['GONE-ONE']);
    await query('DELETE FROM auth_member_phones WHERE user_id=$1', [p.id]);
    await query('UPDATE auth_mfa_factors SET whatsapp_phone=NULL WHERE user_id=$1', [p.id]);
    await expect(signIn(p)).rejects.toMatchObject(asks(false));
    const context = await contextOf(await signIn(p, 'GONE-ONE'));
    const next = newPhone();
    await list(p.id, next);
    expect((await getMfaInfo(context)).whatsapp?.needsConfirmation).toBe(true);
    expect((await enrollWhatsAppMfa(context, password)).sent).toBe(true);
    await verifyMfaEnrollment(context, code());
    expect(await factorOf(p.id)).toMatchObject({ kind: 'whatsapp', phone: next, verified: true });
  });

  it('switching to an authenticator keeps WhatsApp codes working until the app is confirmed', async () => {
    const p = await person('whatsapp', ['SWITCH-ONE']);
    const context = await contextOf(await signIn(p, 'SWITCH-ONE'));
    const { secret } = await enrollMfa(context, password);
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect((await signIn(p, code())).accessToken).toBeTruthy();
    await verifyMfaEnrollment(context, await generate({ secret }));
    expect(await factorOf(p.id)).toEqual({ kind: 'totp', phone: null, account: null, verified: true });
    await expect(signIn(p)).rejects.toMatchObject({ code: 'mfa_required', method: 'totp' });
  });

  it('a password reset and Google sign-in need the code too', async () => {
    const p = await person();
    const token = randomToken();
    await query("INSERT INTO auth_verifications(user_id,purpose,token_hash,expires_at) VALUES($1,'reset',$2,now()+interval '1 hour')", [p.id, hashToken(token)]);
    await expect(resetPassword(token, 'Another-long-password-42')).rejects.toMatchObject(asks(true));
    expect(sent).toHaveLength(1);
    expect(await query('SELECT consumed_at FROM auth_verifications WHERE user_id=$1', [p.id])).toEqual([{ consumed_at: null }]);
    await resetPassword(token, 'Another-long-password-42', code());
    expect((await query('SELECT consumed_at FROM auth_verifications WHERE user_id=$1', [p.id]))[0].consumed_at).not.toBeNull();

    const g = await person();
    const identity = { subject: `g-${randomUUID()}`, email: g.email, name: 'Phone person' };
    await query("INSERT INTO auth_identities(user_id,provider,subject,email) VALUES($1,'google',$2,$3)", [g.id, identity.subject, g.email]);
    expect(await signInWithGoogle(identity, null)).toEqual({ kind: 'mfa', userId: g.id, method: 'whatsapp', sent: true });
    const pending = { userId: g.id, next: '/', invite: null, jti: randomUUID() };
    expect(await resendGooglePendingCode(pending)).toBe(true);
    expect(sent.filter((m) => m.to === g.phone)).toHaveLength(1);
    await age(g.id);
    expect(await resendGooglePendingCode(pending)).toBe(true);
    expect(sent.filter((m) => m.to === g.phone)).toHaveLength(2);
  });

  it('a team rule counts WhatsApp like email: refused for "authenticator app only", and freed when that is lifted', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    try {
      await query(`INSERT INTO account_security_settings(account_id,require_mfa,require_mfa_from,mfa_allow_email) VALUES($1,true,now()-interval '1 day',false)`, [t.a.accountId]);
      const p = await person('whatsapp', ['RULE-ONE', 'RULE-TWO']);
      const held = await signIn(p, 'RULE-ONE');
      expect(held.enrollmentOnly).toBe(true);
      const fresh = await person(null);
      await list(fresh.id, fresh.phone);
      await expect(enrollWhatsAppMfa(await contextOf(await signIn(fresh)), password)).rejects.toMatchObject({ status: 403, code: 'mfa_email_not_allowed' });
      await saveMfaRule({ accountId: t.a.accountId, userId: t.a.users.owner.userId, role: 'owner' }, { requireMfa: true, allowEmail: true }, true);
      expect(await resolveSession(request(held))).toMatchObject({ userId: p.id });
      expect((await signIn(p, 'RULE-TWO')).enrollmentOnly).toBe(false);
    } finally {
      await query('DELETE FROM account_security_settings WHERE account_id=$1', [t.a.accountId]);
    }
  });

  it('with the switch off nothing new answers, and people who use WhatsApp codes are still asked for one', async () => {
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', '');
    const p = await person(null);
    await list(p.id, p.phone);
    const s = await signIn(p);
    expect(await (await handleAuthGet(request(s), 'mfa')).json()).toEqual({ enabled: false, passwordSet: true });
    for (const [action, body] of [['mfa-enroll', { currentPassword: password, method: 'whatsapp' }], ['mfa-email-send', {}]] as const)
      expect((await handleAuthPost(request(s, `/api/auth/${action}`, body), action)).status, action).toBe(404);
    await expect(signIn(await person('totp'))).rejects.toMatchObject({ code: 'mfa_required', method: 'totp' });
    await expect(signIn(await person('email'))).rejects.toMatchObject({ code: 'mfa_required', method: 'email' });
    expect(sent).toHaveLength(0);

    const before = await person('whatsapp', ['OFF-ONE']);
    await expect(signIn(before)).rejects.toMatchObject(asks(true));
    expect((await signIn(before, code())).accessToken).toBeTruthy();
    for (const name of Object.keys(SYSTEM)) vi.stubEnv(name, '');
    await expect(signIn(before)).rejects.toMatchObject(asks(false));
    expect(sent).toHaveLength(1);
    expect((await signIn(before, 'OFF-ONE')).accessToken).toBeTruthy();
  });

  it('refuses to set up while the system number is not configured, and refuses unknown fields', async () => {
    const p = await person(null);
    await list(p.id, p.phone);
    const s = await signIn(p);
    expect((await handleAuthPost(request(s, '/api/auth/mfa-email-send', { target: 'other' }), 'mfa-email-send')).status).toBe(400);
    expect((await handleAuthPost(request(s, '/api/auth/mfa-enroll', { currentPassword: password, method: 'whatsapp', phone: '+919800000001' }), 'mfa-enroll')).status).toBe(400);
    const noCsrf = request(s, '/api/auth/mfa-email-send', {});
    noCsrf.headers.delete('x-csrf-token');
    expect((await handleAuthPost(noCsrf, 'mfa-email-send')).status).toBe(403);
    vi.stubEnv('SYSTEM_WHATSAPP_TOKEN', '');
    await expect(enrollWhatsAppMfa(await contextOf(s), password)).rejects.toMatchObject({ status: 503, code: 'whatsapp_unavailable' });
    expect(await factorOf(p.id)).toBeUndefined();
  });

  it('deleting the account removes the number; the console reset removes a WhatsApp second step', async () => {
    const p = await person('whatsapp', ['DELETE-ONE', 'DELETE-TWO']);
    await deleteMyAccount(await contextOf(await signIn(p, 'DELETE-ONE')), { password, mfaCode: 'DELETE-TWO' });
    expect(await query('SELECT 1 FROM auth_member_phones WHERE user_id=$1', [p.id])).toHaveLength(0);
    const q = await person();
    expect(await platformResetMemberMfa({ accountId: t.a.accountId, userId: q.id, adminEmail: 'ops@bodhinox.test', reason: 'Lost the phone, checked by call' }))
      .toEqual({ member: true, changed: true });
    expect(await factorOf(q.id)).toBeUndefined();
  });
});
