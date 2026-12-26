// S7b on PostgreSQL, through the real session, membership and row rules: `source` is kept by an insert and an update, comes
// back in the contacts list and on the contact, a viewer cannot write it, and another workspace neither reads nor changes it.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair }
  from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { mergeContacts } from './merge';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

const q = async (sql: string, values: unknown[] = []) => (await fixtureOwnerPool().query(sql, values)).rows;
let n = 0;
const phone = () => `+9191${String(Date.now()).slice(-5)}${String(++n).padStart(3, '0')}`;

describe.skipIf(!fixtureDatabaseUrls())('source on contacts', { timeout: 120_000 }, () => {
  let pair: TenantPair;
  const query = (values: Record<string, unknown>) => new URLSearchParams(Object.entries(values).map(([k, v]) => [k, JSON.stringify(v)]));

  async function crm(user: FixtureUser, method: 'POST' | 'PATCH', body: unknown, params: Record<string, unknown> = {}) {
    const route = await import('@/app/api/crm/[resource]/route');
    return callRoute(route[method], await signedRequest(user, method, `/api/crm/contacts?${query({ returning: true, ...params })}`, body), { resource: 'contacts' });
  }
  const add = (user: FixtureUser, source: unknown) =>
    crm(user, 'POST', { user_id: user.userId, account_id: user.context.accountId, name: 'Asha', phone: phone(), source });

  async function listed(user: FixtureUser, id: string) {
    const { GET } = await import('@/app/api/contacts/bulk/view/route');
    const body = await (await callRoute(GET, await signedRequest(user, 'GET', '/api/contacts/bulk/view?offset=0&limit=50'))).json();
    return (body.contacts as { id: string; source: string | null }[]).find((c) => c.id === id);
  }
  async function opened(user: FixtureUser, id: string) {
    const { GET } = await import('@/app/api/contacts/[id]/route');
    return callRoute(GET, await signedRequest(user, 'GET', `/api/contacts/${id}`), { id });
  }

  beforeAll(async () => { pair = await createTenantPair({ label: 'contact-source' }); });
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('an insert and an update keep it, and the list and the contact return it', async () => {
    const { agent, viewer } = pair.a.users;
    const added = await add(agent, 'Trade fair');
    expect(added.status).toBeLessThan(300);
    const [row] = (await added.json()).data;
    expect(row.source).toBe('Trade fair');
    const changed = await crm(agent, 'PATCH', { source: 'Website' }, { filters: [{ field: 'id', op: 'eq', value: row.id }] });
    expect(changed.status).toBe(200);
    expect((await listed(viewer, row.id))?.source).toBe('Website');
    expect((await (await opened(viewer, row.id)).json()).source).toBe('Website');
  });

  it('refuses more than 60 characters and a viewer', async () => {
    expect((await add(pair.a.users.agent, 'x'.repeat(61))).status).toBe(400);
    expect((await add(pair.a.users.agent, 'x'.repeat(60))).status).toBeLessThan(300);
    expect((await add(pair.a.users.viewer, 'Walk-in')).status).toBe(403);
    await expect(q('UPDATE contacts SET source=$2 WHERE account_id=$1', [pair.a.accountId, 'x'.repeat(61)])).rejects.toMatchObject({ code: '23514' });
  });

  it('another workspace neither reads nor changes it', async () => {
    const [{ id }] = await q("INSERT INTO contacts(account_id,user_id,phone,name,source) VALUES($1,$2,$3,'Asha','Private') RETURNING id",
      [pair.a.accountId, pair.a.users.owner.userId, phone()]);
    const stranger = pair.b.users.owner;
    expect(await listed(stranger, id)).toBeUndefined();
    expect((await opened(stranger, id)).status).toBe(404);
    await crm(stranger, 'PATCH', { source: 'Taken' }, { filters: [{ field: 'id', op: 'eq', value: id }] });
    expect((await q('SELECT source FROM contacts WHERE id=$1', [id]))[0].source).toBe('Private');
  });

  it('a merge fills a missing source and keeps an existing one', async () => {
    const make = async (source: string | null) => (await q('INSERT INTO contacts(account_id,user_id,phone,name,source) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [pair.a.accountId, pair.a.users.owner.userId, '', randomUUID(), source]))[0].id as string;
    const actor = { accountId: pair.a.accountId, userId: pair.a.users.admin.userId, role: 'admin' as const };
    for (const [kept, merged, result] of [[null, 'Referral', 'Referral'], ['Shop', 'Referral', 'Shop']] as const) {
      const keep = await make(kept);
      await mergeContacts(actor, keep, await make(merged));
      expect((await q('SELECT source FROM contacts WHERE id=$1', [keep]))[0].source).toBe(result);
    }
  });
});
