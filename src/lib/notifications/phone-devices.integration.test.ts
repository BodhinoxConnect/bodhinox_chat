// The phone routes on PostgreSQL through real sessions, row rules and roles: whose phone it is, when it goes away, and
// that its token stays a secret. Every phone here signs in for itself and sends its token in the header, as the app does.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { hashToken } from '@/lib/auth/csrf';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const PATH = '/api/notifications/devices';
type Device = { id: string; platform: string; name: string | null; enabled: boolean; this_device: boolean; last_seen_at: string };
type Answer = { status: number; text: string; body: { available?: boolean; devices: Device[]; device: Device; code?: string } };

describe.skipIf(!fixtureDatabaseUrls())('phones for push alerts on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const q = (sql: string, values: unknown[] = []) => fixtureOwnerPool().query(sql, values);
  const newToken = () => `fcm:${randomUUID()}`;
  const stored = async (token: string) => (await q(
    'SELECT id, account_id, user_id, session_id, enabled, token_enc FROM push_devices WHERE token_hash=$1', [hashToken(token)])).rows;
  const phonesOf = async (user: FixtureUser, accountId = user.context.accountId) => Number((await q(
    'SELECT count(*) AS n FROM push_devices WHERE account_id=$1 AND user_id=$2', [accountId, user.userId])).rows[0].n);

  async function call(method: string, access: string, body?: unknown, id?: string): Promise<Answer> {
    const routes = id ? await import('@/app/api/notifications/devices/[id]/route') : await import('@/app/api/notifications/devices/route');
    const handler = (routes as unknown as Record<string, Parameters<typeof callRoute<{ id: string }>>[0]>)[method];
    const response = await callRoute(handler, new Request(`https://crm.tenancy.test${PATH}${id ? `/${id}` : ''}`, {
      method, headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), { id: id ?? '' });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  }

  /** The app on one phone: signed in, with its own push token. */
  async function signIn(user: FixtureUser, accountId = user.context.accountId) {
    const { issueSession } = await import('@/lib/auth/service');
    const { resolveSession } = await import('@/lib/auth/session');
    const open = async (access: string) => (await resolveSession(new Request('https://crm.tenancy.test/', { headers: { authorization: `Bearer ${access}` } })))!;
    const app = { access: (await issueSession(user.userId, { method: 'password', accountId })).accessToken, token: newToken() };
    return Object.assign(app, {
      context: () => open(app.access),
      register: (token = app.token) => call('POST', app.access, { platform: 'android', token, deviceName: 'Test phone', appVersion: '1.0.0' }),
      list: async () => (await call('GET', app.access)).body.devices,
    });
  }

  beforeAll(async () => {
    await ensureFixtureAuthEnv();
    pair = await createTenantPair({ label: 'phones' });
    // The agent of A also works in B.
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [pair.b.accountId, pair.a.users.agent.userId]);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('PHONE_PUSH_ENABLED', 'true');
    await q('DELETE FROM push_devices WHERE account_id = ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('registers a phone, finds it again, and turns it off, on and out', async () => {
    const app = await signIn(pair.a.users.viewer);
    const first = await app.register();
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ device: { id: expect.any(String), platform: 'android', name: 'Test phone', enabled: true, this_device: true, last_seen_at: expect.any(String) } });
    const { id } = first.body.device;
    const other = await signIn(pair.a.users.viewer);
    expect((await call('PATCH', other.access, { enabled: false }, id)).body.device).toMatchObject({ id, enabled: false, this_device: false });
    // The same phone after a new sign-in keeps its row, which now belongs to that session.
    expect((await other.register(app.token)).body.device).toMatchObject({ id, enabled: true, this_device: true });
    expect(await app.list()).toEqual([expect.objectContaining({ id, this_device: false })]);
    expect((await call('DELETE', app.access, undefined, id)).body).toEqual({ removed: true });
    expect((await call('DELETE', app.access, undefined, id)).status).toBe(404);
    expect(await other.list()).toEqual([]);
  });

  it('keeps the token out of every answer, every log and the app role\'s reach, and stores it encrypted', async () => {
    const logged: unknown[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args); });
    const app = await signIn(pair.a.users.agent);
    const posted = await app.register();
    const answers = [posted, await call('GET', app.access), await call('PATCH', app.access, { enabled: true }, posted.body.device.id),
      await call('POST', app.access, { platform: 'web', token: app.token })];
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 400]);
    const [row] = await stored(app.token);
    for (const secret of [app.token, hashToken(app.token), row.token_enc]) {
      for (const { text } of answers) expect(text).not.toContain(secret);
      expect(JSON.stringify(logged)).not.toContain(secret);
    }
    expect(row.token_enc).not.toContain(app.token);
    expect(decrypt(row.token_enc)).toBe(app.token);
    await expect(withTenant(pair.a.users.agent.context, (tx) => tx.$queryRaw`SELECT token_enc FROM push_devices`)).rejects.toThrow(/permission denied/);
  });

  it('shows and changes a phone only for its own member in its own workspace', async () => {
    const mine = await signIn(pair.a.users.agent);
    const { id } = (await mine.register()).body.device;
    // A colleague of a higher role, another workspace's owner, and the same person in the other workspace.
    for (const app of [await signIn(pair.a.users.owner), await signIn(pair.b.users.owner), await signIn(pair.a.users.agent, pair.b.accountId)]) {
      expect(await app.list()).toEqual([]);
      expect((await call('PATCH', app.access, { enabled: false }, id)).status).toBe(404);
      expect((await call('DELETE', app.access, undefined, id)).status).toBe(404);
    }
    expect(await stored(mine.token)).toEqual([expect.objectContaining({ id, enabled: true })]);

    // The row rules alone hold it too, whatever a query asks for.
    const everywhere = (context: FixtureUser['context']) => withTenant(context, async (tx) => [
      (await tx.$queryRaw<unknown[]>`SELECT id FROM push_devices`).length,
      await tx.$executeRaw`UPDATE push_devices SET enabled=false`, await tx.$executeRaw`DELETE FROM push_devices`]);
    expect(await everywhere(pair.a.users.owner.context)).toEqual([0, 0, 0]);
    expect(await everywhere(pair.b.users.owner.context)).toEqual([0, 0, 0]);
    await expect(withTenant(pair.a.users.agent.context, (tx) => tx.$executeRaw`UPDATE push_devices SET account_id=${pair.b.accountId}::uuid`)).rejects.toThrow(/permission denied/);
    await expect(withTenant(pair.a.users.agent.context, (tx) => tx.$executeRaw`INSERT INTO push_devices(account_id,user_id,session_id,platform,token_enc,token_hash)
      SELECT account_id,user_id,gen_random_uuid(),'ios','x',${hashToken('x')} FROM push_devices`)).rejects.toThrow(/permission denied/);

    // The worker role in another workspace reaches the row only by naming its token's hash.
    const asWorker = (hash: string) => withTenant({ accountId: pair.b.accountId }, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.push_token_hash', ${hash}, true)`;
      return (await tx.$queryRaw<unknown[]>`SELECT id FROM push_devices`).length;
    }, getWorkerPrisma());
    expect(await asWorker('')).toBe(0);
    expect(await asWorker(hashToken('another'))).toBe(0);
    expect(await asWorker(hashToken(mine.token))).toBe(1);
  });

  it('two workspaces, two members, one phone: it belongs to the one who registered last', async () => {
    const first = await signIn(pair.a.users.agent), second = await signIn(pair.b.users.agent);
    await first.register();
    expect((await second.register(first.token)).status).toBe(200);
    expect(await stored(first.token)).toEqual([expect.objectContaining({ account_id: pair.b.accountId, user_id: pair.b.users.agent.userId })]);
    expect(await first.list()).toEqual([]);
    expect(await second.list()).toHaveLength(1);
    // Two colleagues in one workspace, the same.
    const colleague = await signIn(pair.b.users.admin);
    await colleague.register(first.token);
    expect(await stored(first.token)).toEqual([expect.objectContaining({ account_id: pair.b.accountId, user_id: pair.b.users.admin.userId })]);
    expect(await second.list()).toEqual([]);
  });

  it('one member, two workspaces: the phone follows the workspace it registered in last', async () => {
    const { switchTenant } = await import('@/lib/auth/service');
    const app = await signIn(pair.a.users.agent);
    await app.register();
    app.access = (await switchTenant(await app.context(), pair.b.accountId)).accessToken;
    expect(await app.list()).toEqual([]);
    expect((await app.register()).body.device).toMatchObject({ enabled: true, this_device: true });
    expect(await stored(app.token)).toEqual([expect.objectContaining({ account_id: pair.b.accountId, user_id: pair.a.users.agent.userId })]);
    // The token was renewed while the member was in the other workspace: still one phone.
    app.access = (await switchTenant(await app.context(), pair.a.accountId)).accessToken;
    const renewed = newToken();
    await app.register(renewed);
    expect(await stored(app.token)).toEqual([]);
    expect(await stored(renewed)).toEqual([expect.objectContaining({ account_id: pair.a.accountId })]);
  });

  it('two members register one phone at the same moment: one row stays', async () => {
    const one = await signIn(pair.a.users.agent), two = await signIn(pair.b.users.agent), token = newToken();
    const answers = await Promise.all([one.register(token), two.register(token)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect(await stored(token)).toHaveLength(1);
  });

  it('refuses the 11th phone, but never one the server already knows', async () => {
    const user = pair.a.users.agent;
    const apps = [];
    for (let i = 0; i < 9; i++) apps.push(await signIn(user));
    for (const app of apps) expect((await app.register()).status).toBe(200);
    // Two more at the same moment: only one fits.
    const pairOfNew = [await signIn(user), await signIn(user)];
    const answers = await Promise.all(pairOfNew.map((app) => app.register()));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
    expect(answers.find((a) => a.status === 409)?.text).toBe('{"error":"device_limit","code":"device_limit"}');
    expect(await phonesOf(user)).toBe(10);

    // Known: the same phone again, and one whose token was renewed (it takes the place of the old one).
    expect((await apps[0].register()).status).toBe(200);
    expect((await apps[1].register(newToken())).status).toBe(200);
    expect(await phonesOf(user)).toBe(10);
    // The limit is for one workspace.
    const elsewhere = await signIn(user, pair.b.accountId);
    expect((await elsewhere.register()).status).toBe(200);
    // Known from another member: refusing it would leave their alerts on this phone.
    const before = await signIn(pair.b.users.agent), here = await signIn(user);
    await before.register();
    expect((await here.register(before.token)).status).toBe(200);
    expect(await phonesOf(pair.b.users.agent)).toBe(0);
    // A phone whose sign-in has expired makes room.
    await q('DELETE FROM push_devices WHERE token_hash=$1', [hashToken(before.token)]);
    const late = await signIn(user);
    expect((await late.register()).status).toBe(409);
    await q("UPDATE auth_sessions SET expires_at=now()-interval '1 minute' WHERE id=$1", [(await stored(apps[2].token))[0].session_id]);
    expect((await late.register()).status).toBe(200);
    expect(await stored(apps[2].token)).toEqual([]);
  });

  it('forgets a phone with its sign-in: signed out, ended from the list, password changed, expired', async () => {
    const { revokeSessions, updatePassword } = await import('@/lib/auth/service');
    const { revokeDeviceSession, revokeOtherDeviceSessions } = await import('@/lib/auth/device-sessions');
    const { hashPassword } = await import('@/lib/auth/password');
    const user = pair.a.users.admin;
    const start = async () => {
      const app = await signIn(user), other = await signIn(user);
      await app.register();
      await other.register();
      return { app, other, context: await app.context() };
    };

    let { app, other, context } = await start();
    await revokeSessions(context);
    expect([(await stored(app.token)).length, (await stored(other.token)).length]).toEqual([0, 1]);
    // A signed-out phone cannot come back, even while its session is still cached.
    expect((await app.register()).status).toBe(401);
    expect(await stored(app.token)).toEqual([]);

    ({ app, other, context } = await start());
    await revokeDeviceSession(context, (await other.context()).sessionId);
    expect([(await stored(app.token)).length, (await stored(other.token)).length]).toEqual([1, 0]);
    await other.register();
    await revokeOtherDeviceSessions(context);
    expect(await phonesOf(user)).toBe(1);

    ({ context } = await start());
    await revokeSessions(context, true);
    expect(await phonesOf(user)).toBe(0);

    ({ context } = await start());
    await q('UPDATE auth_users SET password_hash=$2 WHERE id=$1', [user.userId, await hashPassword('Old-made-up-pass-1')]);
    await updatePassword(context, 'New-made-up-pass-2', 'Old-made-up-pass-1');
    expect(await phonesOf(user)).toBe(0);

    ({ app, other, context } = await start());
    await q('DELETE FROM auth_sessions WHERE id=$1', [context.sessionId]); // The daily clean-up of expired sessions.
    expect([(await stored(app.token)).length, (await stored(other.token)).length]).toEqual([0, 1]);
  });

  it('refuses a session that ended while its identity was still cached', async () => {
    const { requireSession } = await import('@/lib/auth/session');
    const { registerPhone } = await import('./phone-devices');
    const app = await signIn(pair.a.users.owner);
    const context = await requireSession(new Request('https://crm.tenancy.test/', { headers: { authorization: `Bearer ${app.access}` } }));
    await q('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1', [context.sessionId]);
    await expect(registerPhone(context, { platform: 'ios', token: app.token, deviceName: null, appVersion: null })).rejects.toMatchObject({ status: 401 });
    expect(await stored(app.token)).toEqual([]);
  });

  it('leaves no phone behind when a sign-out and a registration meet', async () => {
    const { revokeSessions } = await import('@/lib/auth/service');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (let i = 0; i < 8; i++) {
      const app = await signIn(pair.b.users.viewer), context = await app.context();
      if (i % 2) await app.register();
      await Promise.all([app.register(), revokeSessions(context)]);
      expect(await stored(app.token)).toEqual([]);
    }
  });

  it('forgets the phones of a member who is removed or leaves, and only in that workspace', async () => {
    const { executeMembershipRpc, leaveAccount } = await import('@/lib/repositories/memberships');
    const user = pair.a.users.agent;
    const inA = await signIn(user), inB = await signIn(user, pair.b.accountId), owner = await signIn(pair.b.users.owner);
    for (const app of [inA, inB, owner]) await app.register();
    await executeMembershipRpc('remove_account_member', { p_user_id: user.userId }, pair.b.users.owner.context as Parameters<typeof executeMembershipRpc>[2]);
    expect([await phonesOf(user, pair.b.accountId), await phonesOf(user), await phonesOf(pair.b.users.owner)]).toEqual([0, 1, 1]);
    expect((await inB.register()).status).toBe(401);

    // Leaving keeps the session (it moves to the next workspace), so the membership takes the phone along.
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [pair.b.accountId, user.userId]);
    const again = await signIn(user, pair.b.accountId);
    await again.register();
    await leaveAccount(await again.context());
    expect([await phonesOf(user, pair.b.accountId), await phonesOf(user)]).toEqual([0, 1]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [pair.b.accountId, user.userId]);
  });

  it('while the switch is off, says so and changes nothing; signing out still forgets the phone', async () => {
    const { revokeSessions } = await import('@/lib/auth/service');
    const app = await signIn(pair.a.users.viewer);
    const { id } = (await app.register()).body.device;
    vi.stubEnv('PHONE_PUSH_ENABLED', '');
    const list = await call('GET', app.access);
    expect([list.status, list.body]).toEqual([200, { available: false, devices: [] }]);
    for (const answer of [await app.register(newToken()), await call('PATCH', app.access, { enabled: false }, id), await call('DELETE', app.access, undefined, id)])
      expect([answer.status, answer.body]).toEqual([404, { error: 'push_disabled', code: 'push_disabled' }]);
    expect(await stored(app.token)).toEqual([expect.objectContaining({ id, enabled: true })]);
    await revokeSessions(await app.context());
    expect(await stored(app.token)).toEqual([]);
  });

  it('needs a session, and from a browser the CSRF token too', async () => {
    const { GET, POST } = await import('@/app/api/notifications/devices/route');
    expect((await GET(new Request(`https://crm.tenancy.test${PATH}`))).status).toBe(401);
    const body = { platform: 'android', token: newToken() };
    const forged = await signedRequest(pair.a.users.viewer, 'POST', PATH, body, { omitCsrf: true });
    expect((await POST(forged)).status).toBe(403);
    expect(await stored(body.token)).toEqual([]);
  });
});
