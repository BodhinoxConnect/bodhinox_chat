// A03, server part, on PostgreSQL: shared views (196), the inbox layout (216) and archived alerts (222), through the
// functions and routes and, where the database is the last guard, as raw statements of the app role.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuerySpec } from '@/lib/data/types';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { executeQuery } from '@/lib/repositories/crm';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { DEFAULT_INBOX_FILTERS, MAX_SHARED_VIEWS, type InboxFilters } from './saved-filters';
import {
  createSavedFilter, deleteSavedFilter, InboxPreferenceError, listSavedFilters, updateSavedFilter, viewRights, type ViewContext,
} from './saved-filters-store';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
const filters = (over: Partial<InboxFilters> = {}): InboxFilters => ({ ...DEFAULT_INBOX_FILTERS, ...over });
const code = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    return error instanceof InboxPreferenceError ? error.code ?? error.status : 'other';
  }
};

describe.skipIf(!databases)('[TEN-01] finding tools (A03) on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  let owner: ViewContext, admin: ViewContext, agent: ViewContext, viewer: ViewContext, other: ViewContext, custom: ViewContext;
  let users: Record<'owner' | 'admin' | 'agent' | 'viewer', FixtureUser>;
  const q = async <T>(sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows as T[];
  const share = (ctx: ViewContext, name: string, over: Partial<InboxFilters> = {}) =>
    createSavedFilter(ctx, { name, filters: filters(over), shared: true });
  const names = async (ctx: ViewContext) => (await listSavedFilters(ctx)).map((view) => view.name);

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'find' });
    users = pair.a.users;
    [owner, admin, agent, viewer] = [users.owner, users.admin, users.agent, users.viewer].map((user) => user.context);
    other = pair.b.users.owner.context;
    // A custom role with Manage in chats: the request's role in the inbox is admin, the member's own row says agent.
    const id = randomUUID();
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Custom','test-only-hash')", [id, `find-custom-${id}@example.invalid`]);
    const [role] = await q<{ id: string }>(`INSERT INTO account_roles(account_id,name,base_role,access) VALUES($1,'Chat lead','admin','{"chats":"admin"}') RETURNING id`, [pair.a.accountId]);
    await q("INSERT INTO account_memberships(account_id,user_id,role,custom_role_id) VALUES($1,$2,'agent',$3)", [pair.a.accountId, id, role.id]);
    custom = { accountId: pair.a.accountId, userId: id, role: 'admin', customRole: { id: role.id } };
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', 'true');
    await q('DELETE FROM saved_filters WHERE account_id=ANY($1::uuid[])', [[pair.a.accountId, pair.b.accountId]]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    if (custom) await q('DELETE FROM auth_users WHERE id=$1', [custom.userId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  describe('shared views', () => {
    it('shows a shared view to the team, a private one to its maker only, and nothing to another workspace', async () => {
      const mine = await createSavedFilter(agent, { name: 'Private', filters: filters(), folder: 'Daily' });
      const team = await share(agent, 'Team', { filter: 'mine' });
      expect(mine).toMatchObject({ shared: false, folder: 'Daily', is_default: false, mine: true, can_edit: true });
      expect(await names(agent)).toEqual(['Private', 'Team']);
      expect(await listSavedFilters(viewer)).toMatchObject([{ id: team.id, shared: true, mine: false, can_edit: false, filters: { filter: 'mine' } }]);
      expect(await listSavedFilters(admin)).toMatchObject([{ id: team.id, mine: false, can_edit: true }]);
      expect(await listSavedFilters(other)).toEqual([]);
      expect(await code(updateSavedFilter(other, team.id, { name: 'x' }))).toBe(404);
      expect(await code(deleteSavedFilter(other, team.id))).toBe(404);
      const raw = await withTenant(other, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM saved_filters`);
      expect(raw).toEqual([]);
      expect([viewRights(viewer), viewRights(agent), viewRights(admin), viewRights(custom)]).toEqual([
        { can_share: false, can_set_default: false }, { can_share: true, can_set_default: false },
        { can_share: true, can_set_default: true }, { can_share: true, can_set_default: false }]);
    });

    it('does not let a viewer share, also not in the database', async () => {
      const own = await createSavedFilter(viewer, { name: 'Mine', filters: filters() });
      expect(await code(share(viewer, 'No'))).toBe('share_forbidden');
      expect(await code(updateSavedFilter(viewer, own.id, { shared: true }))).toBe('share_forbidden');
      await expect(withTenant(viewer, (tx) => tx.$executeRaw`UPDATE saved_filters SET shared=true WHERE id=${own.id}::uuid`)).rejects.toThrow();
      await expect(withTenant(viewer, (tx) => tx.$executeRaw`INSERT INTO saved_filters(user_id,name,shared) VALUES(${viewer.userId}::uuid,'x',true)`)).rejects.toThrow();
      // Someone who became a viewer can still take their own view back or delete it.
      const [kept, gone] = [await share(agent, 'Kept'), await share(agent, 'Gone')];
      const demoted: ViewContext = { ...agent, role: 'viewer' };
      const still = await createSavedFilter(demoted, { name: 'Private', filters: filters() });
      expect((await listSavedFilters(demoted)).map((view) => [view.id, view.mine, view.can_edit])).toEqual(
        expect.arrayContaining([[kept.id, true, false], [gone.id, true, false], [still.id, true, true]]));
      expect(await code(updateSavedFilter(demoted, kept.id, { name: 'New name' }))).toBe('share_forbidden');
      expect(await updateSavedFilter(demoted, kept.id, { shared: false })).toMatchObject({ shared: false });
      expect(await code(deleteSavedFilter(demoted, gone.id))).toBe('ok');
    });

    it('keeps an agent from the team default and from the views of others, also in the database', async () => {
      const own = await share(agent, 'Own');
      const theirs = await share(admin, 'Theirs');
      expect(await code(updateSavedFilter(agent, own.id, { is_default: true }))).toBe('default_forbidden');
      expect(await code(updateSavedFilter(agent, theirs.id, { name: 'x' }))).toBe('view_forbidden');
      expect(await code(deleteSavedFilter(agent, theirs.id))).toBe('view_forbidden');
      await expect(withTenant(agent, (tx) => tx.$executeRaw`UPDATE saved_filters SET is_default=true WHERE id=${own.id}::uuid`)).rejects.toThrow();
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE saved_filters SET name='x' WHERE id=${theirs.id}::uuid`)).toBe(0);
      expect(await withTenant(agent, (tx) => tx.$executeRaw`DELETE FROM saved_filters WHERE id=${theirs.id}::uuid`)).toBe(0);
      // While it is the default, also its maker changes nothing.
      await updateSavedFilter(admin, own.id, { is_default: true });
      expect((await listSavedFilters(agent)).find((view) => view.id === own.id)).toMatchObject({ is_default: true, mine: true, can_edit: false });
      expect(await code(updateSavedFilter(agent, own.id, { shared: false }))).toBe('default_forbidden');
      expect(await code(deleteSavedFilter(agent, own.id))).toBe('default_forbidden');
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE saved_filters SET name='x' WHERE id=${own.id}::uuid`)).toBe(0);
      expect(await withTenant(agent, (tx) => tx.$executeRaw`DELETE FROM saved_filters WHERE id=${own.id}::uuid`)).toBe(0);
    });

    it('lets an admin change and delete a shared view, never read a private one or take a shared one over', async () => {
      const secret = await createSavedFilter(agent, { name: 'Secret', filters: filters() });
      const team = await share(agent, 'Team');
      expect(await names(admin)).toEqual(['Team']);
      expect(await code(updateSavedFilter(admin, secret.id, { name: 'x' }))).toBe(404);
      expect(await code(deleteSavedFilter(admin, secret.id))).toBe(404);
      expect(await withTenant(admin, (tx) => tx.$queryRaw<unknown[]>`SELECT id FROM saved_filters WHERE id=${secret.id}::uuid`)).toEqual([]);

      expect(await updateSavedFilter(admin, team.id, { name: 'Renamed', folder: 'Sales' })).toMatchObject({ name: 'Renamed', folder: 'Sales', shared: true, mine: false });
      expect(await code(updateSavedFilter(admin, team.id, { shared: false }))).toBe('view_forbidden');
      expect(await code(updateSavedFilter(admin, team.id, { position: 3 }))).toBe('view_forbidden');
      await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE saved_filters SET shared=false WHERE id=${team.id}::uuid`)).rejects.toThrow();
      await expect(withTenant(admin, (tx) => tx.$executeRaw`UPDATE saved_filters SET user_id=${admin.userId}::uuid WHERE id=${team.id}::uuid`)).rejects.toThrow();
      expect(await q('SELECT user_id::text AS u, shared FROM saved_filters WHERE id=$1', [team.id])).toEqual([{ u: agent.userId, shared: true }]);
      expect(await code(deleteSavedFilter(admin, team.id))).toBe('ok');
      expect(await names(agent)).toEqual(['Secret']);
    });

    it('gives the team default to owners and admins only, not to a custom role that manages chats', async () => {
      const own = await share(custom, 'Lead');
      const team = await share(agent, 'Team');
      expect(await updateSavedFilter(custom, team.id, { name: 'By the lead' })).toMatchObject({ name: 'By the lead', can_edit: true });
      expect(await code(updateSavedFilter(custom, own.id, { is_default: true }))).toBe('default_forbidden');
      await expect(withTenant(custom, (tx) => tx.$executeRaw`UPDATE saved_filters SET is_default=true WHERE id=${own.id}::uuid`)).rejects.toThrow();
      await updateSavedFilter(admin, team.id, { is_default: true });
      expect(await code(updateSavedFilter(custom, team.id, { name: 'x' }))).toBe('default_forbidden');
      expect(await code(updateSavedFilter(custom, team.id, { is_default: false }))).toBe('default_forbidden');
      expect(await withTenant(custom, (tx) => tx.$executeRaw`DELETE FROM saved_filters WHERE id=${team.id}::uuid`)).toBe(0);
    });

    it('keeps one team default, a shared one, also when two are set at once', async () => {
      const [one, two, three] = [await share(agent, 'One'), await share(admin, 'Two'), await createSavedFilter(admin, { name: 'Three', filters: filters() })];
      const isDefault = async () => (await q<{ name: string }>('SELECT name FROM saved_filters WHERE account_id=$1 AND is_default', [pair.a.accountId])).map((row) => row.name);
      const results = await Promise.all([updateSavedFilter(admin, one.id, { is_default: true }), updateSavedFilter(owner, two.id, { is_default: true })]);
      expect(results.map((view) => view.is_default)).toEqual([true, true]);
      expect(await isDefault()).toHaveLength(1);
      await expect(q('UPDATE saved_filters SET is_default=true WHERE account_id=$1 AND shared', [pair.a.accountId])).rejects.toThrow(/saved_filters_one_default/);
      expect(await code(updateSavedFilter(admin, three.id, { is_default: true }))).toBe('default_not_shared');
      await expect(q('UPDATE saved_filters SET is_default=true WHERE id=$1', [three.id])).rejects.toThrow();
      expect(await updateSavedFilter(admin, three.id, { is_default: true, shared: true })).toMatchObject({ shared: true, is_default: true });
      expect(await isDefault()).toEqual(['Three']);
      // Private again: no longer the default, and nothing takes its place.
      expect(await updateSavedFilter(admin, three.id, { shared: false })).toMatchObject({ shared: false, is_default: false });
      expect(await isDefault()).toEqual([]);
    });

    it('drops the views and the default of a maker who leaves the workspace', async () => {
      const id = randomUUID();
      await q("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Leaver','test-only-hash')", [id, `find-leaver-${id}@example.invalid`]);
      await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'agent')", [pair.a.accountId, id]);
      const view = await share({ accountId: pair.a.accountId, userId: id, role: 'agent' }, 'Leaver');
      await updateSavedFilter(admin, view.id, { is_default: true });
      expect(await names(viewer)).toEqual(['Leaver']);
      await q('DELETE FROM account_memberships WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, id]);
      expect(await names(viewer)).toEqual([]);
      expect(await q('SELECT 1 FROM saved_filters WHERE id=$1', [view.id])).toEqual([]);
      await q('DELETE FROM auth_users WHERE id=$1', [id]);
    });

    it('refuses to share a view that searches for a phone number', async () => {
      for (const search of ['+91 98765 43210', '9876543210', 'Asha 98765-43210'])
        expect(await code(share(agent, 'Phone', { search })), search).toBe('phone_search');
      for (const over of [{ company: 'Shop 98765 43210' }, { customField: { id: randomUUID(), op: 'is' as const, value: '+919876543210' } }])
        expect(await code(share(agent, 'Phone', over)), Object.keys(over)[0]).toBe('phone_search');
      expect(await share(agent, 'Company', { company: 'Shop 24', customField: { id: randomUUID(), op: 'is', value: '2026-12-26' } })).toMatchObject({ shared: true });
      const own = await createSavedFilter(agent, { name: 'Phone', filters: filters({ search: '9876543210' }) });
      expect(await code(updateSavedFilter(agent, own.id, { shared: true }))).toBe('phone_search');
      const shared = await share(agent, 'Refunds', { search: 'refund' });
      expect(await code(updateSavedFilter(agent, shared.id, { filters: filters({ search: '9876543210' }) }))).toBe('phone_search');
      expect(await code(updateSavedFilter(admin, shared.id, { filters: filters({ search: '9876543210' }) }))).toBe('phone_search');
    });

    it('refuses a phone number in the name or folder of a shared view, not in a private one', async () => {
      const number = 'Call +91 98765 43210';
      const own = await createSavedFilter(agent, { name: number, filters: filters(), folder: number });
      expect(await code(updateSavedFilter(agent, own.id, { shared: true }))).toBe('phone_search');
      expect(await code(updateSavedFilter(agent, own.id, { shared: true, name: 'Calls' }))).toBe('phone_search');
      expect(await code(share(agent, number))).toBe('phone_search');
      expect(await code(createSavedFilter(agent, { name: 'Calls', filters: filters(), shared: true, folder: number }))).toBe('phone_search');
      expect(await updateSavedFilter(agent, own.id, { shared: true, name: 'Orders 2026', folder: null })).toMatchObject({ shared: true, name: 'Orders 2026' });
      for (const patch of [{ name: number }, { folder: number }]) expect(await code(updateSavedFilter(admin, own.id, patch))).toBe('phone_search');
      expect(await updateSavedFilter(agent, own.id, { shared: false, name: number })).toMatchObject({ shared: false, name: number });
    });

    it('leaves out a shared view for a number, Instagram account or website chat the member may not use', async () => {
      const open = await share(admin, 'Any number');
      const closed = await share(admin, 'One number', { numberId: pair.a.whatsappConfigId, channel: 'whatsapp' });
      await share(admin, 'Instagram', { instagramAccountId: randomUUID(), channel: 'instagram' });
      await share(admin, 'Website', { channel: 'webchat' });
      const own = await createSavedFilter(agent, { name: 'Own', filters: filters({ numberId: pair.a.whatsappConfigId }) });
      expect(await names(agent)).toHaveLength(5);
      await q('INSERT INTO member_channel_scopes(account_id,user_id) VALUES($1,$2)', [pair.a.accountId, agent.userId]);
      try {
        expect((await listSavedFilters(agent)).map((view) => view.id)).toEqual([own.id, open.id]);
        expect(await code(updateSavedFilter(agent, closed.id, { name: 'x' }))).toBe(404);
        await q('INSERT INTO member_channel_grants(account_id,user_id,whatsapp_config_id) VALUES($1,$2,$3)', [pair.a.accountId, agent.userId, pair.a.whatsappConfigId]);
        expect((await names(agent)).sort()).toEqual(['Any number', 'One number', 'Own']);
      } finally {
        await q('DELETE FROM member_channel_scopes WHERE account_id=$1 AND user_id=$2', [pair.a.accountId, agent.userId]);
      }
    });

    it('holds at most 50 shared views in a workspace, also when two are shared at once', async () => {
      await q(`INSERT INTO saved_filters(account_id,user_id,name,shared) SELECT $1,$2,'v'||n,true FROM generate_series(1,${MAX_SHARED_VIEWS - 1}) n`, [pair.a.accountId, owner.userId]);
      const own = await createSavedFilter(agent, { name: 'Later', filters: filters() });
      const results = await Promise.all([code(share(admin, 'Last')), code(updateSavedFilter(agent, own.id, { shared: true }))]);
      expect(results.sort()).toEqual(['ok', 'shared_limit']);
      expect(await code(share(agent, 'Too many'))).toBe('shared_limit');
      expect(await code(createSavedFilter(agent, { name: 'Private is fine', filters: filters() }))).toBe('ok');
      expect(await code(share(other, 'Another workspace'))).toBe('ok');
    });

    it('answers as before sharing while the switch is off, and gives the shared views back later', async () => {
      const team = await share(agent, 'Team');
      await updateSavedFilter(admin, team.id, { is_default: true });
      const own = await createSavedFilter(viewer, { name: 'Mine', filters: filters() });
      vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', '');
      const list = async (user: FixtureUser) => {
        const { GET } = await import('@/app/api/inbox/saved-filters/route');
        return (await callRoute(GET, await signedRequest(user, 'GET', '/api/inbox/saved-filters'))).json();
      };
      const patch = async (user: FixtureUser, id: string, body: unknown) => {
        const { PATCH } = await import('@/app/api/inbox/saved-filters/[id]/route');
        const res = await callRoute(PATCH, await signedRequest(user, 'PATCH', `/api/inbox/saved-filters/${id}`, body), { id });
        return { status: res.status, body: await res.json() };
      };
      expect(await list(users.viewer)).toEqual({ saved_filters: [{ id: own.id, name: 'Mine', filters: filters(), position: 0, created_at: own.created_at }] });
      expect(viewRights(admin)).toEqual({});
      expect((await patch(users.admin, team.id, { name: 'x' })).status).toBe(404);
      expect((await patch(users.viewer, own.id, { shared: true })).status).toBe(400);
      expect((await patch(users.agent, own.id, { name: 'x' })).status).toBe(404);
      expect(await patch(users.viewer, own.id, { name: 'New', shared: true, folder: 'F' })).toEqual({ status: 200,
        body: { saved_filter: { id: own.id, name: 'New', filters: filters(), position: 0, created_at: own.created_at } } });
      expect(await q('SELECT shared, folder FROM saved_filters WHERE id=$1', [own.id])).toEqual([{ shared: false, folder: null }]);

      vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', 'true');
      expect(await list(users.viewer)).toMatchObject({ can_share: false, can_set_default: false,
        saved_filters: [{ name: 'New', mine: true }, { id: team.id, is_default: true, mine: false }] });
      expect(await patch(users.agent, team.id, { is_default: false })).toMatchObject({ status: 403, body: { code: 'default_forbidden' } });
      expect(await patch(users.admin, team.id, { folder: 'x'.repeat(41) })).toMatchObject({ status: 400, body: { code: 'folder_invalid' } });
      expect(await patch(users.admin, team.id, { shared: 'yes' })).toMatchObject({ status: 400, body: { code: 'invalid_request' } });
    });
  });

  describe('inbox layout', () => {
    const URL = '/api/account/preferences/inbox-layout';
    const get = async (user: FixtureUser) => {
      const { GET } = await import('@/app/api/account/preferences/inbox-layout/route');
      const res = await callRoute(GET, await signedRequest(user, 'GET', URL));
      return { status: res.status, body: await res.json() };
    };
    const put = async (user: FixtureUser, body: unknown) => {
      const { PUT } = await import('@/app/api/account/preferences/inbox-layout/route');
      const res = await callRoute(PUT, await signedRequest(user, 'PUT', URL, body));
      return { status: res.status, body: await res.json() };
    };
    const layout = { hidden_sections: ['team'], card_order: ['notes', 'tags'], start: 'mine', start_view_id: null, shortcuts: true };

    it('saves and reads back the member’s own layout only, without unknown names', async () => {
      expect(await get(users.viewer)).toEqual({ status: 200, body: { layout: null } });
      expect(await put(users.viewer, { layout: { ...layout, card_order: ['notes', 'retired', 'tags', 'notes'], colour: 'red' } })).toEqual({ status: 200, body: { layout } });
      expect(await get(users.viewer)).toEqual({ status: 200, body: { layout } });
      for (const user of [users.agent, pair.b.users.viewer]) expect((await get(user)).body).toEqual({ layout: null });
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE member_preferences SET inbox_layout='{}'::jsonb WHERE user_id=${viewer.userId}::uuid`)).toBe(0);
      expect((await get(users.viewer)).body).toEqual({ layout });
      expect((await put(users.viewer, { layout: null })).body).toEqual({ layout: null });
    });

    it('refuses what is not a layout and anything over 4 KB, in the database too', async () => {
      for (const body of [{}, { layout: 'x' }, { layout: [] }, { layout: { start: 'nowhere' } }, { layout: { start: 'view' } }, { layout, user_id: admin.userId }])
        expect(await put(users.agent, body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code: 'invalid_layout' } });
      expect(await put(users.agent, { layout: { card_order: Array.from({ length: 900 }, () => 'notes') } })).toMatchObject({ status: 413, body: { code: 'layout_too_large' } });
      expect((await get(users.agent)).body).toEqual({ layout: null });
      const big = JSON.stringify({ x: 'y'.repeat(5000) });
      await expect(withTenant(agent, (tx) => tx.$executeRaw`INSERT INTO member_preferences(user_id,inbox_layout) VALUES(${agent.userId}::uuid,${big}::jsonb)
        ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_layout=EXCLUDED.inbox_layout`)).rejects.toThrow(/inbox_layout_check/);
    });

    it('answers 404 while the switch is off', async () => {
      vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', '');
      expect(await get(users.agent)).toEqual({ status: 404, body: { error: 'not_found' } });
      expect((await put(users.agent, { layout })).status).toBe(404);
    });
  });

  describe('archived alerts', () => {
    const run = (ctx: ViewContext, spec: Omit<QuerySpec, 'resource'>) => executeQuery({ resource: 'notifications', ...spec } as QuerySpec, ctx as never, true);
    const now = '2026-12-26T10:00:00.000Z';
    const alert = async (user: string, read = false, at = 'now()') => (await q<{ id: string }>(
      `INSERT INTO notifications(account_id,user_id,type,title,read_at,created_at) VALUES($1,$2,'mention','find test',${read ? 'now()' : 'NULL'},${at}) RETURNING id`,
      [pair.a.accountId, user]))[0].id;
    const archive = (ctx: ViewContext, id: string, values: Record<string, unknown> = { archived_at: now, read_at: now }) =>
      run(ctx, { operation: 'update', values, filters: [{ field: 'id', op: 'eq', value: id }], projection: 'id', returning: true });
    const unread = async (ctx: ViewContext) => (await run(ctx, { operation: 'select', projection: '*', filters: [{ field: 'read_at', op: 'is', value: null }], count: 'exact', head: true })).count;
    const state = async (id: string) => (await q<{ a: boolean; r: boolean }>('SELECT archived_at IS NOT NULL AS a, read_at IS NOT NULL AS r FROM notifications WHERE id=$1', [id]))[0];
    beforeEach(async () => { await q("DELETE FROM notifications WHERE account_id=$1 AND user_id=ANY($2::uuid[])", [pair.a.accountId, [agent.userId, admin.userId]]); });

    it('archives own alerts only, always read, and the unread number follows', async () => {
      const [first, second, foreign] = [await alert(agent.userId!), await alert(agent.userId!), await alert(admin.userId!)];
      expect(await unread(agent)).toBe(2);
      expect((await archive(agent, first)).error).toBeNull();
      expect(await state(first)).toEqual({ a: true, r: true });
      expect(await unread(agent)).toBe(1);
      expect(await archive(agent, foreign)).toMatchObject({ data: [], error: null });
      expect(await archive(other, second)).toMatchObject({ data: [], error: null });
      expect(await withTenant(agent, (tx) => tx.$executeRaw`UPDATE notifications SET read_at=now(), archived_at=now() WHERE id=${foreign}::uuid`)).toBe(0);
      expect(await state(foreign)).toEqual({ a: false, r: false });
      // Without read_at the database refuses, so an unread alert is never hidden in the archive.
      expect((await archive(agent, second, { archived_at: now })).error?.code).toBe('23514');
      expect((await archive(agent, first, { archived_at: null })).error).toBeNull();
      expect(await state(first)).toEqual({ a: false, r: true });
    });

    it('archives all read alerts at once and leaves the unread ones', async () => {
      const read = [await alert(agent.userId!, true), await alert(agent.userId!, true)];
      const open = await alert(agent.userId!);
      const result = await run(agent, { operation: 'update', values: { archived_at: now }, projection: 'id', returning: true,
        filters: [{ field: 'read_at', op: 'gt', value: '1970-01-01T00:00:00Z' }, { field: 'archived_at', op: 'is', value: null }] });
      expect((result.data as { id: string }[]).map((row) => row.id).sort()).toEqual(read.sort());
      expect(await state(open)).toEqual({ a: false, r: false });
      const archived = await run(agent, { operation: 'select', projection: 'id', filters: [{ field: 'archived_at', op: 'gt', value: '1970-01-01T00:00:00Z' }] });
      expect((archived.data as unknown[]).length).toBe(2);
    });

    it('lets the app role change read_at and archived_at only', async () => {
      const id = await alert(agent.userId!);
      for (const values of [{ title: 'x' }, { body: 'x' }, { type: 'sla_breach' }, { user_id: agent.userId }, { read_at: now, link: '/x' }])
        expect((await archive(agent, id, values)).error, JSON.stringify(values)).not.toBeNull();
      await expect(withTenant(agent, (tx) => tx.$executeRaw`UPDATE notifications SET title='x' WHERE id=${id}::uuid`)).rejects.toThrow();
      expect((await archive(agent, id, { read_at: now })).error).toBeNull();
    });

    it('pages through older alerts without gaps or repeats, also when many have the same time', async () => {
      const all: string[] = [];
      for (let i = 0; i < 7; i += 1) all.push(await alert(agent.userId!, false, i < 5 ? "timestamptz '2026-12-01 10:00:00.123456+00'" : "timestamptz '2026-12-01 09:00:00+00'"));
      const seen: string[] = [];
      let cursor: { id: string; created_at: string } | null = null;
      for (let page = 0; page < 5; page += 1) {
        const result = await run(agent, { operation: 'select', projection: 'id,created_at', filters: [{ field: 'archived_at', op: 'is', value: null }],
          ...(cursor ? { or: [`created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.lt.${cursor.id})`] } : {}),
          orders: [{ field: 'created_at', ascending: false }, { field: 'id', ascending: false }], limit: 2 });
        const rows: { id: string; created_at: string }[] = result.data as never;
        if (!rows.length) break;
        seen.push(...rows.map((row) => row.id));
        cursor = rows.at(-1)!;
      }
      expect(seen).toHaveLength(7);
      expect([...seen].sort()).toEqual(all.sort());
    });

    it('refuses to archive while the switch is off; marking as read works as before', async () => {
      const id = await alert(agent.userId!);
      vi.stubEnv('INBOX_FIND_TOOLS_ENABLED', '');
      expect((await archive(agent, id)).error?.message).toMatch(/server-managed/);
      expect((await archive(agent, id, { read_at: now })).error).toBeNull();
      expect(await state(id)).toEqual({ a: false, r: true });
    });
  });
});
