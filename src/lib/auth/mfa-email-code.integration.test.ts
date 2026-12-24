// v1.4-q on PostgreSQL (identity role): sign-in codes by email. Only the mail transport is fake.
import { randomUUID } from 'node:crypto';
import { generateSecret } from 'otplib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mail = vi.hoisted(() => ({ sent: [] as { to: string; subject: string; text: string }[], fail: false }));
vi.mock('./email', async (original) => ({
  ...(await original<typeof import('./email')>()),
  sendAuthEmail: async (message: { to: string; subject: string; text: string }) => {
    if (mail.fail) throw new Error(`smtp refused ${message.to}`);
    mail.sent.push(message);
  },
}));
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, type TenantPair } from '@/test/tenancy/fixtures';
import { cookieNames } from './cookies';
import { hashToken, randomToken } from './csrf';
import { encryptMfaSecret, enrollEmailMfa, startEmailChallenge, verifyMfaEnrollment } from './mfa';
import { hashPassword } from './password';
import { login, resetPassword } from './service';
import { resolveSession } from './session';

const password = 'A-long-test-password-42';

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-q] sign-in codes by email', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  async function person(kind: 'email' | 'totp' | null = 'email'): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Code person',$3,now())`, [id, email, await hashPassword(password)]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, id]);
    if (kind) await query('INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at) VALUES($1,$2,$3,now())',
      [id, kind, kind === 'totp' ? encryptMfaSecret(generateSecret()) : '']);
    return { id, email };
  }
  const signIn = (p: { email: string }, mfaCode?: string) => login({ email: p.email, password, mfaCode }, { userAgent: null, ip: '203.0.113.9' });
  const codeIn = (index = -1) => mail.sent.at(index)!.text.match(/\b\d{6}\b/)![0];
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const challenges = (userId: string) => query('SELECT id,attempts,consumed_at IS NOT NULL AS used FROM auth_mfa_challenges WHERE user_id=$1 ORDER BY created_at', [userId]);
  const sessions = async (userId: string) => (await query('SELECT count(*)::int AS n FROM auth_sessions WHERE user_id=$1', [userId]))[0].n;
  const asks = (sent: boolean) => ({ code: 'mfa_required', method: 'email', sent });
  /** Past the one-minute gap. */
  const age = (userId: string) => query("UPDATE auth_mfa_challenges SET created_at=created_at-interval '2 minutes' WHERE user_id=$1", [userId]);

  beforeAll(async () => {
    t = await createTenantPair({ label: 'mfacode' });
    await ensureFixtureAuthEnv();
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv('MFA_TEAM_ENFORCEMENT_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://code.integration.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'crm@example.invalid');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', 'cd'.repeat(32));
    mail.sent = [];
    mail.fail = false;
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

  it('the right password sends a code; it signs in once, and is stored only as a hash', async () => {
    const p = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(mail.sent).toMatchObject([{ to: p.email }]);
    const code = codeIn();
    expect(mail.sent[0].subject).not.toContain(code);
    const [stored] = await query('SELECT * FROM auth_mfa_challenges WHERE user_id=$1', [p.id]);
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(stored.code_hash).toMatch(/^[a-f0-9]{64}$/);
    expect((await signIn(p, code)).accessToken).toBeTruthy();
    expect(await challenges(p.id)).toMatchObject([{ used: true }]);
    await expect(signIn(p, code)).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await sessions(p.id)).toBe(1);
  });

  it('a wrong password sends nothing', async () => {
    const p = await person();
    await expect(login({ email: p.email, password: `${password}x` }, { userAgent: null, ip: null })).rejects.toMatchObject({ status: 401 });
    expect(mail.sent).toHaveLength(0);
    expect(await challenges(p.id)).toHaveLength(0);
  });

  it('refuses an expired code, and the right one after five wrong tries', async () => {
    const p = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const code = codeIn();
    for (let i = 0; i < 5; i += 1) await expect(signIn(p, wrong(code))).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(signIn(p, code)).rejects.toMatchObject({ code: 'mfa_invalid' });
    // The count survived the rolled-back sign-ins.
    expect(await challenges(p.id)).toMatchObject([{ attempts: 5, used: false }]);
    expect(await sessions(p.id)).toBe(0);

    const late = await person();
    await expect(signIn(late)).rejects.toMatchObject(asks(true));
    await query("UPDATE auth_mfa_challenges SET created_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute' WHERE user_id=$1", [late.id]);
    await expect(signIn(late, codeIn())).rejects.toMatchObject({ code: 'mfa_invalid' });
  });

  it('asking twice within a minute sends one email; a later code ends the earlier one', async () => {
    const p = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(mail.sent).toHaveLength(1);
    await age(p.id);
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    expect(mail.sent).toHaveLength(2);
    expect(await challenges(p.id)).toMatchObject([{ used: true }, { used: false }]);
    if (codeIn(0) !== codeIn(1)) await expect(signIn(p, codeIn(0))).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect((await signIn(p, codeIn(1))).accessToken).toBeTruthy();
  });

  it('sends at most five in 15 minutes, says when nothing went out, and logs no code or address', async () => {
    const logged: string[] = [];
    for (const level of ['error', 'warn', 'log', 'info'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.stack : JSON.stringify(a))).join(' ')); });
    const p = await person();
    for (let i = 0; i < 5; i += 1) {
      expect(await startEmailChallenge(p.id, t.a.accountId)).toBe(true);
      await age(p.id);
    }
    await expect(signIn(p)).rejects.toMatchObject(asks(false));
    expect(mail.sent).toHaveLength(5);

    const q = await person();
    mail.fail = true;
    await expect(signIn(q)).rejects.toMatchObject(asks(false));
    expect(await challenges(q.id)).toMatchObject([{ used: true }]);
    expect(logged.length).toBeGreaterThan(0);
    const text = logged.join('\n');
    for (const secret of [p.email, q.email, ...mail.sent.map((m) => m.text.match(/\b\d{6}\b/)![0])]) expect(text).not.toContain(secret);
  });

  it('never emails a code to someone whose second step is an authenticator', async () => {
    const p = await person('totp');
    const refused = await signIn(p).catch((error) => error);
    expect(refused).toMatchObject({ code: 'mfa_required', method: 'totp' });
    expect(refused.sent).toBeUndefined();
    expect(await startEmailChallenge(p.id)).toBe(false);
    expect(mail.sent).toHaveLength(0);
  });

  it('two sign-ins at once with one code give one session', async () => {
    const p = await person();
    await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const results = await Promise.allSettled([signIn(p, codeIn()), signIn(p, codeIn())]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await sessions(p.id)).toBe(1);
  });

  it('a burst of wrong codes on a small pool finishes, and counts every try up to five', async () => {
    const guessed = await person(), others = await Promise.all([person(), person(), person(), person()]);
    for (const p of [guessed, ...others]) await expect(signIn(p)).rejects.toMatchObject(asks(true));
    const codeOf = (p: { email: string }) => mail.sent.find((m) => m.to === p.email)!.text.match(/\b\d{6}\b/)![0];
    // A new client with two connections: a sign-in that needed a second one would wait for itself.
    await disconnectDatabases();
    vi.stubEnv('DB_POOL_SIZE', '2');
    try {
      const tries = [...Array.from({ length: 8 }, () => guessed), ...others];
      const results = await Promise.allSettled(tries.map((p) => signIn(p, wrong(codeOf(p)))));
      expect(results.map((r) => r.status === 'rejected' && r.reason.code)).toEqual(tries.map(() => 'mfa_invalid'));
      expect(await challenges(guessed.id)).toMatchObject([{ attempts: 5, used: false }]);
      for (const p of others) expect(await challenges(p.id)).toMatchObject([{ attempts: 1, used: false }]);
      await expect(signIn(guessed, codeOf(guessed))).rejects.toMatchObject({ code: 'mfa_invalid' });
      expect((await signIn(others[0], codeOf(others[0]))).accessToken).toBeTruthy();
    } finally {
      await disconnectDatabases();
    }
  });

  it('sets up codes by email from a signed-in session', async () => {
    const p = await person(null);
    const s = await signIn(p);
    const context = (await resolveSession(new Request(new URL('/api/auth/mfa', process.env.APP_URL), {
      headers: { cookie: `${cookieNames().access}=${encodeURIComponent(s.accessToken)}` } })))!;
    await expect(enrollEmailMfa(context, 'not-the-password')).rejects.toMatchObject({ status: 401 });
    expect(await enrollEmailMfa(context, password)).toEqual({ method: 'email', sent: true });
    await expect(verifyMfaEnrollment(context, wrong(codeIn()))).rejects.toMatchObject({ code: 'mfa_invalid' });
    const recovery = await verifyMfaEnrollment(context, codeIn());
    expect(recovery).toHaveLength(10);
    await expect(signIn(p)).rejects.toMatchObject({ code: 'mfa_required', method: 'email' });
    expect((await signIn(p, recovery[0])).accessToken).toBeTruthy();
  });

  it('a password reset link is proof of the mailbox for email codes, never for an authenticator', async () => {
    const reset = async (userId: string) => {
      const token = randomToken();
      await query("INSERT INTO auth_verifications(user_id,purpose,token_hash,expires_at) VALUES($1,'reset',$2,now()+interval '1 hour')", [userId, hashToken(token)]);
      return resetPassword(token, 'Another-long-password-42');
    };
    await expect(reset((await person('email')).id)).resolves.toBeUndefined();
    await expect(reset((await person('totp')).id)).rejects.toMatchObject({ code: 'mfa_required' });
    expect(mail.sent).toHaveLength(0);
  });
});
