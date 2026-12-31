// v3.2-a: making, editing, giving and removing custom roles through the real routes, session and database.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { CUSTOM_ROLE_LIMIT, type RoleView } from './custom-role-store';
import { permissionsAboveLevel, standingRole, type CustomRole } from './custom-roles';
import { getMemberPhone } from './member-phones';
import { listMemberSessions } from './device-sessions';
import { AREAS } from './route-areas';
import { setRouteHeader } from './route-header';
import { clearSessionCacheForTests } from './session-cache';

const h = vi.hoisted(() => ({ limited: false }));
vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: !h.limited, remaining: 0, reset: Date.now() + 1000, limit: 30 }),
}));

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

describe.skipIf(!fixtureDatabaseUrls())('custom role routes on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let owner: FixtureUser, admin: FixtureUser, agent: FixtureUser, viewer: FixtureUser;
  const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
  const files = {
    roles: () => import('@/app/api/account/roles/route'),
    role: () => import('@/app/api/account/roles/[id]/route'),
    access: () => import('@/app/api/account/my-access/route'),
    members: () => import('@/app/api/account/members/route'),
    member: () => import('@/app/api/account/members/[id]/route'),
    channels: () => import('@/app/api/account/members/[id]/channels/route'),
    capacity: () => import('@/app/api/account/members/[id]/capacity/route'),
    deal: () => import('@/app/api/deals/[id]/route'),
    shopifyCancel: () => import('@/app/api/commerce/orders/[id]/cancel-in-shopify/route'),
  };
  /** A role change ends the member's sessions; the fixture keeps one per person, so this is signing in again. */
  const signIn = (user: FixtureUser) => q('UPDATE auth_sessions SET revoked_at=NULL WHERE user_id=$1', [user.userId]);
  /** One request, as the browser sends it; `code` is the error code wherever the route puts it. */
  async function call(user: FixtureUser, method: Method, file: keyof typeof files, path: string, body?: unknown, id?: string, options?: Parameters<typeof signedRequest>[4]) {
    await signIn(user);
    const request = await signedRequest(user, method, path, body, options);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const handler = ((await files[file]()) as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method];
    const response = await callRoute(handler, request, id ? { id } : {});
    const json = await response.json();
    return { status: response.status, body: json, code: json.code ?? json.error?.code };
  }
  const create = (user: FixtureUser, input: object) => call(user, 'POST', 'roles', '/api/account/roles', { name: `Role ${randomUUID().slice(0, 8)}`, base_role: 'agent', ...input });
  const made = async (user: FixtureUser, input: object): Promise<RoleView> => {
    const answer = await create(user, input);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    return answer.body.role;
  };
  const edit = (user: FixtureUser, id: string, input: object) => call(user, 'PUT', 'role', `/api/account/roles/${id}`, input, id);
  const drop = (user: FixtureUser, id: string) => call(user, 'DELETE', 'role', `/api/account/roles/${id}`, undefined, id);
  const patch = (user: FixtureUser, member: string, body: object) => call(user, 'PATCH', 'member', `/api/account/members/${member}`, body, member);
  const assign = (user: FixtureUser, member: FixtureUser, roleId: string) => patch(user, member.userId, { custom_role_id: roleId });
  const access = async (user: FixtureUser) => (await call(user, 'GET', 'access', '/api/account/my-access')).body;
  const stored = async (user: FixtureUser) =>
    (await q('SELECT role,custom_role_id FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, user.userId]))[0];
  const audits = async (action: string) => (await q('SELECT user_id,resource_id,metadata FROM audit_logs WHERE account_id=$1 AND action=$2 ORDER BY created_at', [pair.a.accountId, action]));

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'role-routes' });
    ({ owner, admin, agent, viewer } = pair.a.users);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('CUSTOM_ROLES_ENABLED', 'true');
    h.limited = false;
    for (const [user, role] of [[admin, 'admin'], [agent, 'agent'], [viewer, 'viewer']] as const)
      await q('INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT (account_id,user_id) DO UPDATE SET custom_role_id=NULL,role=EXCLUDED.role,mask_phone_numbers=false',
        [pair.a.accountId, user.userId, role]);
    await q('DELETE FROM account_roles WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
    await q('DELETE FROM audit_logs WHERE account_id=$1', [pair.a.accountId]);
    clearSessionCacheForTests();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('creates, lists, edits and deletes, and writes each down', async () => {
    const access = { billing: 'admin', chats: 'none', contacts: 'viewer' } as const;
    const role = await made(owner, { name: '  Billing admin ', base_role: 'admin', access, restricted: ['campaigns.send'] });
    expect(role).toMatchObject({ name: 'Billing admin', base_role: 'admin', restricted: ['campaigns.send'], members: 0, can_edit: true });
    expect(Object.keys(role.access)).toEqual([...AREAS]);
    expect(role.access).toMatchObject({ billing: 'admin', chats: 'none', contacts: 'viewer', deals: 'agent' });
    const [row] = await q('SELECT access,restricted_permissions,created_by FROM account_roles WHERE id=$1', [role.id]);
    expect(row).toMatchObject({ access, created_by: owner.userId });
    expect([...row.restricted_permissions].sort()).toEqual([...new Set(['campaigns.send', ...permissionsAboveLevel({ baseRole: 'admin', access })])].sort());

    const edited = await edit(owner, role.id, { name: 'Billing', access: { ...access, campaigns: 'none' } });
    // What the level closes is not shown as taken away by hand, and comes back when the level goes up.
    expect(edited.body.role).toMatchObject({ name: 'Billing', restricted: [] });
    expect((await q('SELECT restricted_permissions AS r FROM account_roles WHERE id=$1', [role.id]))[0].r).toContain('campaigns.send');
    await edit(owner, role.id, { name: 'Billing', access });
    expect((await q('SELECT restricted_permissions AS r FROM account_roles WHERE id=$1', [role.id]))[0].r).not.toContain('campaigns.send');

    expect((await call(admin, 'GET', 'roles', '/api/account/roles')).body).toMatchObject({ limit: CUSTOM_ROLE_LIMIT, roles: [{ id: role.id, can_edit: false }] });
    expect(await drop(owner, role.id)).toMatchObject({ status: 200, body: { deleted: true } });
    expect(await drop(owner, role.id)).toMatchObject({ status: 404, code: 'role_not_found' });
    for (const [action, count] of [['role.created', 1], ['role.updated', 2], ['role.deleted', 1]] as const)
      expect((await audits(action)).map((a) => [a.user_id, a.resource_id]), action).toEqual(Array(count).fill([owner.userId, role.id]));
  });

  it('refuses a role that cannot work', async () => {
    const taken = await made(owner, { name: 'Desk' });
    for (const [input, status, code] of [
      [{ name: ' ' }, 400, 'invalid_input'], [{ name: 'x'.repeat(61) }, 400, 'invalid_input'], [{ name: 'a\u0000b' }, 400, 'invalid_input'],
      [{ base_role: 'owner' }, 400, 'invalid_input'], [{ access: { chats: 'owner' } }, 400, 'invalid_input'], [{ access: { members: 'admin' } }, 400, 'invalid_input'],
      [{ restricted: ['everything'] }, 400, 'invalid_input'], [{ account_id: pair.b.accountId }, 400, 'invalid_input'],
      [{ access: { contacts: 'admin' } }, 400, 'level_above_base'],
      [{ access: { chats: 'viewer', contacts: 'none' } }, 400, 'chats_need_contacts'], [{ access: { contacts: 'none' } }, 400, 'chats_need_contacts'],
      [{ name: ' DESK ' }, 409, 'name_taken'],
    ] as const) expect(await create(owner, input), JSON.stringify(input)).toMatchObject({ status, code });
    expect(await edit(owner, taken.id, { name: 'Desk', base_role: 'admin' })).toMatchObject({ status: 400, code: 'invalid_input' });
    expect(await edit(owner, taken.id, { name: 'Desk', access: { contacts: 'none' } })).toMatchObject({ status: 400, code: 'chats_need_contacts' });
    await made(owner, { access: { chats: 'none', contacts: 'none' } });
    expect(await q('SELECT 1 FROM account_roles WHERE account_id=$1', [pair.a.accountId])).toHaveLength(2);
  });

  it('keeps to the limit, also with two at once', async () => {
    await q(`INSERT INTO account_roles(account_id,name,base_role) SELECT $1,'Filler '||n,'viewer' FROM generate_series(1,${CUSTOM_ROLE_LIMIT - 1}) n`, [pair.a.accountId]);
    const answers = await Promise.all([create(owner, {}), create(admin, {})]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(answers.find((a) => a.status === 409)!.code).toBe('role_limit');
  });

  it('takes the lead mark from a member who stops being an agent, for good', async () => {
    const [team] = await q("INSERT INTO teams(account_id,name) VALUES($1,'Desk') RETURNING id", [pair.a.accountId]);
    const marked = async () => (await q('SELECT user_id::text AS u FROM team_members WHERE team_id=$1 AND is_lead', [team.id])).map((row) => row.u);
    const lead = () => q('INSERT INTO team_members(account_id,team_id,user_id,is_lead) VALUES($1,$2,$3,true) ON CONFLICT (account_id,team_id,user_id) DO UPDATE SET is_lead=true', [pair.a.accountId, team.id, agent.userId]);
    try {
      for (const role of ['viewer', 'admin']) {
        await lead();
        expect((await patch(owner, agent.userId, { role })).status, role).toBe(200);
        expect(await marked(), role).toEqual([]);
        expect((await patch(owner, agent.userId, { role: 'agent' })).status).toBe(200);
        expect(await marked(), role).toEqual([]);
      }
      // A custom role that uses chats keeps it; one without, or one that loses them in an edit, does not.
      const desk = await made(owner, { name: 'Lead desk', access: { chats: 'agent' } });
      await lead();
      await assign(owner, agent, desk.id);
      expect(await marked()).toEqual([agent.userId]);
      // A change that is refused leaves the mark alone.
      const based = await made(owner, { name: 'Admin desk', base_role: 'admin', access: { chats: 'viewer' } });
      expect(await assign(admin, agent, based.id)).toMatchObject({ status: 403, code: 'owner_only' });
      expect(await edit(owner, desk.id, { name: 'Lead desk', access: { chats: 'viewer' }, expected_updated_at: '2020-01-01T00:00:00.000Z' })).toMatchObject({ status: 409, code: 'role_changed' });
      expect(await marked()).toEqual([agent.userId]);
      expect((await edit(owner, desk.id, { name: 'Lead desk', access: { chats: 'viewer' } })).status).toBe(200);
      expect(await marked()).toEqual([]);
      await lead();
      await assign(owner, agent, (await made(owner, { name: 'Looks', access: { chats: 'viewer' } })).id);
      expect(await marked()).toEqual([]);
      expect(await audits('team.updated')).toEqual(Array(4).fill({ user_id: owner.userId, resource_id: team.id, metadata: { leads_cleared: 1 } }));
    } finally {
      await q('DELETE FROM teams WHERE id=$1', [team.id]);
    }
  });

  it('takes a lead mark that was left on a member who is no agent, before they are one again', async () => {
    const [team] = await q("INSERT INTO teams(account_id,name) VALUES($1,'Left over') RETURNING id", [pair.a.accountId]);
    const marks = async () => (await q('SELECT 1 FROM team_members WHERE team_id=$1 AND is_lead', [team.id])).length;
    const leave = () => q('INSERT INTO team_members(account_id,team_id,user_id,is_lead) VALUES($1,$2,$3,true) ON CONFLICT (account_id,team_id,user_id) DO UPDATE SET is_lead=true', [pair.a.accountId, team.id, viewer.userId]);
    try {
      await leave();
      expect((await patch(owner, viewer.userId, { role: 'agent' })).status).toBe(200);
      expect(await stored(viewer)).toMatchObject({ role: 'agent' });
      expect(await marks()).toBe(0);
      // The same when an edit of their custom role makes them an agent.
      const looks = await made(owner, { name: 'Looks on', access: { chats: 'viewer' } });
      await assign(owner, viewer, looks.id);
      await leave();
      expect((await edit(owner, looks.id, { name: 'Looks on', access: { chats: 'agent' } })).status).toBe(200);
      expect(await stored(viewer)).toMatchObject({ role: 'agent' });
      expect(await marks()).toBe(0);
    } finally {
      await q('DELETE FROM teams WHERE id=$1', [team.id]);
    }
  });

  it('refuses an edit of a role that someone changed after it was opened, and saves nothing of it', async () => {
    const opened = await made(owner, { name: 'Two editors' });
    const first = await edit(admin, opened.id, { name: 'First', expected_updated_at: opened.updated_at });
    expect(first).toMatchObject({ status: 200, body: { role: { name: 'First' } } });
    expect(await edit(owner, opened.id, { name: 'Second', expected_updated_at: opened.updated_at })).toMatchObject({ status: 409, code: 'role_changed' });
    expect(await q('SELECT name FROM account_roles WHERE id=$1', [opened.id])).toEqual([{ name: 'First' }]);
    // Two at the same moment: one wins.
    const both = await Promise.all(['Left', 'Right'].map((name) => edit(owner, opened.id, { name, expected_updated_at: first.body.role.updated_at })));
    expect(both.map((a) => a.status).sort()).toEqual([200, 409]);
    // Giving the role to a member is no edit of it, and a caller that sends no time saves as before.
    const { updated_at } = both.find((a) => a.status === 200)!.body.role;
    await assign(owner, viewer, opened.id);
    expect((await edit(owner, opened.id, { name: 'Third', expected_updated_at: updated_at })).status).toBe(200);
    expect((await edit(owner, opened.id, { name: 'Fourth' })).status).toBe(200);
  });

  it('gives a role: standing role, ended sessions, the count of keys, the name in the team', async () => {
    const role = await made(admin, { name: 'Night desk', access: { chats: 'agent' } });
    await q('UPDATE api_keys SET created_by=$2 WHERE account_id=$1', [pair.a.accountId, viewer.userId]);
    const session = await signedRequest(viewer, 'GET', '/api/account/my-access');
    const given = await assign(admin, viewer, role.id);
    expect(given).toMatchObject({ status: 200, body: { ok: true, custom_role_id: role.id, role: 'agent', active_api_keys: 1 } });
    expect(await stored(viewer)).toEqual({ role: 'agent', custom_role_id: role.id });
    expect((await callRoute((await files.access()).GET, session)).status).toBe(401);
    expect(await audits('member.custom_role')).toMatchObject([{ user_id: admin.userId, resource_id: viewer.userId,
      metadata: { oldRole: 'viewer', newRole: 'agent', customRole: { id: role.id, name: 'Night desk', baseRole: 'agent' } } }]);
    await q('UPDATE api_keys SET revoked_at=now() WHERE account_id=$1', [pair.a.accountId]);
    expect((await assign(admin, viewer, role.id)).body.active_api_keys).toBe(0);
    await q('UPDATE api_keys SET revoked_at=NULL WHERE account_id=$1', [pair.a.accountId]);
    // Everyone sees the name; the plain members have none.
    for (const reader of [owner, viewer]) {
      const { members } = (await call(reader, 'GET', 'members', '/api/account/members')).body as { members: { user_id: string; custom_role: unknown }[] };
      expect(members.find((m) => m.user_id === viewer.userId)!.custom_role).toEqual({ id: role.id, name: 'Night desk', base_role: 'agent' });
      expect(members.find((m) => m.user_id === admin.userId)!.custom_role).toBeNull();
    }
    expect(await drop(admin, role.id)).toMatchObject({ status: 409, code: 'role_in_use' });
    expect(await patch(admin, viewer.userId, { role: 'viewer' })).toMatchObject({ status: 200, body: { ok: true, active_api_keys: 1 } });
    expect(await stored(viewer)).toEqual({ role: 'viewer', custom_role_id: null });
    expect(await audits('membership.set')).toMatchObject([{ metadata: { newRole: 'viewer', oldCustomRole: { id: role.id } } }]);
    expect((await drop(admin, role.id)).status).toBe(200);
  });

  it('lists the team also when a profile has no date or picture', async () => {
    await q('UPDATE profiles SET created_at=NULL,avatar_url=NULL WHERE user_id=$1', [viewer.userId]);
    try {
      for (const user of [owner, agent]) {
        const answer = await call(user, 'GET', 'members', '/api/account/members');
        expect(answer.status).toBe(200);
        const dates = Object.fromEntries(answer.body.members.map((m: { user_id: string; joined_at: string | null }) => [m.user_id, m.joined_at]));
        expect(dates[viewer.userId]).toBeNull();
        expect(Date.parse(dates[agent.userId])).not.toBeNaN();
      }
    } finally {
      await q('UPDATE profiles SET created_at=now() WHERE user_id=$1', [viewer.userId]);
    }
  });

  it('never gives another workspace\'s role, one to the owner, or two changes at once', async () => {
    const [{ id: foreign }] = await q("INSERT INTO account_roles(account_id,name,base_role) VALUES($1,'Theirs','agent') RETURNING id::text AS id", [pair.b.accountId]);
    for (const id of [foreign, randomUUID(), 'nope']) expect(await assign(owner, agent, id), id).toMatchObject({ status: 404, code: 'role_not_found' });
    expect(await patch(owner, agent.userId, { custom_role_id: null })).toMatchObject({ status: 404 });
    expect(await edit(owner, foreign, { name: 'Mine' })).toMatchObject({ status: 404, code: 'role_not_found' });
    expect(await drop(owner, foreign)).toMatchObject({ status: 404, code: 'role_not_found' });
    expect(await q('SELECT name FROM account_roles WHERE id=$1', [foreign])).toEqual([{ name: 'Theirs' }]);
    const role = await made(owner, {});
    expect((await assign(owner, pair.b.users.agent, role.id)).status).toBe(404);
    expect((await assign(owner, owner, role.id)).status).toBe(400);
    expect((await assign(admin, owner, role.id)).status).toBe(400);
    expect((await patch(owner, agent.userId, { custom_role_id: role.id, role: 'viewer' })).status).toBe(400);
    expect([await stored(owner), await stored(agent)]).toEqual([{ role: 'owner', custom_role_id: null }, { role: 'agent', custom_role_id: null }]);
  });

  it('cancelling an order in Shopify needs admin of the shop area, whatever the rest of the role is (B02 329 c)', async () => {
    for (const name of ['EXTERNAL_ORDERS_ENABLED', 'DUPLICATE_ORDERS_ENABLED', 'SHOPIFY_ORDER_CANCEL_ENABLED']) vi.stubEnv(name, 'true');
    const id = randomUUID();
    const cancel = (user: FixtureUser) => call(user, 'POST', 'shopifyCancel', `/api/commerce/orders/${id}/cancel-in-shopify`, {}, id);
    for (const [input, status] of [
      [{ base_role: 'admin', access: { shop: 'agent' } }, 403], [{ base_role: 'admin', access: { shop: 'viewer' } }, 403], [{ base_role: 'admin', access: { shop: 'none' } }, 403],
      [{ base_role: 'agent', access: { shop: 'agent' } }, 403],
      // Past the role check: this order does not exist.
      [{ base_role: 'admin', access: { shop: 'admin', chats: 'none', contacts: 'viewer' } }, 404],
    ] as const) {
      const role = await made(owner, input);
      expect((await assign(owner, agent, role.id)).status).toBe(200);
      expect((await cancel(agent)).status, JSON.stringify(input)).toBe(status);
    }
  });

  it('leaves a role based on admin, and the members who have one, to the owner', async () => {
    const own = { base_role: 'admin', access: { chats: 'agent' } };
    expect(await create(admin, own)).toMatchObject({ status: 403, code: 'owner_only' });
    const role = await made(owner, own);
    expect(await edit(admin, role.id, { name: 'Mine' })).toMatchObject({ status: 403, code: 'owner_only' });
    expect(await drop(admin, role.id)).toMatchObject({ status: 403, code: 'owner_only' });
    expect(await assign(admin, agent, role.id)).toMatchObject({ status: 403, code: 'owner_only' });
    expect(await stored(agent)).toEqual({ role: 'agent', custom_role_id: null });

    expect((await assign(owner, agent, role.id)).status).toBe(200);
    const plain = await made(admin, {});
    const channels = { mode: 'selected', whatsapp: [], instagram: [] };
    const others: [string, () => Promise<{ status: number; code?: string }>][] = [
      ['plain role', () => patch(admin, agent.userId, { role: 'viewer' })],
      ['another custom role', () => assign(admin, agent, plain.id)],
      ['mask', () => patch(admin, agent.userId, { mask_phone_numbers: true })],
      ['remove', () => call(admin, 'DELETE', 'member', `/api/account/members/${agent.userId}`, undefined, agent.userId)],
      ['channels', () => call(admin, 'PUT', 'channels', `/api/account/members/${agent.userId}/channels`, channels, agent.userId)],
      ['capacity', () => call(admin, 'PUT', 'capacity', `/api/account/members/${agent.userId}/capacity`, { max_open_conversations: 1 }, agent.userId)],
    ];
    for (const [what, attempt] of others) expect(await attempt(), what).toMatchObject({ status: 403, code: 'owner_only' });
    expect(await stored(agent)).toEqual({ role: 'agent', custom_role_id: role.id });
    await access(agent);
    const sees = async (user: FixtureUser) => (await listMemberSessions({ accountId: pair.a.accountId, userId: user.userId, role: user.role })).some((s) => s.userId === agent.userId);
    expect([await sees(admin), await sees(owner)]).toEqual([false, true]);
    const phone = (user: FixtureUser) => getMemberPhone({ accountId: pair.a.accountId, userId: user.userId }, agent.userId);
    await expect(phone(admin)).rejects.toMatchObject({ code: 'not_member' });
    expect(await phone(owner)).toMatchObject({ status: 'none' });

    expect((await patch(owner, agent.userId, { mask_phone_numbers: true })).status).toBe(200);
    expect((await patch(owner, agent.userId, { role: 'viewer' })).status).toBe(200);
    expect((await patch(admin, agent.userId, { mask_phone_numbers: false })).status).toBe(200);
  });

  it('is never managed by a member with a custom role, an agent or a viewer', async () => {
    const all = Object.fromEntries(AREAS.map((area) => [area, 'admin']));
    const role = await made(owner, { base_role: 'admin', access: all });
    await assign(owner, admin, role.id);
    for (const user of [admin, agent, viewer]) {
      expect((await call(user, 'GET', 'roles', '/api/account/roles')).status).toBe(403);
      expect((await create(user, {})).status).toBe(403);
      expect((await edit(user, role.id, { name: 'Mine' })).status).toBe(403);
      expect((await drop(user, role.id)).status).toBe(403);
      expect((await assign(user, viewer, role.id)).status).toBe(403);
    }
  });

  it('works on the next request after an edit, for everyone who has the role', async () => {
    const role = await made(owner, { access: { deals: 'viewer', chats: 'agent' } });
    await assign(owner, agent, role.id);
    await assign(owner, viewer, role.id);
    const deal = () => call(agent, 'GET', 'deal', `/api/deals/${pair.a.ids.deals}`, undefined, pair.a.ids.deals);
    expect((await deal()).status).toBe(200);
    expect((await edit(owner, role.id, { name: 'Desk', access: { deals: 'none', chats: 'viewer' } })).body.role.members).toBe(2);
    expect((await deal()).status).toBe(403);
    for (const user of [agent, viewer]) expect(await stored(user)).toEqual({ role: 'viewer', custom_role_id: role.id });
    await edit(owner, role.id, { name: 'Desk', access: { chats: 'agent' } });
    for (const user of [agent, viewer]) expect(await stored(user)).toEqual({ role: 'agent', custom_role_id: role.id });
  });

  it('keeps the standing role right when an edit and an assignment, or two of them, run at once', async () => {
    const use: CustomRole['access'] = { chats: 'agent' }, look: CustomRole['access'] = { chats: 'viewer' };
    const one = await made(owner, { name: 'One', access: look }), two = await made(owner, { name: 'Two', access: use });
    for (let round = 0; round < 6; round++) {
      const next = round % 2 ? look : use;
      const answers = await Promise.all([edit(owner, one.id, { name: 'One', access: next }), assign(admin, agent, one.id), assign(owner, agent, two.id),
        edit(admin, two.id, { name: 'Two', access: round % 2 ? use : look })]);
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200]);
      const now = await stored(agent);
      const [{ access: levels }] = await q('SELECT access FROM account_roles WHERE id=$1', [now.custom_role_id]);
      expect(now.role).toBe(standingRole({ baseRole: 'agent', access: levels }));
    }
    // Deleting the role while it is given: one of the two wins, never a member with a role that is gone.
    await patch(owner, agent.userId, { role: 'agent' });
    const [gone, given] = await Promise.all([drop(owner, one.id), assign(admin, agent, one.id)]);
    expect([[200, 404], [409, 200]]).toContainEqual([gone.status, given.status]);
  });

  it('answers what a member may do, with and without a custom role, also with the switch off', async () => {
    const plain = await access(agent);
    expect(plain).toMatchObject({ name: null, base_role: 'agent', role: 'agent', custom_roles_enabled: true });
    expect(plain.levels).toEqual(Object.fromEntries(AREAS.map((area) => [area, 'agent'])));
    expect(plain.features).toContain('campaigns.send');
    expect(plain.features).not.toContain('settings.billing');
    expect((await access(owner)).levels.billing).toBe('owner');
    expect(plain).not.toHaveProperty('time_zone');

    await q("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','contacts.export'),($1,'agent','campaigns.send')", [pair.a.accountId]);
    const role = await made(owner, { name: 'Billing', base_role: 'admin', access: { billing: 'admin', contacts: 'admin', chats: 'none' }, restricted: ['ai.insights'] });
    await assign(owner, agent, role.id);
    await assign(owner, viewer, (await made(owner, { access: { chats: 'none', contacts: 'none' } })).id);
    await q(`INSERT INTO workspace_inbox_settings(account_id,timezone) VALUES($1,'Europe/Madrid')
      ON CONFLICT (account_id) DO UPDATE SET timezone='Europe/Madrid'`, [pair.a.accountId]);
    vi.stubEnv('CUSTOM_ROLES_ENABLED', '');
    const limited = await access(agent);
    expect(limited).toMatchObject({ name: 'Billing', base_role: 'admin', role: 'viewer', custom_roles_enabled: false });
    // The zone, and nothing else of the inbox settings, which chats at none closes.
    expect(Object.keys(limited).sort()).toEqual(['base_role', 'custom_roles_enabled', 'features', 'levels', 'name', 'role', 'time_zone']);
    expect(limited.time_zone).toBe('Europe/Madrid');
    expect(limited.levels).toMatchObject({ billing: 'admin', chats: 'none', deals: 'agent' });
    expect(limited.features).toEqual(expect.arrayContaining(['settings.billing', 'campaigns.send']));
    for (const closed of ['contacts.export', 'ai.assist', 'ai.insights', 'commerce.refunds']) expect(limited.features).not.toContain(closed);
    expect((await access(viewer)).levels.contacts).toBe('none');
    await q('DELETE FROM role_permission_restrictions WHERE account_id=$1', [pair.a.accountId]);
  });

  it('is closed while the switch is off, but a role can still be taken away', async () => {
    const role = await made(owner, {});
    await assign(owner, agent, role.id);
    vi.stubEnv('CUSTOM_ROLES_ENABLED', '');
    expect((await call(owner, 'GET', 'roles', '/api/account/roles')).status).toBe(404);
    expect((await create(owner, {})).status).toBe(404);
    expect((await edit(owner, role.id, { name: 'Other' })).status).toBe(404);
    expect((await drop(owner, role.id)).status).toBe(404);
    expect((await assign(owner, viewer, role.id)).status).toBe(404);
    expect(await stored(viewer)).toEqual({ role: 'viewer', custom_role_id: null });
    expect((await patch(owner, agent.userId, { role: 'agent' })).status).toBe(200);
    expect(await stored(agent)).toEqual({ role: 'agent', custom_role_id: null });
  });

  it('checks the origin, the CSRF token and the rate limit of every change', async () => {
    const role = await made(owner, {});
    const change = (method: Method, options: Parameters<typeof signedRequest>[4]) => method === 'POST'
      ? call(owner, method, 'roles', '/api/account/roles', { name: 'Sneaky', base_role: 'viewer' }, undefined, options)
      : call(owner, method, 'role', `/api/account/roles/${role.id}`, method === 'PUT' ? { name: 'Sneaky' } : undefined, role.id, options);
    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      expect((await change(method, { origin: 'https://evil.example' })).status, method).toBe(403);
      expect((await change(method, { omitCsrf: true })).status, method).toBe(403);
      expect((await change(method, { headers: { 'x-csrf-token': 'wrong' } })).status, method).toBe(403);
      h.limited = true;
      expect((await change(method, {})).status, method).toBe(429);
      h.limited = false;
    }
    expect(await q('SELECT name FROM account_roles WHERE account_id=$1', [pair.a.accountId])).toEqual([{ name: role.name }]);
  });
});
