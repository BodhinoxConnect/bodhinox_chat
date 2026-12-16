// [TEN-01][SEC-03] GET/PUT /api/account/preferences/contacts-columns with real sessions, membership,
// CSRF and RLS: any member (viewer included) saves and reads only their own choice; another member
// of the same workspace and another workspace never see it; invalid choices save nothing; the
// app role cannot write another member's row; the proxy refuses the PUT without the CSRF header.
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
const URL = '/api/account/preferences/contacts-columns';

describe.skipIf(!databases)('[TEN-01][SEC-03] Contacts columns are per member and per workspace', () => {
  let pair: TenantPair;
  const stored = async (accountId: string) => (await fixtureOwnerPool().query(
    'SELECT user_id::text AS user_id, contacts_columns FROM member_preferences WHERE account_id=$1 AND contacts_columns IS NOT NULL ORDER BY user_id',
    [accountId])).rows;
  const get = async (user: FixtureUser) => {
    const { GET } = await import('@/app/api/account/preferences/contacts-columns/route');
    const res = await callRoute(GET, await signedRequest(user, 'GET', URL));
    expect(res.status).toBe(200);
    return (await res.json()).columns as string[] | null;
  };
  const put = async (user: FixtureUser, body: unknown) => {
    const { PUT } = await import('@/app/api/account/preferences/contacts-columns/route');
    return callRoute(PUT, await signedRequest(user, 'PUT', URL, body));
  };

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'cols' });
  }, 60000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60000);

  it('lets a viewer save and read back their own choice', async () => {
    const viewer = pair.a.users.viewer;
    expect(await get(viewer)).toBeNull();
    const res = await put(viewer, { columns: ['created', 'tags', 'email'] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ columns: ['tags', 'email', 'created'] });
    expect(await get(viewer)).toEqual(['tags', 'email', 'created']);
    expect(await stored(pair.a.accountId)).toEqual([{ user_id: viewer.userId, contacts_columns: ['tags', 'email', 'created'] }]);
    const cleared = await put(viewer, { columns: [] });
    expect(await cleared.json()).toEqual({ columns: [] });
    expect(await get(viewer)).toEqual([]);
  });

  it('keeps each member’s choice apart inside one workspace', async () => {
    const { owner, agent, viewer } = pair.a.users;
    await put(viewer, { columns: ['city'] });
    expect(await get(agent)).toBeNull();
    expect((await put(owner, { columns: ['owner', 'company'] })).status).toBe(200);
    expect(await get(viewer)).toEqual(['city']);
    expect(await get(owner)).toEqual(['owner', 'company']);
  });

  it('never shows or changes one workspace’s choices from another', async () => {
    const before = await stored(pair.a.accountId);
    expect(await get(pair.b.users.owner)).toBeNull();
    expect((await put(pair.b.users.owner, { columns: ['email'] })).status).toBe(200);
    expect(await stored(pair.a.accountId)).toEqual(before);
    expect(await stored(pair.b.accountId)).toEqual([{ user_id: pair.b.users.owner.userId, contacts_columns: ['email'] }]);
    expect(await get(pair.a.users.owner)).toEqual(['owner', 'company']);
  });

  it('rejects unknown or duplicate columns and extra fields, saving nothing', async () => {
    const agent = pair.a.users.agent;
    for (const body of [{ columns: ['phone'] }, { columns: ['tags', 'tags'] }, { columns: ['tags'], user_id: pair.a.users.owner.userId }, {}]) {
      const res = await put(agent, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await get(agent)).toBeNull();
  });

  it('does not let the app role write another member’s row', async () => {
    const { agent, viewer } = pair.a.users;
    const changed = await withTenant(agent.context, (tx) => tx.$executeRaw`
      UPDATE member_preferences SET contacts_columns='["email"]'::jsonb
      WHERE account_id=${pair.a.accountId}::uuid AND user_id=${viewer.userId}::uuid`);
    expect(changed).toBe(0);
    await expect(withTenant(agent.context, (tx) => tx.$executeRaw`
      INSERT INTO member_preferences(account_id,user_id,contacts_columns)
      VALUES(${pair.a.accountId}::uuid,${pair.a.users.admin.userId}::uuid,'["email"]'::jsonb)`)).rejects.toThrow();
    expect(await get(viewer)).toEqual(['city']);
  });

  it('refuses the PUT at the proxy without the CSRF header', async () => {
    const { proxy } = await import('@/proxy');
    const request = await signedRequest(pair.a.users.owner, 'PUT', URL, { columns: ['email'] }, { omitCsrf: true });
    expect((await proxy(new NextRequest(request))).status).toBe(403);
  });
});
