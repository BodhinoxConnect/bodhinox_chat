// [TEN-01][SEC-03] GET/PUT /api/account/preferences/inbox-strip with real sessions, membership,
// CSRF and RLS: any member (viewer included) saves and reads only their own strip mode; another
// member of the same workspace and another workspace never see it; invalid modes save nothing;
// the database refuses an oversized value; the app role cannot write another member's row; the
// proxy refuses the PUT without the CSRF header.
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest,
  type FixtureUser, type TenantPair,
} from './fixtures';
import { callRoute } from './request-scope';

vi.mock('next/headers', async () => (await import('./request-scope')).nextHeadersMock);

const databases = fixtureDatabaseUrls();
const URL = '/api/account/preferences/inbox-strip';

describe.skipIf(!databases)('[TEN-01][SEC-03] Inbox strip mode is per member and per workspace', () => {
  let pair: TenantPair;
  const stored = async (accountId: string) => (await fixtureOwnerPool().query(
    'SELECT user_id::text AS user_id, inbox_strip_mode FROM member_preferences WHERE account_id=$1 AND inbox_strip_mode IS NOT NULL ORDER BY user_id',
    [accountId])).rows;
  const get = async (user: FixtureUser) => {
    const { GET } = await import('@/app/api/account/preferences/inbox-strip/route');
    const res = await callRoute(GET, await signedRequest(user, 'GET', URL));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    return (await res.json()).mode as string | null;
  };
  const put = async (user: FixtureUser, body: unknown) => {
    const { PUT } = await import('@/app/api/account/preferences/inbox-strip/route');
    return callRoute(PUT, await signedRequest(user, 'PUT', URL, body));
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'strip' });
  }, 60000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('lets a viewer save and read back their own mode', async () => {
    const viewer = pair.a.users.viewer;
    expect(await get(viewer)).toBeNull();
    const res = await put(viewer, { mode: 'unread' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: 'unread' });
    expect(await get(viewer)).toBe('unread');
    expect(await stored(pair.a.accountId)).toEqual([{ user_id: viewer.userId, inbox_strip_mode: 'unread' }]);
    expect(await (await put(viewer, { mode: 'pinned' })).json()).toEqual({ mode: 'pinned' });
    expect(await get(viewer)).toBe('pinned');
  });

  it('keeps each member’s mode apart inside one workspace', async () => {
    const { owner, agent, viewer } = pair.a.users;
    expect(await get(agent)).toBeNull();
    expect((await put(owner, { mode: 'mine' })).status).toBe(200);
    expect(await get(viewer)).toBe('pinned');
    expect(await get(owner)).toBe('mine');
    expect(await get(agent)).toBeNull();
  });

  it('never shows or changes one workspace’s mode from another', async () => {
    const before = await stored(pair.a.accountId);
    expect(await get(pair.b.users.owner)).toBeNull();
    expect((await put(pair.b.users.owner, { mode: 'recent' })).status).toBe(200);
    expect(await stored(pair.a.accountId)).toEqual(before);
    expect(await stored(pair.b.accountId)).toEqual([{ user_id: pair.b.users.owner.userId, inbox_strip_mode: 'recent' }]);
    expect(await get(pair.a.users.owner)).toBe('mine');
  });

  it('rejects unknown modes and extra fields, saving nothing', async () => {
    const agent = pair.a.users.agent;
    for (const body of [{ mode: 'everything' }, { mode: null }, { mode: 'recent', user_id: pair.a.users.owner.userId }, {}]) {
      const res = await put(agent, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await get(agent)).toBeNull();
  });

  it('caps the stored value and reads an unknown stored value as the default', async () => {
    const { admin } = pair.a.users;
    await expect(withTenant(admin.context, (tx) => tx.$executeRaw`
      INSERT INTO member_preferences(account_id,user_id,inbox_strip_mode)
      VALUES(${pair.a.accountId}::uuid,${admin.userId}::uuid,${'x'.repeat(25)})
      ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_strip_mode=EXCLUDED.inbox_strip_mode`)).rejects.toThrow(/inbox_strip_mode_check/);
    await withTenant(admin.context, (tx) => tx.$executeRaw`
      INSERT INTO member_preferences(account_id,user_id,inbox_strip_mode)
      VALUES(${pair.a.accountId}::uuid,${admin.userId}::uuid,'retired')
      ON CONFLICT (account_id,user_id) DO UPDATE SET inbox_strip_mode=EXCLUDED.inbox_strip_mode`);
    expect(await get(admin)).toBeNull();
  });

  it('does not let the app role write another member’s row', async () => {
    const { agent, viewer } = pair.a.users;
    const changed = await withTenant(agent.context, (tx) => tx.$executeRaw`
      UPDATE member_preferences SET inbox_strip_mode='recent'
      WHERE account_id=${pair.a.accountId}::uuid AND user_id=${viewer.userId}::uuid`);
    expect(changed).toBe(0);
    expect(await get(viewer)).toBe('pinned');
  });

  it('refuses the PUT at the proxy without the CSRF header', async () => {
    const { proxy } = await import('@/proxy');
    const request = await signedRequest(pair.a.users.owner, 'PUT', URL, { mode: 'recent' }, { omitCsrf: true });
    expect((await proxy(new NextRequest(request))).status).toBe(403);
  });
});
