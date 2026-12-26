// [TEN-01][SEC-03] A03 (202) on a real PostgreSQL through the real routes: an invite sent by email. The mail server is a stub;
// no email leaves.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
const smtp = vi.hoisted(() => ({ sendMail: vi.fn(), close: vi.fn(), use: vi.fn() }));
vi.mock('nodemailer', () => ({ default: { createTransport: () => smtp } }));

import { hashInviteToken } from '@/lib/auth/invitations';
import { disconnectDatabases } from '@/lib/db/prisma';
import { RATE_LIMITS, rateLimitStorageKey } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { GET, POST } from './route';

const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
const URL = '/api/account/invitations';
const TO = 'new.person@customer.example';
const SHORT = 'n•••@customer.example';
type Mail = { from: string; to: { name: string; address: string }; subject: string; text: string };

describe.skipIf(!fixtureDatabaseUrls())('[TEN-01] invite by email (A03 202, real database)', { timeout: 120_000 }, () => {
  let pair: TenantPair, a: TenantFixture, b: TenantFixture;
  let owner: FixtureUser, admin: FixtureUser;
  const logs: unknown[][] = [];

  const invite = async (body: Record<string, unknown>, user = admin, headers: Record<string, string> = {}) => {
    const request = await signedRequest(user, 'POST', URL, { role: 'agent', expiresInDays: 7, ...body });
    for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
    const res = await callRoute(POST, request);
    return { status: res.status, body: await res.json() };
  };
  const list = async (user = admin) => (await callRoute(GET, await signedRequest(user, 'GET', URL))).json();
  const mails = () => smtp.sendMail.mock.calls.map(([mail]) => mail as Mail);
  const invites = (account = a.accountId) => q('SELECT token_hash, role, label FROM account_invitations WHERE account_id=$1 ORDER BY created_at', [account]);
  const budgetKey = (span: 'hour' | 'day', account: string) =>
    rateLimitStorageKey(`invite-email:${span}:${account}`, RATE_LIMITS[span === 'hour' ? 'inviteEmailHour' : 'inviteEmailDay'].windowMs);
  const recipientKey = (address: string) => rateLimitStorageKey(`invite-email:to:${address}`, RATE_LIMITS.inviteEmailRecipient.windowMs);
  const used = (span: 'hour' | 'day', attempts: number, account = a.accountId) => q(`INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,$2,now() + interval '30 minutes')
    ON CONFLICT (key) DO UPDATE SET attempts=EXCLUDED.attempts, reset_at=EXCLUDED.reset_at`, [budgetKey(span, account), attempts]);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'a03invite' });
    ({ a, b } = pair);
    ({ owner, admin } = a.users);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('INVITE_EMAIL_ENABLED', 'true');
    vi.stubEnv('SMTP_URL', 'smtp://mail.invalid');
    vi.stubEnv('AUTH_EMAIL_FROM', 'Bodhinox <no-reply@example.invalid>');
    smtp.sendMail.mockReset().mockResolvedValue({});
    logs.length = 0;
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args); });
    await q('DELETE FROM account_invitations WHERE account_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
    await q('DELETE FROM auth_rate_limits WHERE key=ANY($1::text[])', [[...[a, b].flatMap((t) => [budgetKey('hour', t.accountId), budgetKey('day', t.accountId)]), recipientKey(TO),
      ...[owner, admin, b.users.admin].map((u) => rateLimitStorageKey(`admin:inviteCreate:${u.userId}`, RATE_LIMITS.adminAction.windowMs))]]);
    await q('UPDATE accounts SET name=$2, default_language=NULL, is_demo=false WHERE id=$1', [a.accountId, 'Asha Store']);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) {
      await q('DELETE FROM jobs WHERE tenant_id=ANY($1::uuid[])', [[a.accountId, b.accountId]]);
      await cleanupTenants([a.accountId, b.accountId]);
    }
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('saves the invite, sends one email with the link, role, workspace and end date, and names the invite by the shortened address', async () => {
    const res = await invite({ send_to_email: ` ${TO} ` });
    expect(res).toMatchObject({ status: 201, body: { email: { sent: true }, expiresInDays: 7, invitation: { role: 'agent', label: SHORT } } });
    expect(await invites()).toEqual([{ token_hash: hashInviteToken(res.body.token), role: 'agent', label: SHORT }]);
    expect(JSON.stringify(await q('SELECT to_jsonb(i) AS row FROM account_invitations i WHERE account_id=$1', [a.accountId]))).not.toContain(TO);
    const [mail] = mails();
    expect(mails()).toHaveLength(1);
    expect(mail).toMatchObject({ from: 'Bodhinox <no-reply@example.invalid>', to: { name: '', address: TO }, subject: 'Invitation to join "Asha Store" on Bodhinox Connect' });
    expect(mail.text).toContain(`${process.env.APP_URL}/join/${res.body.token}`);
    expect(mail.text).toContain('Role: Agent');
    expect(mail.text).toContain(String(new Date(res.body.invitation.expires_at).getUTCFullYear()));
    expect(mail).not.toHaveProperty('html');
    // A label stays as typed; the list has it, never the link.
    await invite({ send_to_email: TO, label: 'Ravi' });
    expect((await list()).invitations.map((i: { label: string }) => i.label).sort()).toEqual(['Ravi', SHORT]);
    expect(await q('SELECT 1 FROM jobs WHERE tenant_id=$1 AND payload::text LIKE $2', [a.accountId, '%join%'])).toEqual([]);
  });

  it('uses only the configured address in the email, whatever host the request names', async () => {
    const res = await invite({ send_to_email: TO }, admin, { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' });
    expect(res.status).toBe(201);
    expect(mails()[0].text).not.toContain('evil.example');
    expect(mails()[0].text).toContain(`${process.env.APP_URL}/join/`);
  });

  it.each([['two addresses', 'a@x.example, b@x.example'], ['a list', ['a@x.example']], ['no address', 'ravi'], ['a header line', 'a@x.example\nBcc: b@x.example'], ['a number', 5]])('refuses %s and creates nothing', async (_label, value) => {
    const res = await invite({ send_to_email: value });
    expect(res).toEqual({ status: 400, body: { error: expect.any(String), code: 'invalid_email' } });
    expect([await invites(), mails()]).toEqual([[], []]);
  });

  it.each(['', null])('without an address (%j) answers as before', async (value) => {
    const res = await invite({ send_to_email: value });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['expiresInDays', 'invitation', 'token', 'url']);
    expect([res.body.invitation.label, mails()]).toEqual([null, []]);
  });

  it('keeps the invite when the mail server is down, and tells so', async () => {
    smtp.sendMail.mockRejectedValue(Object.assign(new Error(`550 ${TO} rejected`), { code: 'ECONNREFUSED', responseCode: 550 }));
    const res = await invite({ send_to_email: TO });
    expect(res).toMatchObject({ status: 201, body: { email: { sent: false, code: 'failed' }, url: expect.stringContaining('/join/') } });
    expect(await invites()).toHaveLength(1);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('never writes the address or the link to a log, an audit entry or a job', async () => {
    const first = await invite({ send_to_email: TO });
    smtp.sendMail.mockRejectedValue(Object.assign(new Error(`550 ${TO} rejected`), { code: 'EENVELOPE', response: `550 ${TO}` }));
    const second = await invite({ send_to_email: TO });
    const text = JSON.stringify(logs, (_key, value) => (value instanceof Error ? `${value.name} ${value.message} ${value.stack}` : value));
    const stored = JSON.stringify([await q('SELECT to_jsonb(l) AS row FROM audit_logs l WHERE account_id=$1', [a.accountId]), await q('SELECT to_jsonb(j) AS row FROM jobs j WHERE tenant_id=$1', [a.accountId]),
      await q('SELECT key FROM auth_rate_limits')]);
    for (const secret of [TO, first.body.token, second.body.token]) {
      expect(text).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
  });

  it('answers the same whether the address has an account or not', async () => {
    const shape = async (address: string) => {
      const { status, body } = await invite({ send_to_email: address });
      return { status, keys: Object.keys(body).sort(), email: body.email, subject: mails().at(-1)!.subject };
    };
    expect(await shape(b.users.agent.email)).toEqual(await shape('nobody@customer.example'));
  });

  it('sends at most 20 in an hour, also with several at once and by two admins; the invites stay valid', async () => {
    await used('hour', 17);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => invite({ send_to_email: `p${i}@customer.example` }, i % 2 ? admin : owner)));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(201));
    expect(results.filter((r) => r.body.email.sent)).toHaveLength(3);
    expect(results.filter((r) => !r.body.email.sent).map((r) => r.body.email)).toEqual(Array(3).fill({ sent: false, code: 'limit' }));
    expect([mails().length, (await invites()).length]).toEqual([3, 6]);
    // Another workspace has its own count.
    expect((await invite({ send_to_email: TO }, b.users.admin)).body.email).toEqual({ sent: true });
  });

  it('sends at most 3 in a day to one address, from all workspaces together, in any case', async () => {
    for (const [user, to] of [[admin, TO], [b.users.admin, TO.toUpperCase()], [owner, 'New.Person@Customer.example']] as const)
      expect((await invite({ send_to_email: to }, user)).body.email).toEqual({ sent: true });
    for (const user of [admin, b.users.admin]) {
      const res = await invite({ send_to_email: TO }, user);
      expect(res).toMatchObject({ status: 201, body: { email: { sent: false, code: 'limit' }, url: expect.stringContaining('/join/') } });
    }
    expect(mails()).toHaveLength(3);
    expect((await invite({ send_to_email: 'other@customer.example' })).body.email).toEqual({ sent: true });
    // The count is kept under a hash.
    expect(JSON.stringify(await q('SELECT key FROM auth_rate_limits')).toLowerCase()).not.toContain(TO);
    expect(await q('SELECT attempts FROM auth_rate_limits WHERE key=$1', [recipientKey(TO)])).toEqual([{ attempts: 4 }]);
  });

  it('sends at most 50 in a day', async () => {
    await used('day', 49);
    expect((await invite({ send_to_email: TO })).body.email).toEqual({ sent: true });
    expect((await invite({ send_to_email: TO })).body.email).toEqual({ sent: false, code: 'limit' });
  });

  it('keeps the limit per admin: the 31st invite in a minute is refused', async () => {
    await q("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,30,now() + interval '1 minute')", [rateLimitStorageKey(`admin:inviteCreate:${admin.userId}`, RATE_LIMITS.adminAction.windowMs)]);
    expect((await invite({ send_to_email: TO })).status).toBe(429);
    expect([await invites(), mails()]).toEqual([[], []]);
  });

  it('counts a seat once and sends nothing when the plan is full', async () => {
    const plan = `a03_${a.accountId.slice(0, 8)}`;
    const [{ n }] = await q<{ n: number }>('SELECT count(*)::int AS n FROM account_memberships WHERE account_id=$1', [a.accountId]);
    await q("INSERT INTO plans(id,name,features,limits) VALUES($1,'Seats','{}',$2)", [plan, JSON.stringify({ seats: n + 2 })]);
    await q("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,$2,'active') ON CONFLICT (account_id) DO UPDATE SET plan_id=EXCLUDED.plan_id, status='active'", [a.accountId, plan]);
    try {
      expect([(await invite({ send_to_email: TO })).status, (await invite({ send_to_email: TO })).status]).toEqual([201, 201]);
      expect((await invite({ send_to_email: TO })).status).toBe(402);
      expect([mails().length, (await invites()).length]).toEqual([2, 2]);
    } finally {
      await q('DELETE FROM account_subscriptions WHERE account_id=$1', [a.accountId]);
      await q('DELETE FROM plans WHERE id=$1', [plan]);
    }
  });

  it('writes in the workspace language and shows its name as text, without a link in it', async () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    await q("UPDATE accounts SET name=$2, default_language='hi' WHERE id=$1", [a.accountId, '<b>Win</b> www.evil.example\nBcc: x']);
    await invite({ send_to_email: TO, role: 'admin' });
    const [mail] = mails();
    expect(mail.subject).toBe('Bodhinox Connect पर "<b>Win</b> www. evil. example Bcc: x" से जुड़ने का आमंत्रण');
    expect(mail.text).toContain('भूमिका: एडमिन');
    expect(mail.text.match(/https?:\/\/\S+/g)).toHaveLength(1);
  });

  it.each([['the mail server', 'SMTP_URL'], ['the sender', 'AUTH_EMAIL_FROM'], ['the app address', 'APP_URL']])('tells the screens when %s is not configured, and still creates the invite', async (_label, name) => {
    expect((await list()).email_available).toBe(true);
    // The request itself needs the app's address: it is taken away only for the answer.
    const request = await signedRequest(admin, 'POST', URL, { role: 'agent', send_to_email: TO }), read = await signedRequest(admin, 'GET', URL);
    vi.stubEnv(name, '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect((await (await callRoute(GET, read)).json()).email_available).toBe(false);
    const { sendInviteEmail } = await import('@/lib/auth/invite-email');
    if (name === 'APP_URL') expect(await sendInviteEmail(admin.context, { to: TO, token: 'T', role: 'agent', expiresAt: new Date() })).toEqual({ sent: false, code: 'unavailable' });
    else expect((await (await callRoute(POST, request)).json()).email).toEqual({ sent: false, code: 'unavailable' });
    expect(mails()).toEqual([]);
  });

  it('sends nothing from the demo workspace', async () => {
    await q('UPDATE accounts SET is_demo=true WHERE id=$1', [a.accountId]);
    try {
      expect((await list()).email_available).toBe(false);
      expect((await invite({ send_to_email: TO })).body.email).toEqual({ sent: false, code: 'unavailable' });
      expect(mails()).toEqual([]);
    } finally {
      await q('UPDATE accounts SET is_demo=false WHERE id=$1', [a.accountId]);
    }
  });

  it('is for admins only', async () => {
    for (const user of [a.users.agent, a.users.viewer]) expect((await invite({ send_to_email: TO }, user)).status).toBe(403);
    expect([await invites(), mails()]).toEqual([[], []]);
  });

  it('with the switch off, ignores the address and answers exactly as before', async () => {
    vi.stubEnv('INVITE_EMAIL_ENABLED', '');
    for (const value of [TO, 'not an address', ['x']]) {
      const res = await invite({ send_to_email: value });
      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(['expiresInDays', 'invitation', 'token', 'url']);
      expect(res.body.invitation.label).toBeNull();
    }
    expect(Object.keys(await list())).toEqual(['invitations']);
    expect(mails()).toEqual([]);
  });
});
