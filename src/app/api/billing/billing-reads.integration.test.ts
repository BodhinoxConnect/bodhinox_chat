// Who reads billing data, through the real session, membership and restriction rows: the owner and admins with
// 'settings.billing'. The plan and its state stay readable for every member.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import {
  cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, fixtureOwnerPool, signedRequest, type FixtureUser, type TenantPair,
} from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);

describe.skipIf(!fixtureDatabaseUrls())('billing reads on PostgreSQL', { timeout: 120_000 }, () => {
  let pair: TenantPair, invoiceId: string;

  /** HTTP status of every billing read, by name. */
  async function statuses(user: FixtureUser) {
    const get = async (path: string) => signedRequest(user, 'GET', `/api/billing/${path}`);
    return {
      invoices: (await callRoute((await import('./invoices/route')).GET, await get('invoices'))).status,
      invoice: (await callRoute((await import('./invoices/[id]/route')).GET, await get(`invoices/${invoiceId}`), { id: invoiceId })).status,
      profile: (await callRoute((await import('./profile/route')).GET, await get('profile'))).status,
      addOns: (await callRoute((await import('./add-ons/route')).GET, await get('add-ons'))).status,
      downgrade: (await callRoute((await import('./downgrade-plan/route')).GET, await get('downgrade-plan'))).status,
      subscription: (await callRoute((await import('./subscription/route')).GET, await get('subscription'))).status,
      plan: (await callRoute((await import('../account/plan/route')).GET, await signedRequest(user, 'GET', '/api/account/plan'))).status,
    };
  }
  const all = (status: number) => ({ invoices: status, invoice: status, profile: status, addOns: status, downgrade: status, subscription: 200, plan: 200 });

  beforeAll(async () => {
    pair = await createTenantPair({ label: 'billing-reads' });
    const { rows } = await fixtureOwnerPool().query(`INSERT INTO invoices(account_id,number,subtotal_minor,igst_minor,total_minor,place_of_supply_state_code)
      VALUES($1,$2,100000,18000,118000,'27') RETURNING id::text`, [pair.a.accountId, `T/2026-27/${String(Date.now()).slice(-9)}`]);
    invoiceId = rows[0].id;
  }, 120_000);
  afterAll(async () => {
    if (pair) await cleanupTenants([pair.a.accountId, pair.b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  }, 60_000);

  it('follows the billing permission of the admin role, per workspace, and never limits the owner', async () => {
    const { owner, admin, agent } = pair.a.users;
    expect(await statuses(owner)).toEqual(all(200));
    expect(await statuses(admin)).toEqual(all(200));
    expect(await statuses(agent)).toEqual(all(403));

    const db = fixtureOwnerPool();
    await db.query("INSERT INTO role_permission_restrictions(account_id,role,permission) VALUES($1,'admin','settings.billing')", [pair.a.accountId]);
    expect(await statuses(admin)).toEqual(all(403));
    expect(await statuses(owner)).toEqual(all(200));
    // The other workspace's admins keep theirs (the invoice is not theirs).
    expect(await statuses(pair.b.users.admin)).toEqual({ ...all(200), invoice: 404 });

    await db.query("DELETE FROM role_permission_restrictions WHERE account_id=$1 AND role='admin'", [pair.a.accountId]);
    expect(await statuses(admin)).toEqual(all(200));
  });
});
