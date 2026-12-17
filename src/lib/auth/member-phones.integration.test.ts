// v1.4-r on PostgreSQL: who may set a member's login phone, through the route. Only Meta (fetch) is fake.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, PUT } from '@/app/api/account/members/[id]/login-phone/route';
import { disconnectDatabases } from '@/lib/db/prisma';
import { RATE_LIMITS, rateLimitStorageKey } from '@/lib/rate-limit';
import { cleanupTenants, closeFixture, createTenantPair, ensureFixtureAuthEnv, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantFixture, type TenantPair } from '@/test/tenancy/fixtures';
import { hashToken } from './csrf';
import { handleAuthPost } from './http';
import { hashPassword } from './password';
import { login } from './service';

const currentPassword = 'A-long-test-password-42';
const PHONE = '+919812345601', OTHER = '+919812345602';

describe.skipIf(!fixtureDatabaseUrls())('[v1.4-r] login phones of members', { timeout: 120_000 }, () => {
  let t: TenantPair;
  const users: string[] = [];
  const query = async (sql: string, params: unknown[] = []) => (await fixtureOwnerPool().query(sql, params)).rows;
  const fetchMock = vi.fn();
  const url = (id: string) => `/api/account/members/${id}/login-phone`;
  const get = async (user: FixtureUser, id: string) => {
    const response = await GET(await signedRequest(user, 'GET', url(id)), { params: Promise.resolve({ id }) });
    return { status: response.status, body: await response.json() };
  };
  const put = async (user: FixtureUser, id: string, body: Record<string, unknown>, options = {}) => {
    // These tests make more calls than one person may in 15 minutes, and in one minute.
    await query('DELETE FROM auth_rate_limits WHERE key = ANY($1)', [[hashToken(`login-phone:${user.userId}`),
      rateLimitStorageKey(`loginPhone:${user.userId}`, RATE_LIMITS.adminAction.windowMs)]]);
    const response = await PUT(await signedRequest(user, 'PUT', url(id), { currentPassword, ...body }, options), { params: Promise.resolve({ id }) });
    return { status: response.status, body: await response.json() };
  };
  const rows = (userId: string) => query('SELECT account_id,phone FROM auth_member_phones WHERE user_id=$1 ORDER BY phone', [userId]);
  const audits = (userId: string) => query("SELECT action,user_id,metadata FROM audit_logs WHERE resource_id=$1 AND action LIKE 'member.login_phone%' ORDER BY created_at", [userId]);
  async function member(accounts: TenantFixture[] = [t.a], role = 'agent'): Promise<{ id: string; email: string }> {
    const id = randomUUID(), email = `${id}@example.invalid`;
    users.push(id);
    await query("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Listed person',$3,now())", [id, email, await hashPassword(currentPassword)]);
    for (const account of accounts) await query('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3)', [account.accountId, id, role]);
    return { id, email };
  }
  const factor = (userId: string, phone: string, accountId: string, recovery: string[] = []) => query(
    `INSERT INTO auth_mfa_factors(user_id,kind,secret_encrypted,verified_at,recovery_hashes,whatsapp_phone,whatsapp_account_id) VALUES($1,'whatsapp','',now(),$2,$3,$4)`,
    [userId, recovery.map(hashToken), phone.slice(1), accountId]);
  const factorPhone = async (userId: string) => (await query('SELECT whatsapp_phone AS phone FROM auth_mfa_factors WHERE user_id=$1 AND verified_at IS NOT NULL', [userId]))[0]?.phone;

  beforeAll(async () => {
    t = await createTenantPair({ label: 'loginphone' });
    await ensureFixtureAuthEnv();
    const hash = await hashPassword(currentPassword);
    for (const fixture of [t.a, t.b]) for (const user of Object.values(fixture.users))
      await query('UPDATE auth_users SET password_hash=$2 WHERE id=$1', [user.userId, hash]);
  }, 120_000);
  beforeEach(() => {
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', 'true');
    vi.stubEnv('AUTH_MFA_ENCRYPTION_KEY', 'fa'.repeat(32));
    vi.stubEnv('SYSTEM_WHATSAPP_PHONE_NUMBER_ID', '106540352242922');
    vi.stubEnv('SYSTEM_WHATSAPP_TOKEN', 'system-token');
    vi.stubEnv('SYSTEM_WHATSAPP_OTP_TEMPLATE', 'login_code');
    fetchMock.mockReset().mockImplementation(async () => new Response(JSON.stringify({ messages: [{ id: 'wamid.test' }] })));
    vi.stubGlobal('fetch', fetchMock);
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

  it('sets, keeps, changes and removes a number, with one audit row for each change and no number in it', async () => {
    const { owner } = t.a.users, p = await member();
    expect(await get(owner, p.id)).toEqual({ status: 200, body: { phone: null, status: 'none', usesWhatsApp: false } });
    expect(await put(owner, p.id, { phone: '+91 98123-45601' })).toEqual({ status: 200, body: { phone: PHONE, status: 'pending', usesWhatsApp: false } });
    expect((await put(owner, p.id, { phone: PHONE })).status).toBe(200);
    expect(await audits(p.id)).toEqual([{ action: 'member.login_phone_set', user_id: owner.userId, metadata: {} }]);
    expect((await put(t.a.users.admin, p.id, { phone: OTHER })).body).toMatchObject({ phone: OTHER, status: 'pending' });
    expect((await put(owner, p.id, { phone: null })).body).toEqual({ phone: null, status: 'none', usesWhatsApp: false });
    expect((await put(owner, p.id, { phone: null })).status).toBe(200);
    expect((await audits(p.id)).map((row) => row.action)).toEqual(['member.login_phone_set', 'member.login_phone_set', 'member.login_phone_removed']);
    expect(await rows(p.id)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('roles: nobody sets their own except the owner; an admin only those below; a demoted admin is refused', async () => {
    const { owner, admin, agent, viewer } = t.a.users;
    for (const user of [agent, viewer]) {
      expect((await get(user, user.userId)).status).toBe(403);
      expect((await put(user, user.userId, { phone: PHONE })).status).toBe(403);
      expect((await put(user, owner.userId, { phone: PHONE })).status).toBe(403);
    }
    const peer = await member([t.a], 'admin');
    for (const id of [owner.userId, peer.id, admin.userId]) {
      expect((await get(admin, id)).body.error.code, id).toBe('not_member');
      expect((await put(admin, id, { phone: PHONE })).body.error.code, id).toBe('not_member');
      expect(await rows(id)).toEqual([]);
    }
    for (const id of [viewer.userId, admin.userId, owner.userId]) expect((await put(owner, id, { phone: PHONE })).status, id).toBe(200);
    const p = await member();
    await query("UPDATE account_memberships SET role='agent' WHERE account_id=$1 AND user_id=$2", [t.a.accountId, admin.userId]);
    try {
      expect((await put(admin, p.id, { phone: PHONE })).status).toBe(403);
      expect(await rows(p.id)).toEqual([]);
    } finally {
      await query("UPDATE account_memberships SET role='admin' WHERE account_id=$1 AND user_id=$2", [t.a.accountId, admin.userId]);
    }
  });

  it('workspaces: a member of another one is the same 404 as nobody, and a factor confirmed elsewhere is untouched', async () => {
    const { owner } = t.a.users, stranger = await member([t.b]);
    const unknown = await put(owner, randomUUID(), { phone: PHONE });
    expect(unknown).toMatchObject({ status: 404, body: { error: { code: 'not_member' } } });
    expect(await put(owner, stranger.id, { phone: PHONE })).toEqual(unknown);
    expect((await get(owner, stranger.id)).status).toBe(404);
    expect(await rows(stranger.id)).toEqual([]);
    expect((await put(owner, 'not-an-id', { phone: PHONE })).status).toBe(404);

    const both = await member([t.a, t.b]);
    expect((await put(t.b.users.owner, both.id, { phone: OTHER })).status).toBe(200);
    await factor(both.id, OTHER, t.b.accountId);
    expect((await put(owner, both.id, { phone: PHONE })).body.usesWhatsApp).toBe(false);
    expect((await put(owner, both.id, { phone: null })).status).toBe(200);
    expect(await factorPhone(both.id)).toBe(OTHER.slice(1));
    expect(await rows(both.id)).toMatchObject([{ account_id: t.b.accountId }]);
    // Leaving a workspace takes its list entry along, not the person's second step.
    await query('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [t.b.accountId, both.id]);
    expect(await rows(both.id)).toEqual([]);
    expect(await factorPhone(both.id)).toBe(OTHER.slice(1));
  });

  it('needs the password and the second step of the caller, CSRF and our origin', async () => {
    const { owner } = t.a.users, p = await member();
    expect((await put(owner, p.id, { phone: PHONE, currentPassword: undefined })).status).toBe(401);
    expect((await put(owner, p.id, { phone: PHONE, currentPassword: 'wrong' })).body.error.code).toBe('current_password_invalid');
    expect((await put(owner, p.id, { phone: PHONE }, { omitCsrf: true })).status).toBe(403);
    expect((await put(owner, p.id, { phone: PHONE }, { origin: 'https://evil.test' })).status).toBe(403);
    for (const phone of ['9812345601', '+0981234', 'phone']) expect((await put(owner, p.id, { phone })).body.error.code, phone).toBe('phone_invalid');
    expect((await put(owner, p.id, { phone: PHONE, role: 'owner' })).status).toBe(400);
    await factor(owner.userId, OTHER, t.b.accountId, ['OWNER-CODE']);
    await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [owner.userId]);
    try {
      expect((await put(owner, p.id, { phone: PHONE })).body.error).toMatchObject({ code: 'mfa_required', method: 'whatsapp', sent: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await put(owner, p.id, { phone: PHONE, mfaCode: 'WRONG-CODE' })).body.error.code).toBe('mfa_invalid');
      expect(await rows(p.id)).toEqual([]);
      expect(await audits(p.id)).toEqual([]);
      expect((await put(owner, p.id, { phone: PHONE, mfaCode: 'OWNER-CODE' })).status).toBe(200);
    } finally {
      await query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [owner.userId]);
    }
  });

  it('one confirmed code covers the numbers of several members for five minutes, on that session and for nothing else', async () => {
    const { owner } = t.a.users, people = await Promise.all(Array.from({ length: 7 }, () => member()));
    const required = { code: 'mfa_required', method: 'whatsapp' };
    const confirmedAt = (value: string) => query(`UPDATE auth_sessions SET login_phones_confirmed_at=${value} WHERE user_id=$1`, [owner.userId]);
    await query('DELETE FROM auth_rate_limits WHERE key=$1', [hashToken(`mfa-whatsapp-send:${owner.userId}`)]);
    await factor(owner.userId, OTHER, t.a.accountId, ['OWNER-REMOVES']);
    try {
      await query('DELETE FROM auth_mfa_challenges WHERE user_id=$1', [owner.userId]);
      // A fresh sign-in with a code is not enough for the first number.
      await confirmedAt('NULL');
      await query('UPDATE auth_sessions SET mfa_verified_at=now() WHERE user_id=$1', [owner.userId]);
      expect((await put(owner, people[0].id, { phone: PHONE })).body.error).toMatchObject({ ...required, sent: true });
      const mfaCode = JSON.parse(fetchMock.mock.calls[0][1].body).template.components[0].parameters[0].text;
      expect((await put(owner, people[0].id, { phone: PHONE, mfaCode })).status).toBe(200);
      for (const p of people.slice(1)) expect((await put(owner, p.id, { phone: PHONE })).status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // Still the password every time, a wrong code is refused, and a removal or their own number needs its own code.
      expect((await put(owner, people[1].id, { phone: OTHER, currentPassword: 'wrong' })).body.error.code).toBe('current_password_invalid');
      expect((await put(owner, people[1].id, { phone: OTHER, mfaCode: 'WRONG-CODE' })).body.error.code).toBe('mfa_invalid');
      expect((await put(owner, people[1].id, { phone: null })).body.error).toMatchObject(required);
      expect((await put(owner, owner.userId, { phone: PHONE })).body.error).toMatchObject(required);
      expect(await rows(people[1].id)).toMatchObject([{ phone: PHONE.slice(1) }]);
      // Not another session of the same person.
      await query(`INSERT INTO auth_sessions(user_id,account_id,csrf_hash,expires_at,login_phones_confirmed_at) VALUES($1,$2,$3,now()+interval '1 hour',now())`,
        [owner.userId, t.a.accountId, 'a'.repeat(64)]);
      await query("UPDATE auth_sessions SET login_phones_confirmed_at=NULL WHERE user_id=$1 AND csrf_hash<>$2", [owner.userId, 'a'.repeat(64)]);
      expect((await put(owner, people[1].id, { phone: OTHER })).body.error).toMatchObject(required);
      await confirmedAt("now()-interval '4 minutes'");
      expect((await put(owner, people[1].id, { phone: OTHER })).status).toBe(200);
      // Counted from the code, not from the last number that was set.
      await confirmedAt("now()-interval '6 minutes'");
      expect((await put(owner, people[2].id, { phone: OTHER })).body.error).toMatchObject(required);
      // A removal with its own code works as before.
      expect((await put(owner, people[1].id, { phone: null, mfaCode: 'OWNER-REMOVES' })).status).toBe(200);
    } finally {
      await query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [owner.userId]);
      await query('DELETE FROM auth_sessions WHERE user_id=$1 AND csrf_hash=$2', [owner.userId, 'a'.repeat(64)]);
      await confirmedAt('NULL');
    }
  });

  it('says when no code could be sent because of the limit', async () => {
    const { owner } = t.a.users, p = await member(), key = hashToken(`mfa-whatsapp-send:${owner.userId}`);
    await factor(owner.userId, OTHER, t.a.accountId);
    await query('DELETE FROM auth_mfa_challenges WHERE user_id=$1', [owner.userId]);
    await query("INSERT INTO auth_rate_limits(key,attempts,reset_at) VALUES($1,5,now()+interval '15 minutes') ON CONFLICT(key) DO UPDATE SET attempts=5,reset_at=EXCLUDED.reset_at", [key]);
    try {
      expect((await put(owner, p.id, { phone: PHONE })).body.error).toMatchObject({ code: 'mfa_required', method: 'whatsapp', sent: false, limited: true });
      const again = await handleAuthPost(await signedRequest(owner, 'POST', '/api/auth/mfa-email-send', {}), 'mfa-email-send');
      expect(await again.json()).toEqual({ ok: true, sent: false, limited: true });
      expect(fetchMock).not.toHaveBeenCalled();
      // A refusal by WhatsApp is not a limit.
      await query('DELETE FROM auth_rate_limits WHERE key=$1', [key]);
      fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 131026 } }), { status: 400 }));
      const { error } = (await put(owner, p.id, { phone: PHONE })).body;
      expect(error).toMatchObject({ code: 'mfa_required', sent: false });
      expect(error).not.toHaveProperty('limited');
    } finally {
      await query('DELETE FROM auth_mfa_factors WHERE user_id=$1', [owner.userId]);
      await query('DELETE FROM auth_rate_limits WHERE key=$1', [key]);
    }
  });

  it('a listed number changes nothing by itself; removing a confirmed one stops codes but keeps the second step', async () => {
    const { owner } = t.a.users, p = await member();
    const signIn = (mfaCode?: string) => login({ email: p.email, password: currentPassword, mfaCode }, { userAgent: null, ip: null });
    const message = () => JSON.parse(fetchMock.mock.calls[0][1].body);
    expect((await put(owner, p.id, { phone: PHONE })).status).toBe(200);
    expect((await signIn()).accessToken).toBeTruthy();
    await factor(p.id, PHONE, t.a.accountId, ['MEMBER-ONE']);
    // An admin points the list at their own phone: the codes still go to the member.
    expect((await put(t.a.users.admin, p.id, { phone: OTHER })).body).toEqual({ phone: OTHER, status: 'pending', usesWhatsApp: true });
    await expect(signIn()).rejects.toMatchObject({ code: 'mfa_required', method: 'whatsapp', sent: true });
    expect(message().to).toBe(PHONE.slice(1));

    expect((await put(owner, p.id, { phone: null })).body).toEqual({ phone: null, status: 'none', usesWhatsApp: false });
    expect(await query('SELECT consumed_at IS NOT NULL AS used FROM auth_mfa_challenges WHERE user_id=$1', [p.id])).toEqual([{ used: true }]);
    await expect(signIn(message().template.components[0].parameters[0].text)).rejects.toMatchObject({ code: 'mfa_invalid' });
    await expect(signIn()).rejects.toMatchObject({ code: 'mfa_required', method: 'whatsapp', sent: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await signIn('MEMBER-ONE')).accessToken).toBeTruthy();
  });

  it('is confirmed only while the codes go to it, and codes can be stopped after the member left and came back', async () => {
    const { owner } = t.a.users, p = await member();
    await put(owner, p.id, { phone: PHONE });
    await query('UPDATE auth_member_phones SET verified_at=now() WHERE user_id=$1', [p.id]);
    expect((await get(owner, p.id)).body).toEqual({ phone: PHONE, status: 'pending', usesWhatsApp: false });
    await factor(p.id, PHONE, t.a.accountId);
    expect((await get(owner, p.id)).body).toEqual({ phone: PHONE, status: 'confirmed', usesWhatsApp: true });
    await query('UPDATE auth_mfa_factors SET whatsapp_phone=$2,whatsapp_account_id=$3 WHERE user_id=$1', [p.id, OTHER.slice(1), t.b.accountId]);
    expect((await get(owner, p.id)).body).toEqual({ phone: PHONE, status: 'pending', usesWhatsApp: false });

    await query('UPDATE auth_mfa_factors SET whatsapp_phone=$2,whatsapp_account_id=$3 WHERE user_id=$1', [p.id, PHONE.slice(1), t.a.accountId]);
    await query('DELETE FROM account_memberships WHERE user_id=$1', [p.id]);
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [t.a.accountId, p.id]);
    expect((await get(owner, p.id)).body).toEqual({ phone: null, status: 'none', usesWhatsApp: true });
    expect((await put(owner, p.id, { phone: null })).body).toEqual({ phone: null, status: 'none', usesWhatsApp: false });
    expect(await factorPhone(p.id)).toBeNull();
  });

  it('two owners changing each other at once, in two workspaces, both finish', async () => {
    await query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent'),($3,$4,'agent')",
      [t.a.accountId, t.b.users.owner.userId, t.b.accountId, t.a.users.owner.userId]);
    const results = await Promise.all([
      put(t.a.users.owner, t.b.users.owner.userId, { phone: PHONE }), put(t.b.users.owner, t.a.users.owner.userId, { phone: OTHER }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
  });

  it('answers 404 before reading the session while the switch is off', async () => {
    vi.stubEnv('MFA_WHATSAPP_CODE_ENABLED', '');
    const id = t.a.users.agent.userId, params = Promise.resolve({ id });
    expect((await GET(new Request(`https://crm.test${url(id)}`), { params })).status).toBe(404);
    expect((await PUT(new Request(`https://crm.test${url(id)}`, { method: 'PUT' }), { params })).status).toBe(404);
  });
});
