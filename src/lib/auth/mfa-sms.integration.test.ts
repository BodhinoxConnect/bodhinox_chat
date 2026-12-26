// v2.3-c on PostgreSQL (identity role): sign-in codes by SMS, from the login phone to the session. Only the provider's HTTP call
// (safeFetch) and the mail transport are fake: request, answers and refusals are the real Exotel adapter's.
import { randomUUID } from 'node:crypto';
import { generate, generateSecret } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ provider: vi.fn(), mail: vi.fn() }));
vi.mock('@/lib/webhooks/safe-fetch', async (original) => ({ ...(await original<typeof import('@/lib/webhooks/safe-fetch')>()), safeFetch: h.provider }));
vi.mock('./email', async (original) => ({ ...(await original<typeof import('./email')>()), sendAuthEmail: h.mail }));
import { GET as phoneGET, PUT as phonePUT } from '@/app/api/account/members/[id]/login-phone/route';
import { GET as ruleGET, PUT as rulePUT } from '@/app/api/account/security/mfa/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type TenantPair } from '@/test/tenancy/fixtures';
import { cookieNames } from './cookies';
import { hashToken } from './csrf';
import { signInWithGoogle } from './google-oidc';
import { handleAuthGet, handleAuthPost } from './http';
import { encryptMfaSecret, enrollMfa, enrollSmsMfa, enrollWhatsAppMfa, getMfaInfo, sendEmailCodeForSession, startCodeChallenge, verifyMfaEnrollment } from './mfa';
import { hashPassword } from './password';
import { saveMfaRule } from './mfa-policy';
import { login, resetPassword, type NewSession } from './service';
import { resolveEnrollmentSession, resolveSession, type AuthContext } from './session';

const password = 'A-long-test-password-42';
const SYSTEM = { SYSTEM_SMS_ACCOUNT_SID: 'bodhinox1', SYSTEM_SMS_API_KEY: 'system-key-secret', SYSTEM_SMS_API_TOKEN: 'system-token-secret', SYSTEM_SMS_REGION: 'in',
  SYSTEM_SMS_SENDER: 'BODHNX', SYSTEM_SMS_DLT_ENTITY_ID: '1101234567890123456', SYSTEM_SMS_DLT_TEMPLATE_ID: '1107160000000012345',
  SYSTEM_SMS_OTP_TEXT: '{code} is your Bodhinox sign-in code. Do not share it.' };

describe.skipIf(!fixtureDatabaseUrls())('[v2.3-c] sign-in codes by SMS', { timeout: 120_000 }, () => {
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
  async function person(kind: 'sms' | 'whatsapp' | 'totp' | 'email' | null = 'sms', recovery: string[] = []): Promise<{ id: string; email: string; phone: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`, phone = newPhone();
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Phone person',$3,now())`, [id, email, await hashPassword(password)]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, id]);
    const byPhone = kind === 'sms' || kind === 'whatsapp';
    if (byPhone) await list(id, phone, true);
    if (kind) await query(`INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes,whatsapp_phone,whatsapp_account_id) VALUES($1,$2,$3,now(),$4,$5,$6)`,
      [id, kind, kind === 'totp' ? encryptMfaSecret(generateSecret()) : '', recovery.map(hashToken), byPhone ? phone : null, byPhone ? t.a.accountId : null]);
    return { id, email, phone };
  }
  /** Someone whose number another workspace confirmed. */
  async function elsewhere(): Promise<{ id: string; email: string; phone: string }> {
    const p = await person();
    await query('UPDATE auth_mfa_factors SET whatsapp_account_id=$2 WHERE user_id=$1', [p.id, t.b.accountId]);
    return p;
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
  const asks = (wasSent: boolean) => ({ code: 'mfa_required', method: 'sms', sent: wasSent });
  /** Past the one-minute gap. */
  const age = (userId: string) => query("UPDATE auth_mfa_challenges SET created_at=created_at-interval '2 minutes' WHERE user_id=$1", [userId]);
  const clearGlobalCap = () => query('DELETE FROM auth_rate_limits WHERE key = ANY($1)', [['global:application', 'new-global:application', 'global-alert:application', 'new-global-alert:application', `account:${t.a.accountId}`, `account:${t.b.accountId}`]
    .map((name) => hashToken(`mfa-sms-${name}`))]);

  beforeAll(async () => {
    t = await createTenantPair({ label: 'mfasms' });
    await ensureFixtureAuthEnv();
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('MFA_SMS_CODE_ENABLED', 'true');
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', '');
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', '');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', 'ef'.repeat(32));
    for (const [name, value] of Object.entries(SYSTEM)) vi.stubEnv(name, value);
    sent = [];
    outcome = 'sent';
    await clearGlobalCap();
    h.mail.mockReset().mockResolvedValue(undefined);
    h.provider.mockReset().mockImplementation(async (_url: string, init: { body: string }) => {
      const form = new URLSearchParams(init.body);
      sent.push({ to: form.get('To')!.slice(1), code: /^\d{6}/.exec(form.get('Body')!)![0] });
      if (outcome === 'timeout') return { ok: false, error: 'timeout' };
      if (outcome === 'refused') return { ok: true, status: 400, contentType: '', body: JSON.stringify({ RestException: { Code: 40203 } }) };
      return { ok: true, status: 200, contentType: '', body: JSON.stringify({ SMSMessage: { Sid: 'sms1', Status: 'queued' } }) };
    });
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

  it('a member confirms the listed number with their password and a code, then signs in with a code that works once', async () => {
    const p = await person(null);
    const s = await signIn(p);
    const context = await contextOf(s);
    expect(await getMfaInfo(context)).toEqual({ enabled: false, sms: { available: true, phoneEnding: null, needsConfirmation: false, phoneSupported: true } });
    await expect(enrollSmsMfa(context, password)).rejects.toMatchObject({ status: 409, code: 'login_phone_missing' });
    await list(p.id, p.phone);
    expect((await getMfaInfo(context)).sms).toEqual({ available: true, phoneEnding: p.phone.slice(-2), needsConfirmation: false, phoneSupported: true });
    await expect(enrollSmsMfa(context, 'not-the-password')).rejects.toMatchObject({ status: 401 });
    expect(sent).toHaveLength(0);

    const enrolled = await handleAuthPost(request(s, '/api/auth/mfa-enroll', { currentPassword: password, method: 'sms' }), 'mfa-enroll');
    expect(await enrolled.json()).toEqual({ method: 'sms', sent: true });
    expect(sent.map((m) => m.to)).toEqual([p.phone]);
    const [stored] = await query('SELECT * FROM auth_mfa_challenges WHERE user_id=$1', [p.id]);
    expect(JSON.stringify(stored)).not.toContain(p.phone);
    expect(stored).toMatchObject({ code_hash: expect.stringMatching(/^[a-f0-9]{64}$/), target_hash: expect.stringMatching(/^[a-f0-9]{64}$/) });
    await expect(verifyMfaEnrollment(context, wrong(code()))).rejects.toMatchObject({ code: 'mfa_invalid' });
    const verified = await handleAuthPost(request(s, '/api/auth/mfa-verify', { code: code() }), 'mfa-verify');
    const { recoveryCodes } = await verified.json();
    expect(recoveryCodes).toHaveLength(10);
    expect(await factorOf(p.id)).toEqual({ kind: 'sms', phone: p.phone, account: t.a.accountId, verified: true });
    expect(await query('SELECT verified_at IS NOT NULL AS ok FROM auth_member_phones WHERE user_id=$1', [p.id])).toEqual([{ ok: true }]);
    expect(await query("SELECT account_id,metadata FROM audit_logs WHERE user_id=$1 AND action='member.login_phone_confirmed'", [p.id]))
      .toEqual([{ account_id: t.a.accountId, metadata: {} }]);

    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(sent).toHaveLength(2);
    const last = code();
    expect((await signIn(p, last)).accessToken).toBeTruthy();
    await expect(signIn(p, last)).rejects.toMatchObject({ code: 'mfa_invalid' });
    // Already set up with this number.
    await expect(enrollSmsMfa(context, password)).rejects.toMatchObject({ status: 409 });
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
      const answer = h.provider, reply = answer.getMockImplementation()!;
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
    const clearPerson = () => query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-sms-send:${p.id}`)]);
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
    vi.stubEnv('SYSTEM_SMS_OTP_HOURLY_LIMIT', '1');
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'owner@bodhinox.test');
    expect(await startCodeChallenge((await person()).id)).toBe(true);
    // Another workspace: its own quarter is untouched, the hour over all is full.
    for (let i = 0; i < 2; i += 1) expect(await startCodeChallenge((await elsewhere()).id)).toBe(false);
    expect(sent).toHaveLength(11);
    // The platform owner hears of it once in the hour, without anything about a person.
    await vi.waitFor(() => expect(h.mail).toHaveBeenCalledTimes(1));
    expect(h.mail.mock.calls[0][0]).toMatchObject({ to: ['owner@bodhinox.test'], text: expect.stringContaining('limit of 1 sign-in codes by SMS') });
  });

  it('codes to a number nobody confirmed have their own limits and never use up those of sign-ins', async () => {
    const victim = await person();
    const listing = async () => {
      const p = await person(null);
      await list(p.id, victim.phone);
      return contextOf(await signIn(p));
    };
    const b = await listing();
    expect((await enrollSmsMfa(b, password)).sent).toBe(true);
    for (const expected of [true, true, false]) {
      await age(b.userId);
      expect(await sendEmailCodeForSession(b)).toBe(expected);
    }
    // Three a day for the number, whoever lists it; its owner still signs in.
    expect((await enrollSmsMfa(await listing(), password)).sent).toBe(false);
    expect(sent).toHaveLength(3);
    await expect(signIn(victim)).rejects.toMatchObject(asks(true));

    // Five a day for a person over several numbers, also from someone whose second step is SMS already.
    const roaming = await person('sms', ['ROAM-ONE']);
    const r = await contextOf(await signIn(roaming, 'ROAM-ONE'));
    for (let i = 0; i < 6; i += 1) {
      await query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-sms-send:${roaming.id}`)]);
      await list(roaming.id, newPhone());
      expect((await enrollSmsMfa(r, password)).sent, String(i)).toBe(i < 5);
    }
    await query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-sms-send:${roaming.id}`)]);
    await expect(signIn(roaming)).rejects.toMatchObject(asks(true));

    // The workspace's twenty a day, and the hourly limit over all workspaces.
    const accountKey = hashToken(`mfa-sms-new-account:${t.a.accountId}`);
    const fresh = async () => {
      const p = await person(null);
      await list(p.id, p.phone);
      return contextOf(await signIn(p));
    };
    await query('UPDATE auth_rate_limits SET attempts=20 WHERE key=$1', [accountKey]);
    expect((await enrollSmsMfa(await fresh(), password)).sent).toBe(false);
    await query('DELETE FROM auth_rate_limits WHERE key=$1', [accountKey]);
    await clearGlobalCap();
    expect((await enrollSmsMfa(await fresh(), password)).sent).toBe(true);
    await query('UPDATE auth_rate_limits SET attempts=50 WHERE key=$1', [hashToken('mfa-sms-new-global:application')]);
    expect((await enrollSmsMfa(await fresh(), password)).sent).toBe(false);
    expect(await startCodeChallenge((await person()).id)).toBe(true);
  });

  it('people who confirmed the same number, and one workspace, cannot use up the codes of the others', async () => {
    // Twelve people with one SIM, five codes each: twenty a day for the number.
    const sim = newPhone(), gang: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const p = await person(null);
      gang.push(p.id);
      await list(p.id, sim, true);
      await query(`INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes,whatsapp_phone,whatsapp_account_id) VALUES($1,'sms','',now(),'{}',$2,$3)`, [p.id, sim, t.a.accountId]);
    }
    for (const id of gang) for (let i = 0; i < 5; i += 1) { await startCodeChallenge(id); await age(id); }
    expect(sent.filter((m) => m.to === sim)).toHaveLength(20);

    // A quarter of the hour's codes for one workspace, whatever the numbers.
    await clearGlobalCap();
    vi.stubEnv('SYSTEM_SMS_OTP_HOURLY_LIMIT', '8');
    const own: boolean[] = [];
    for (let i = 0; i < 4; i += 1) own.push(await startCodeChallenge((await person()).id));
    expect(own).toEqual([true, true, false, false]);
    await expect(signIn(await elsewhere())).rejects.toMatchObject(asks(true));
  });

  it('a try that another limit refuses does not use up the person\'s own codes', async () => {
    vi.stubEnv('SYSTEM_SMS_OTP_HOURLY_LIMIT', '1');
    expect(await startCodeChallenge((await person()).id)).toBe(true);
    const p = await elsewhere();
    for (let i = 0; i < 11; i += 1) expect(await startCodeChallenge(p.id)).toBe(false);
    expect(await query('SELECT 1 FROM auth_rate_limits WHERE key = ANY($1)', [[`mfa-sms-send:${p.id}`, `mfa-sms-phone:${p.id}:${p.phone}`, `mfa-sms-number:${p.phone}`].map(hashToken)])).toEqual([]);
    await clearGlobalCap();
    expect(await startCodeChallenge(p.id)).toBe(true);
    expect(sent.filter((m) => m.to === p.phone)).toHaveLength(1);
  });

  it('eight guesses at once count as five, and a code never works for someone else', async () => {
    const p = await person(), other = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const c = code();
    await expect(signIn(other, c)).rejects.toMatchObject({ code: 'mfa_invalid' });
    await Promise.allSettled(Array.from({ length: 8 }, () => signIn(p, wrong(c))));
    expect((await challenges(p.id))[0].attempts).toBe(5);
    await expect(signIn(p, c)).rejects.toMatchObject({ code: 'mfa_invalid' });
  });

  it('step-up, turning it off and a password reset ask for the SMS code', async () => {
    const p = await person('sms', ['STEP-ONE']);
    const s = await signIn(p, 'STEP-ONE');
    await sendEmailCodeForSession(await contextOf(s));
    expect((await handleAuthPost(request(s, '/api/auth/mfa-step-up', { code: code() }), 'mfa-step-up')).status).toBe(200);
    // That code is used up.
    expect((await handleAuthPost(request(s, '/api/auth/mfa-disable', { currentPassword: password, code: code() }), 'mfa-disable')).status).toBe(401);
    const token = randomUUID() + randomUUID();
    await query("INSERT INTO auth_verifications(user_id,purpose,token_hash,expires_at) VALUES($1,'reset',$2,now()+interval '1 hour')", [p.id, hashToken(token)]);
    await age(p.id);
    await expect(resetPassword(token, `${password}x`)).rejects.toMatchObject(asks(true));
    await resetPassword(token, `${password}x`, code());
    await expect(login({ email: p.email, password: `${password}x` }, { userAgent: null, ip: '203.0.113.9' })).rejects.toMatchObject({ code: 'mfa_required' });
  });

  it('with an authenticator app only, refusing SMS as well gives no new grace', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    const owner = t.a.users.owner, before = await query("SELECT now()+interval '1 day' AS due");
    await query("INSERT INTO account_security_settings(account_id,require_mfa,require_mfa_from,mfa_allow_email,mfa_allow_sms,updated_by) VALUES($1,true,$3,false,true,$2)", [t.a.accountId, owner.userId, before[0].due]);
    try {
      const saved = await saveMfaRule({ accountId: t.a.accountId, role: 'owner', userId: owner.userId }, { requireMfa: true, allowEmail: false, allowSms: false }, true);
      expect(saved).toMatchObject({ allowSms: false, graceEndsAt: before[0].due.toISOString() });
    } finally { await query('DELETE FROM account_security_settings WHERE account_id=$1', [t.a.accountId]); }
  });

  it('a changed number takes over only when the member confirms it; the old one keeps working until then', async () => {
    const p = await person('sms', ['KEEP-ONE']);
    const s = await signIn(p, 'KEEP-ONE');
    const context = await contextOf(s);
    const next = newPhone();
    await list(p.id, next);
    expect((await getMfaInfo(context)).sms).toEqual({ available: true, phoneEnding: next.slice(-2), needsConfirmation: true, phoneSupported: true });
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(sent.at(-1)!.to).toBe(p.phone);
    const oldCode = code();
    // Without the password step nothing goes to the new number, and no code moves the second step to it.
    await expect(sendEmailCodeForSession(context, 'new-number')).rejects.toMatchObject({ status: 400 });
    await expect(verifyMfaEnrollment(context, oldCode)).rejects.toMatchObject({ status: 400 });

    expect(await enrollSmsMfa(context, password)).toEqual({ method: 'sms', sent: true });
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
    expect((await getMfaInfo(context)).sms?.needsConfirmation).toBe(false);
  });

  it('a number changed while the member is setting up is refused, and nothing changes', async () => {
    const p = await person(null);
    const context = await contextOf(await signIn(p));
    await list(p.id, p.phone);
    expect((await enrollSmsMfa(context, password)).sent).toBe(true);
    await list(p.id, newPhone());
    await expect(verifyMfaEnrollment(context, code())).rejects.toMatchObject({ status: 409, code: 'login_phone_changed' });
    expect(await factorOf(p.id)).toMatchObject({ verified: false });
    expect(await challenges(p.id)).toMatchObject([{ used: false }]);
    expect((await signIn(p)).accessToken).toBeTruthy();
  });

  it('after the number was removed, the member signs in with a recovery code and confirms a new one', async () => {
    const p = await person('sms', ['GONE-ONE']);
    await query('DELETE FROM auth_member_phones WHERE user_id=$1', [p.id]);
    await query('UPDATE auth_mfa_factors SET whatsapp_phone=NULL WHERE user_id=$1', [p.id]);
    await expect(signIn(p)).rejects.toMatchObject(asks(false));
    const context = await contextOf(await signIn(p, 'GONE-ONE'));
    const next = newPhone();
    await list(p.id, next);
    expect((await getMfaInfo(context)).sms?.needsConfirmation).toBe(true);
    expect((await enrollSmsMfa(context, password)).sent).toBe(true);
    await verifyMfaEnrollment(context, code());
    expect(await factorOf(p.id)).toMatchObject({ kind: 'sms', phone: next, verified: true });
  });

  it('switching to an authenticator keeps SMS codes working until the app is confirmed', async () => {
    const p = await person('sms', ['SWITCH-ONE']);
    const context = await contextOf(await signIn(p, 'SWITCH-ONE'));
    const { secret } = await enrollMfa(context, password);
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect((await signIn(p, code())).accessToken).toBeTruthy();
    await verifyMfaEnrollment(context, await generate({ secret }));
    expect(await factorOf(p.id)).toEqual({ kind: 'totp', phone: null, account: null, verified: true });
    await expect(signIn(p)).rejects.toMatchObject({ code: 'mfa_required', method: 'totp' });
  });

  it('asks the provider for exactly the approved text, and logs nothing about the person or the key', async () => {
    const logged: string[] = [];
    for (const level of ['error', 'warn', 'log', 'info'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.stack : JSON.stringify(a))).join(' ')); });
    const p = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const [address, init, options] = h.provider.mock.calls[0];
    expect(address).toBe('https://api.in.exotel.com/v1/Accounts/bodhinox1/Sms/send.json');
    expect(options).toEqual({ timeoutMs: 8000 });
    expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({ From: 'BODHNX', To: `+${p.phone}`, Body: `${code()} is your Bodhinox sign-in code. Do not share it.`,
      EncodingType: 'plain', DltEntityId: SYSTEM.SYSTEM_SMS_DLT_ENTITY_ID, DltTemplateId: SYSTEM.SYSTEM_SMS_DLT_TEMPLATE_ID, SmsType: 'transactional' });
    outcome = 'refused';
    await expect(signIn(await person())).rejects.toMatchObject(asks(false));
    outcome = 'timeout';
    await expect(signIn(await person())).rejects.toMatchObject(asks(false));
    const text = logged.join('\n');
    expect(text).toContain('sms code not accepted');
    for (const secret of [...sent.flatMap((m) => [m.to, m.to.slice(2), m.code]), SYSTEM.SYSTEM_SMS_API_KEY, SYSTEM.SYSTEM_SMS_API_TOKEN]) expect(text).not.toContain(secret);
    // Nothing of a workspace is involved.
    expect(await query("SELECT 1 FROM sms_messages WHERE account_id=$1", [t.a.accountId])).toHaveLength(0);
  });

  it('a number outside India is told to use another way, and no code is tried', async () => {
    const p = await person(null, []);
    const context = await contextOf(await signIn(p));
    await list(p.id, '6581234567');
    expect((await getMfaInfo(context)).sms).toMatchObject({ phoneEnding: '67', phoneSupported: false });
    await expect(enrollSmsMfa(context, password)).rejects.toMatchObject({ status: 409, code: 'login_phone_not_indian' });
    expect(await factorOf(p.id)).toBeUndefined();

    // Someone who uses SMS already: the list changes to such a number after they confirmed who they are.
    const user = await person('sms', ['ABROAD-ONE']);
    const session = await contextOf(await signIn(user, 'ABROAD-ONE'));
    await list(user.id, newPhone());
    expect((await enrollSmsMfa(session, password)).sent).toBe(true);
    await list(user.id, '6581234567');
    await expect(sendEmailCodeForSession(session, 'new-number')).rejects.toMatchObject({ code: 'login_phone_not_indian' });
    await expect(signIn(user)).rejects.toMatchObject(asks(true));
    expect(sent.at(-1)!.to).toBe(user.phone);
  });

  it('a code by SMS and one on WhatsApp never stand in for each other, and one kind does not replace the other', async () => {
    const p = await person(null);
    const context = await contextOf(await signIn(p));
    await list(p.id, p.phone);
    expect((await enrollSmsMfa(context, password)).sent).toBe(true);
    await query("UPDATE auth_mfa_challenges SET channel='whatsapp' WHERE user_id=$1", [p.id]);
    await expect(verifyMfaEnrollment(context, code())).rejects.toMatchObject({ code: 'mfa_invalid' });
    await query("UPDATE auth_mfa_challenges SET channel='sms' WHERE user_id=$1", [p.id]);
    await verifyMfaEnrollment(context, code());
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', 'true');
    for (const [name, value] of Object.entries({ PHONE_NUMBER_ID: '106540352242922', TOKEN: 'token', OTP_TEMPLATE: 'login_code' })) vi.stubEnv(`SYSTEM_WHATSAPP_${name}`, value);
    await expect(enrollWhatsAppMfa(context, password)).rejects.toMatchObject({ status: 409 });
    expect(await factorOf(p.id)).toMatchObject({ kind: 'sms', verified: true });
    const other = await person('whatsapp', ['STAYS-ONE']);
    await expect(enrollSmsMfa(await contextOf(await signIn(other, 'STAYS-ONE')), password)).rejects.toMatchObject({ status: 409 });
  });

  it('Google sign-in needs the code too', async () => {
    const g = await person();
    const identity = { subject: `g-${randomUUID()}`, email: g.email, name: 'Phone person' };
    await query("INSERT INTO auth_identities(user_id,provider,subject,email) VALUES($1,'google',$2,$3)", [g.id, identity.subject, g.email]);
    expect(await signInWithGoogle(identity, null)).toEqual({ kind: 'mfa', userId: g.id, method: 'sms', sent: true });
    await age(g.id);
    await query('UPDATE auth_rate_limits SET attempts=5 WHERE key=$1', [hashToken(`mfa-sms-send:${g.id}`)]);
    expect(await signInWithGoogle(identity, null)).toEqual({ kind: 'mfa', userId: g.id, method: 'sms', sent: false, limited: true });
  });

  it('the login phone works with only SMS codes on: another member\'s number is out of reach, and removing it stops codes at once', async () => {
    const owner = t.a.users.owner, p = await person('sms', ['PHONE-ONE']);
    await query('UPDATE auth_users SET password_hash=$2 WHERE id = ANY($1::uuid[])', [[owner.userId, t.b.users.owner.userId], await hashPassword(password)]);
    const url = `/api/account/members/${p.id}/login-phone`, params = { params: Promise.resolve({ id: p.id }) };
    const read = async () => (await phoneGET(await signedRequest(owner, 'GET', url), params)).json();
    expect(await read()).toEqual({ phone: `+${p.phone}`, status: 'confirmed', usesWhatsApp: false, usesSms: true });
    // The other workspace's owner, and the member themselves, cannot change it.
    const elsewhere = await phonePUT(await signedRequest(t.b.users.owner, 'PUT', url, { phone: '+919876500001', currentPassword: password }), params);
    expect(elsewhere.status).toBe(404);
    const self = request(await signIn(p, 'PHONE-ONE'), url);
    expect((await phoneGET(self, params)).status).toBe(403);

    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const last = code();
    const removed = await phonePUT(await signedRequest(owner, 'PUT', url, { phone: null, currentPassword: password }), params);
    expect(await removed.json()).toEqual({ phone: null, status: 'none', usesWhatsApp: false });
    await expect(signIn(p, last)).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(signIn(p)).rejects.toMatchObject(asks(false));
    expect(sent).toHaveLength(1);
    vi.stubEnv('MFA_SMS_CODE_ENABLED', '');
    expect((await phoneGET(await signedRequest(owner, 'GET', url), params)).status).toBe(404);
  });

  it('the owner can refuse codes by SMS for the team: no new ones, setup at the next sign-in, and back again with a code', async () => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    const owner = t.a.users.owner, url = '/api/account/security/mfa';
    const put = async (body: unknown) => {
      const response = await rulePUT(await signedRequest(owner, 'PUT', url, body));
      return { status: response.status, body: await response.json() };
    };
    const factor = async (kind: 'sms' | 'totp', recovery: string[] = []) => {
      await query(`INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes) VALUES($1,$2,$3,now(),$4)
      ON CONFLICT(user_id) DO UPDATE SET kind=EXCLUDED.kind,secret_encrypted=EXCLUDED.secret_encrypted,recovery_hashes=EXCLUDED.recovery_hashes`,
      [owner.userId, kind, kind === 'totp' ? encryptMfaSecret(generateSecret()) : '', recovery.map(hashToken)]);
      await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [owner.userId]);
    };
    const saved = async () => (await query('SELECT mfa_allow_email AS email,mfa_allow_sms AS sms,require_mfa_from>now() AS grace FROM account_security_settings WHERE account_id=$1', [t.a.accountId]))[0];
    const graceIn = (days: number) => query("UPDATE account_security_settings SET require_mfa_from=now()+$2::int*interval '1 day' WHERE account_id=$1", [t.a.accountId, days]);
    try {
      expect(await (await ruleGET(await signedRequest(owner, 'GET', url))).json()).toMatchObject({ requireMfa: false, allowEmail: true, allowSms: true });
      const p = await person('sms', ['TEAM-ONE', 'TEAM-TWO', 'TEAM-THREE', 'TEAM-FOUR']);
      const inside = await signIn(p, 'TEAM-ONE');
      expect(inside.enrollmentOnly).toBeFalsy();
      const fresh = await person(null);
      await list(fresh.id, fresh.phone);
      const context = await contextOf(await signIn(fresh));

      // An owner whose own second step is SMS cannot refuse it.
      await factor('sms');
      expect((await put({ requireMfa: true, allowEmail: true, allowSms: false })).body.error.code).toBe('owner_mfa_required');
      await factor('totp', ['OWNER-ONE', 'OWNER-TWO', 'OWNER-THREE']);
      expect((await put({ requireMfa: true, allowEmail: true })).body).toMatchObject({ requireMfa: true, allowSms: true });
      // Stricter inside the grace: a full new one.
      await graceIn(1);
      const strict = await put({ requireMfa: true, allowEmail: true, allowSms: false });
      expect(strict.body).toMatchObject({ allowEmail: true, allowSms: false });
      expect(Date.parse(strict.body.graceEndsAt)).toBeGreaterThan(Date.now() + 6 * 86_400_000);
      await graceIn(-1);
      // Not thrown out in the middle of a session, whatever the rule; held at the next sign-in.
      expect(await resolveSession(request(inside))).toMatchObject({ userId: p.id });
      const held = await signIn(p, 'TEAM-TWO');
      expect(held.enrollmentOnly).toBe(true);
      expect((await getMfaInfo(await contextOf(held))).policy).toMatchObject({ satisfied: false, enforced: true, allowEmail: true, allowSms: false });
      await expect(enrollSmsMfa(context, password)).rejects.toMatchObject({ status: 403, code: 'mfa_sms_not_allowed' });
      // Codes on WhatsApp and by email are not touched by it.
      expect((await signIn(await person('whatsapp', ['KEEPS-ONE']), 'KEEPS-ONE')).enrollmentOnly).toBeFalsy();

      // A change that does not name SMS leaves it, and never lets the held session go.
      expect((await put({ requireMfa: true, allowEmail: false })).body).toMatchObject({ allowEmail: false, allowSms: false });
      expect((await put({ requireMfa: true, allowEmail: true, mfaCode: 'OWNER-ONE' })).body).toMatchObject({ allowEmail: true, allowSms: false });
      expect(await resolveSession(request(held))).toBeNull();
      expect((await put({ requireMfa: true, allowEmail: true, allowSms: true })).body.error.code).toBe('mfa_required');
      expect(await saved()).toMatchObject({ sms: false });
      expect((await put({ requireMfa: true, allowEmail: true, allowSms: true, mfaCode: 'OWNER-TWO' })).body).toMatchObject({ allowSms: true });
      expect(await resolveSession(request(held))).toMatchObject({ userId: p.id });
      expect((await signIn(p, 'TEAM-THREE')).enrollmentOnly).toBeFalsy();
      const audit = await query("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='account.mfa_requirement_updated' ORDER BY created_at", [t.a.accountId]);
      expect(audit.slice(-5).map((a) => a.metadata.allow_sms)).toEqual([undefined, false, undefined, undefined, true]);
      expect(await query('SELECT 1 FROM account_security_settings WHERE account_id=$1', [t.b.accountId])).toHaveLength(0);
    } finally {
      await query('DELETE FROM account_security_settings WHERE account_id=$1', [t.a.accountId]);
      await query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [owner.userId]);
    }
  });

  it('with the switch off nothing new answers, and people who use codes by SMS are still asked for one and get it', async () => {
    vi.stubEnv('MFA_SMS_CODE_ENABLED', '');
    const p = await person(null);
    await list(p.id, p.phone);
    const s = await signIn(p);
    expect(await (await handleAuthGet(request(s), 'mfa')).json()).toEqual({ enabled: false, passwordSet: true });
    for (const [action, body] of [['mfa-enroll', { currentPassword: password, method: 'sms' }], ['mfa-email-send', {}]] as const)
      expect((await handleAuthPost(request(s, `/api/auth/${action}`, body), action)).status, action).toBe(404);
    expect(sent).toHaveLength(0);

    const before = await person('sms', ['OFF-ONE']);
    await expect(signIn(before)).rejects.toMatchObject(asks(true));
    const inside = await signIn(before, code());
    expect(await getMfaInfo(await contextOf(inside))).toEqual({ enabled: true, method: 'sms' });
    for (const name of Object.keys(SYSTEM)) vi.stubEnv(name, '');
    await expect(signIn(before)).rejects.toMatchObject(asks(false));
    expect(sent).toHaveLength(1);
    expect((await signIn(before, 'OFF-ONE')).accessToken).toBeTruthy();
    vi.stubEnv('MFA_SMS_CODE_ENABLED', 'true');
    await expect(enrollSmsMfa(await contextOf(s), password)).rejects.toMatchObject({ status: 503, code: 'sms_unavailable' });
  });
});
