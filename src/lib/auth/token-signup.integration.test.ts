// Phone app sign-up, forgot password and resend verification (TOKEN_SIGNUP_ENABLED) on the real database.
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import { exportPKCS8, exportSPKI, generateKeyPair } from 'jose';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ send: vi.fn(), background: [] as Promise<unknown>[] }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => ({ sendMail: h.send, close: vi.fn() }) } }));
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: Promise<unknown>) => { h.background.push(work); },
}));
import { GET as openLink } from '@/app/auth/callback/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cookieNames } from './cookies';
import { hashToken, randomToken } from './csrf';
import { handleAuthPost } from './http';
import { hashPassword } from './password';
import { requireSession } from './session';
import { verifyEmailToken } from './service';

config({ path: '.env.test', quiet: true });
const connectionString = process.env.TEST_AUTH_DATABASE_URL;
const ownerUrl = process.env.TEST_DATABASE_URL;
const origin = 'https://token-signup.integration.test';
const password = 'A-long-test-password-42';
const run = randomUUID().slice(0, 8);
let count = 0;
const newAddress = (label = 'new') => `s18-${run}-${label}-${count++}@example.invalid`;

type Kind = 'unknown' | 'verified' | 'unverified' | 'disabled';
const KINDS: Kind[] = ['unknown', 'verified', 'unverified', 'disabled'];
const ACTIONS = ['token-signup', 'token-reset-request', 'token-verify-request'];
const bodyOf = (action: string, email: string) =>
  action === 'token-signup' ? { email, password, fullName: 'New person', workspaceName: 'Phone shop' } : { email };

describe.skipIf(!connectionString || !ownerUrl)('phone app sign-up on the real database', () => {
  let db: pg.Client;
  let passwordHash: string;

  function post(action: string, body: object, headers: Record<string, string> = {}) {
    return handleAuthPost(new Request(`${origin}/api/auth/${action}`, {
      method: 'POST',
      // Every request from another address, so only the limit under test counts.
      headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`, ...headers },
      body: JSON.stringify(body),
    }), action);
  }
  const app = (action: string, body: object) => post(action, { clientMode: 'token', ...body });
  function website(action: string, body: object) {
    const csrf = randomToken();
    return post(action, body, { origin, cookie: `${cookieNames().csrf}=${csrf}`, 'x-csrf-token': csrf });
  }
  const settle = () => Promise.all(h.background.splice(0));
  async function address(kind: Kind) {
    const email = newAddress(kind);
    if (kind !== 'unknown')
      await db.query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at,disabled_at) VALUES($1,$2,'Known person',$3,$4,$5)`,
        [randomUUID(), email, passwordHash, kind === 'unverified' ? null : new Date(), kind === 'disabled' ? new Date() : null]);
    return email;
  }
  const userOf = async (email: string) => (await db.query('SELECT * FROM auth_users WHERE email=$1', [email])).rows[0];
  const linkTo = (email: string) => {
    const mail = h.send.mock.calls.findLast(([message]) => message.to === email)?.[0] as { text: string };
    return new URL(mail.text.match(/https:\/\/\S+\/auth\/callback\S+/)![0]);
  };
  /** Everything the caller can see. */
  const seen = async (response: Response) => ({ status: response.status, headers: [...response.headers], body: await response.json() });

  beforeAll(async () => {
    process.env.AUTH_DATABASE_URL = connectionString;
    process.env.APP_URL = origin;
    process.env.SMTP_URL = 'smtp://token-signup.integration.invalid';
    process.env.AUTH_EMAIL_FROM = 'integration@example.invalid';
    process.env.AUTH_JWT_ISSUER = origin;
    process.env.AUTH_JWT_AUDIENCE = 'token-signup-integration';
    process.env.AUTH_JWT_KID = 'ephemeral-integration-key';
    process.env.AUTH_MFA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    const keys = await generateKeyPair('RS256', { extractable: true });
    process.env.AUTH_JWT_PRIVATE_KEY = await exportPKCS8(keys.privateKey);
    process.env.AUTH_JWT_PUBLIC_KEY = await exportSPKI(keys.publicKey);
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    passwordHash = await hashPassword(password);
  }, 30_000);
  beforeEach(async () => {
    vi.stubEnv('TOKEN_SIGNUP_ENABLED', 'true');
    vi.stubEnv('TERMS_VERSION', '');
    h.send.mockResolvedValue({ accepted: ['integration'] });
    await db.query('DELETE FROM auth_rate_limits WHERE key = ANY($1)',
      [['signup', 'reset-request', 'verify-request', 'token-login'].map((action) => hashToken(`global-${action}:application`))]);
  });
  afterEach(async () => {
    await settle();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    h.send.mockReset();
  });
  afterAll(async () => {
    const users = (await db.query('SELECT id FROM auth_users WHERE email LIKE $1', [`s18-${run}-%`])).rows.map((row) => row.id);
    await db.query('DELETE FROM accounts WHERE owner_user_id = ANY($1::uuid[])', [users]);
    await db.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [users]);
    await db.end();
    await disconnectDatabases();
  });

  describe.each(ACTIONS)('%s', (action) => {
    it('answers every kind of address the same while the email is still being sent', async () => {
      let sent = () => {};
      h.send.mockReturnValue(new Promise<void>((resolve) => { sent = resolve; }));
      const answers = [];
      for (const kind of KINDS) answers.push(await seen(await app(action, bodyOf(action, await address(kind)))));
      sent();
      expect(answers[0]).toMatchObject({ status: 200, body: { ok: true } });
      for (const answer of answers) expect(answer).toEqual(answers[0]);
      await settle();
      // The mails did go out, one per address that should get one.
      const expected = { 'token-signup': 3, 'token-reset-request': 1, 'token-verify-request': 1 }[action];
      expect(h.send).toHaveBeenCalledTimes(expected!);
    }, 30_000);
    it('answers every kind of address the same when the email cannot be sent', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      h.send.mockRejectedValue(new Error('mail server refused s18'));
      for (const kind of KINDS) {
        const email = await address(kind);
        const answer = await app(action, bodyOf(action, email));
        expect([kind, answer.status, await answer.json()]).toEqual([kind, 200, { ok: true }]);
        await settle();
        expect(JSON.stringify(log.mock.calls)).not.toContain(email);
      }
      expect(h.send).toHaveBeenCalled();
    }, 30_000);
    it('allows five an hour per address, together with the website, whether the address exists or not', async () => {
      const web = action.slice('token-'.length);
      const outcomes = [];
      for (const kind of KINDS) {
        const email = await address(kind);
        const statuses = [];
        for (let n = 0; n < 6; n++)
          statuses.push((await (n % 2 ? website(web, bodyOf(action, email)) : app(action, bodyOf(action, email.toUpperCase())))).status);
        const refused = await app(action, bodyOf(action, email));
        outcomes.push([statuses, await seen(refused)]);
        await settle();
      }
      expect(outcomes[0]).toMatchObject([[200, 200, 200, 200, 200, 429], { status: 429, body: { error: { code: 'rate_limited' } } }]);
      for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]);
    }, 60_000);
  });

  it('a new sign-up gets the website\'s starting plan and no session; its link leads back to the app, where sign-in then works', async () => {
    const [phone, web] = [newAddress('phone'), newAddress('web')];
    expect((await app('token-signup', bodyOf('token-signup', phone))).status).toBe(200);
    await settle();
    expect((await website('signup', bodyOf('token-signup', web))).status).toBe(200);
    const workspace = async (email: string) => (await db.query(`
      SELECT a.name, m.role, s.plan_id, s.status, s.plan_version_id, s.trial_ends_at IS NOT NULL AS trial,
        (SELECT count(*)::int FROM auth_sessions x WHERE x.user_id=u.id) AS sessions
      FROM auth_users u JOIN accounts a ON a.owner_user_id=u.id JOIN account_memberships m ON m.account_id=a.id AND m.user_id=u.id
        LEFT JOIN account_subscriptions s ON s.account_id=a.id WHERE u.email=$1`, [email])).rows;
    const made = await workspace(phone);
    expect(made).toEqual([expect.objectContaining({ name: 'Phone shop', role: 'owner', sessions: 0 })]);
    expect(made[0].plan_id).toBeTruthy();
    expect(made).toEqual(await workspace(web));

    const login = () => app('token-login', { email: phone, password });
    expect((await (await login()).json()).error.code).toBe('email_unverified');
    const link = linkTo(phone);
    const opened = await openLink(new Request(link));
    expect(opened.headers.get('location')).toBe('/verify-email?next=%2Fdashboard%3Ffrom%3Dapp');
    await verifyEmailToken(link.searchParams.get('token')!, password);
    const tokens = await (await login()).json();
    const session = await requireSession(new Request(`${origin}/api/contacts`, { headers: { authorization: `Bearer ${tokens.access_token}` } }));
    expect(session.role).toBe('owner');
  }, 30_000);
  it('a sign-up on an existing address changes neither its password nor its name, and makes no workspace', async () => {
    const email = await address('verified');
    const before = await userOf(email);
    expect((await app('token-signup', { ...bodyOf('token-signup', email), password: 'Another-password-77' })).status).toBe(200);
    await settle();
    expect(await userOf(email)).toEqual(before);
    expect((await db.query('SELECT 1 FROM accounts WHERE owner_user_id=$1', [before.id])).rowCount).toBe(0);
  });
  it('the reset link opens the website\'s page, marked for the app', async () => {
    const email = await address('verified');
    await app('token-reset-request', { email });
    await settle();
    const opened = await openLink(new Request(linkTo(email)));
    expect(opened.headers.get('location')).toBe('/reset-password?from=app');
    expect(opened.headers.get('set-cookie')).toContain('HttpOnly');
  });
  it.each([
    ['a weak password', { password: 'short' }, 400, 'weak_password'],
    ['a blank name', { fullName: '   ' }, 400, 'auth_error'],
    ['a business name that is too long', { workspaceName: 'x'.repeat(150) }, 400, 'auth_error'],
    ['an invitation', { invite: 'a'.repeat(43) }, 400, 'invalid_input'],
  ])('refuses %s like the website, for known and unknown addresses, and creates nothing', async (_label, change, status, code) => {
    for (const kind of ['unknown', 'verified'] as const) {
      const email = await address(kind);
      const answer = await app('token-signup', { ...bodyOf('token-signup', email), ...change });
      expect([kind, answer.status, (await answer.json()).error.code]).toEqual([kind, status, code]);
      await settle();
      if (kind === 'unknown') expect(await userOf(email)).toBeUndefined();
    }
    expect(h.send).not.toHaveBeenCalled();
  });
  it('asks for the terms while they are required, and stores the accepted version', async () => {
    vi.stubEnv('TERMS_VERSION', '2026-12');
    for (const kind of ['unknown', 'verified'] as const) {
      const email = await address(kind);
      for (const termsVersion of [undefined, '2025-01']) {
        const answer = await app('token-signup', { ...bodyOf('token-signup', email), termsVersion });
        expect([kind, answer.status, (await answer.json()).error]).toEqual([kind, 409, expect.objectContaining({ code: 'terms_required', termsVersion: '2026-12' })]);
      }
      await settle();
      if (kind === 'unknown') expect(await userOf(email)).toBeUndefined();
      expect((await app('token-signup', { ...bodyOf('token-signup', email), termsVersion: '2026-12' })).status).toBe(200);
      await settle();
      if (kind === 'unknown') expect(await userOf(email)).toMatchObject({ terms_version: '2026-12', terms_accepted_at: expect.any(Date) });
    }
  });
  it('off: 404, and nothing is created or counted', async () => {
    vi.stubEnv('TOKEN_SIGNUP_ENABLED', '');
    const email = newAddress();
    for (const action of ACTIONS) expect((await app(action, bodyOf(action, email))).status).toBe(404);
    expect(await userOf(email)).toBeUndefined();
    expect((await db.query('SELECT 1 FROM auth_rate_limits WHERE key=$1', [hashToken('global-signup:application')])).rowCount).toBe(0);
  });
});
