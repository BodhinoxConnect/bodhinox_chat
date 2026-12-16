// Platform dashboard and manual subscription control on a real PostgreSQL:
// only the platform role runs the new definers (and still reads no table),
// the overview counts a seeded mix exactly, the subscribers list filters and
// carries its stored columns, crm_platform_set_subscription validates in SQL,
// pins the plan's current version, writes both audit rows, never touches
// provider ids, changes entitlements at once and archives (never deletes) on
// a downgrade, another workspace is unaffected, and the lifecycle sweep keeps
// a manual change until its paid-until runs out (then grace).
// Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getEntitlements } from '@/lib/billing/entitlements';
import { runLifecycleSweep } from '@/lib/billing/subscriptions';
import { enforcePlanLimits } from '@/lib/billing/downgrade';
import type { PlatformAdmin, PlatformOverview } from '@/types/platform';
import { platformOverview, platformSetSubscription } from './db';
import { changeSubscription } from './subscription';
import { listTenants } from './tenants';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
const big = `ovb_${tag}`, small = `ovs_${tag}`;
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `ops-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: randomUUID() };
// paid, trial, past due (grace), billing-suspended, cancelled, free, no row, admin-suspended, closing, provider-billed
const ids = { paid: randomUUID(), trial: randomUUID(), grace: randomUUID(), billing: randomUUID(), cancelled: randomUUID(), free: randomUUID(),
  none: randomUUID(), held: randomUUID(), closing: randomUUID(), provider: randomUUID() };
const owners = Object.fromEntries(Object.keys(ids).map((k) => [k, randomUUID()])) as Record<keyof typeof ids, string>;
const denied = expect.objectContaining({ code: '42501' });
let owner: pg.Client, app: pg.Client, worker: pg.Client, auth: pg.Client, platform: pg.Client;
let before: PlatformOverview;

const day = (n: number) => new Date(Date.now() + n * 86_400_000);
const subRow = async (account: string) => (await owner.query('SELECT * FROM account_subscriptions WHERE account_id=$1', [account])).rows[0];
const plan = async (account: string) => {
  const key = (Object.keys(ids) as (keyof typeof ids)[]).find((k) => ids[k] === account)!;
  return withTenant({ accountId: account, userId: owners[key], role: 'owner' }, (tx) => getEntitlements(tx, account));
};

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform dashboard and subscription control on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    auth = new pg.Client({ connectionString: authUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [owner, app, worker, auth, platform]) await c.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    before = await platformOverview();

    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Big',951,'{"contact_export":true}','{}'),
      ($2,'Small',950,'{}','{"segments":1}')`, [big, small]);
    await owner.query(`INSERT INTO plan_versions(plan_id,version,features,limits) VALUES($1,1,'{"contact_export":true}','{}'),($2,1,'{}','{"segments":1}')`, [big, small]);
    for (const [key, id] of Object.entries(ids) as [keyof typeof ids, string][]) {
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,$3,'test-only-hash')",
        [owners[key], `${owners[key]}@example.invalid`, `Owner ${key}`]);
      await owner.query(`INSERT INTO accounts(id,name,owner_user_id,slug,created_at) VALUES($1,$2,$3,$4,${key === 'free' ? "now()-interval '20 days'" : 'now()'})`,
        [id, `OV ${tag} ${key}`, owners[key], `ov-${tag}-${key}`]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owners[key]]);
    }
    const v = async (p: string) => (await owner.query('SELECT id FROM plan_versions WHERE plan_id=$1 AND version=1', [p])).rows[0].id;
    const vb = await v(big);
    const sub = (account: string, status: string, extra = '', values: unknown[] = []) => owner.query(
      `INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id${extra ? `,${extra.split('=')[0]}` : ''}) VALUES($1,$2,$3,$4${extra ? ',$5' : ''})`,
      [account, big, status, vb, ...values]);
    await sub(ids.paid, 'active', 'current_period_end=', [day(3)]);
    await sub(ids.trial, 'trialing', 'trial_ends_at=', [day(2)]);
    await sub(ids.grace, 'grace', 'grace_ends_at=', [day(5)]);
    await sub(ids.billing, 'suspended', 'suspended_at=', [day(-1)]);
    await sub(ids.cancelled, 'cancelled');
    await owner.query("INSERT INTO account_subscriptions(account_id,plan_id,status) VALUES($1,'free','active'),($2,'free','active')", [ids.free, ids.held]);
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id,provider,provider_customer_id,provider_subscription_id,"interval",current_period_end)
      VALUES($1,$2,'active',$3,'razorpay',$4,$5,'month',$6)`, [ids.provider, big, vb, `cust_${tag}`, `sub_${tag}`, day(20)]);
    await owner.query("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'Abuse report under review',$2)",
      [ids.held, ops.email]);
    await owner.query("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,deletion_requested_by,purge_after) VALUES($1,'closing',now(),$2,now()+interval '30 days')",
      [ids.closing, owners.closing]);
    // Channels on the paid workspace: one connected and one disconnected number, one Instagram account.
    await owner.query(`INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'tok','connected'),($1,$2,$4,'','disconnected')`,
      [ids.paid, owners.paid, `pn1${tag}`, `pn2${tag}`]);
    await owner.query("INSERT INTO instagram_accounts(account_id,ig_user_id,status,access_token_enc) VALUES($1,$2,'active','enc:test-only')", [ids.paid, String(Date.now()) + String(Math.floor(Math.random() * 1e6))]);
    await owner.query("INSERT INTO auth_sessions(user_id,account_id,csrf_hash,expires_at,created_at) VALUES($1,$2,'x',now()+interval '1 day',now()-interval '2 hours')",
      [owners.paid, ids.paid]);
    // Two saved segments on the no-subscription workspace, for the downgrade archive.
    for (const n of [1, 2])
      await owner.query(`INSERT INTO segments(account_id,user_id,name,filter,updated_at) VALUES($1,$2,$3,'{"conditions":[]}',now()-make_interval(days => $4::int))`,
        [ids.none, owners.none, `Seg ${n}`, n]);
  });

  afterAll(async () => {
    if (owner) {
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [Object.values(ids)]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [Object.values(ids)]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [Object.values(owners)]);
      await owner.query('DELETE FROM plan_versions WHERE plan_id = ANY($1)', [[big, small]]);
      await owner.query('DELETE FROM plans WHERE id = ANY($1)', [[big, small]]);
      // platform_audit_log is append-only by design: its test rows stay.
    }
    for (const c of [owner, app, worker, auth, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('runs the new definers for the platform role only, which still reads no table', async () => {
    for (const client of [app, worker, auth]) {
      await expect(client.query('SELECT crm_platform_overview()')).rejects.toEqual(denied);
      await expect(client.query('SELECT * FROM crm_platform_tenants(NULL,NULL,1,NULL,NULL)')).rejects.toEqual(denied);
      await expect(client.query("SELECT crm_platform_set_subscription($1,'x@y.z','test reason',$2,'active',NULL,NULL,NULL,NULL,NULL,NULL)", [ids.none, big]))
        .rejects.toEqual(denied);
    }
    await expect(app.query('SELECT crm_platform_subscription_state(true,$1,$2)', ['active', 'pro'])).rejects.toEqual(denied);
    expect((await platform.query('SELECT crm_platform_overview() AS o')).rows[0].o).toHaveProperty('total');
    for (const table of ['account_subscriptions', 'accounts', 'audit_logs', 'auth_sessions'])
      await expect(platform.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toEqual(denied);
    await expect(platform.query('UPDATE account_subscriptions SET status=$1', ['active'])).rejects.toEqual(denied);
  });

  it('counts the seeded mix exactly', async () => {
    const after = await platformOverview();
    const delta = (a: number, b: number) => a - b;
    expect(delta(after.total, before.total)).toBe(10);
    expect(Object.fromEntries(Object.entries(after.states).map(([k, n]) => [k, delta(n, before.states[k as keyof typeof before.states] ?? 0)])))
      .toEqual({ paid: 2, trial: 1, past_due: 1, billing_suspended: 1, cancelled: 1, free: 2, legacy: 2 });
    expect(delta(after.admin_suspended, before.admin_suspended)).toBe(1);
    expect(delta(after.closing, before.closing)).toBe(1);
    expect(delta(after.signups_7d, before.signups_7d)).toBe(9);
    expect(delta(after.signups_30d, before.signups_30d)).toBe(10);
    expect(delta(after.trials_ending_7d, before.trials_ending_7d)).toBe(1);
    expect(delta(after.paid_ending_7d, before.paid_ending_7d)).toBe(1);
    // Resolved plan: big for paid, trial, grace and provider; free for billing-suspended and cancelled (non-granting).
    expect(after.by_plan[big]).toBe(4);
    expect(after.by_plan[small]).toBeUndefined();
    expect(delta(after.whatsapp_numbers, before.whatsapp_numbers)).toBe(1);
    expect(delta(after.instagram_accounts, before.instagram_accounts)).toBe(1);
  });

  it('lists subscribers with their stored columns and filters by state and plan', async () => {
    const all = await listTenants({ search: `OV ${tag}`, cursor: null, limit: 100 });
    expect(all.tenants).toHaveLength(10);
    const paid = all.tenants.find((r) => r.accountId === ids.paid)!;
    expect(paid).toMatchObject({ slug: `ov-${tag}-paid`, ownerName: 'Owner paid', ownerEmail: `${owners.paid}@example.invalid`, planId: big, planVersion: 1,
      subscriptionStatus: 'active', subscriptionState: 'paid', hasProviderSubscription: false, whatsappNumbers: 1, instagramAccounts: 1, memberCount: 1 });
    expect(paid.lastSignInAt).not.toBeNull();
    expect(all.tenants.find((r) => r.accountId === ids.none)).toMatchObject({ planId: 'enterprise', subscriptionState: 'legacy', lastSignInAt: null });
    const state = async (s: Parameters<typeof listTenants>[0]['state']) =>
      (await listTenants({ search: `OV ${tag}`, cursor: null, limit: 100, state: s })).tenants.map((r) => r.accountId).sort();
    expect(await state('past_due')).toEqual([ids.grace]);
    expect(await state('paid')).toEqual([ids.paid, ids.provider].sort());
    expect(await state('admin_suspended')).toEqual([ids.held]);
    // No subscription row at all is its own state, not Free.
    expect(await state('legacy')).toEqual([ids.closing, ids.none].sort());
    expect(await state('closing')).toEqual([ids.closing]);
    expect(await state('free')).toEqual([ids.free, ids.held].sort());
    expect((await listTenants({ search: `OV ${tag}`, cursor: null, limit: 100, plan: 'free' })).tenants.map((r) => r.accountId).sort())
      .toEqual([ids.billing, ids.cancelled, ids.free, ids.held].sort());
    // Search by link name, too.
    expect((await listTenants({ search: `ov-${tag}-trial`, cursor: null, limit: 10 })).tenants.map((r) => r.accountId)).toEqual([ids.trial]);
  });

  it('validates a manual change in SQL', async () => {
    const set = (over: Partial<Parameters<typeof platformSetSubscription>[0]>) => platformSetSubscription({
      accountId: ids.none, adminEmail: ops.email, reason: 'Paid by bank transfer', plan: big, status: 'active', trialEndsAt: null,
      currentPeriodEnd: day(30), payment: null, ...over });
    await expect(set({ plan: `nope_${tag}` })).rejects.toMatchObject({ code: 'unknown_plan', status: 404 });
    await expect(set({ accountId: randomUUID() })).rejects.toMatchObject({ code: 'unknown_account' });
    await expect(set({ reason: '  x ' })).rejects.toMatchObject({ code: 'reason_required', status: 400 });
    await expect(set({ reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'reason_required' });
    await expect(set({ status: 'paused' as never })).rejects.toMatchObject({ code: 'invalid_subscription_status', status: 400 });
    await expect(set({ currentPeriodEnd: day(-1) })).rejects.toMatchObject({ code: 'invalid_subscription_dates' });
    await expect(set({ currentPeriodEnd: day(4000) })).rejects.toMatchObject({ code: 'invalid_subscription_dates' });
    await expect(set({ status: 'trialing', trialEndsAt: null })).rejects.toMatchObject({ code: 'invalid_subscription_dates' });
    const payment = { amountMinor: 118000, currency: 'INR', paidAt: day(-1), reference: 'NEFT 42' };
    await expect(set({ status: 'trialing', trialEndsAt: day(5), payment })).rejects.toMatchObject({ code: 'invalid_payment' });
    await expect(set({ currentPeriodEnd: null, payment })).rejects.toMatchObject({ code: 'invalid_payment' });
    await expect(set({ payment: { ...payment, paidAt: day(-400) } })).rejects.toMatchObject({ code: 'invalid_payment' });
    await expect(set({ payment: { ...payment, currency: 'inr' } })).rejects.toMatchObject({ code: 'invalid_payment' });
    await expect(set({ payment: { ...payment, amountMinor: 0 } })).rejects.toMatchObject({ code: 'invalid_payment' });
    // A paid plan set active by hand needs its paid-until date (the sweep moves it on from there).
    await expect(set({ currentPeriodEnd: null })).rejects.toMatchObject({ code: 'paid_until_required', status: 400 });
    // Nothing was written by any refusal.
    expect(await subRow(ids.none)).toBeUndefined();
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='subscription.admin_changed'", [ids.none])).rows[0].n).toBe(0);
  });

  it('records an offline payment: pinned plan, both audit rows, entitlements at once, another workspace untouched', async () => {
    expect((await plan(ids.none)).planId).toBe('enterprise');
    const otherBefore = await subRow(ids.paid);
    const paidUntil = day(30);
    const result = await changeSubscription(ops, ids.none, { plan: big, status: 'active', trialEndsAt: null, currentPeriodEnd: paidUntil.toISOString(),
      reason: 'Paid by bank transfer', payment: { amountMinor: 118000, currency: 'INR', paidAt: day(-1).toISOString(), reference: ' NEFT 42 ' } });
    expect(result).toMatchObject({ changed: true, archived: null, archiveFailed: false, archiveQueued: false,
      after: { plan_id: big, status: 'active', plan_version: 1 } });
    const row = await subRow(ids.none);
    const current = (await owner.query('SELECT v.id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.version=p.current_version WHERE p.id=$1', [big])).rows[0].id;
    expect(row).toMatchObject({ plan_id: big, status: 'active', plan_version_id: current, provider: null, provider_subscription_id: null });
    expect(new Date(row.current_period_end).getTime()).toBe(paidUntil.getTime());
    // Entitlements follow at once, through the app role's own read.
    expect(await plan(ids.none)).toMatchObject({ planId: big, features: expect.objectContaining({ contact_export: true }) });

    const platformRow = (await owner.query("SELECT * FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed'", [ids.none])).rows;
    expect(platformRow).toHaveLength(1);
    expect(platformRow[0]).toMatchObject({ admin_email: ops.email, reason: 'Paid by bank transfer' });
    expect(platformRow[0].detail).toMatchObject({ before: null, after: { plan_id: big, status: 'active', plan_version: 1 }, has_provider_subscription: false,
      offline_payment: { amount_minor: 118000, currency: 'INR', reference: 'NEFT 42' } });
    const tenantRow = (await owner.query("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='subscription.admin_changed'", [ids.none])).rows;
    expect(tenantRow).toHaveLength(1);
    expect(tenantRow[0].user_id).toBeNull();
    expect(tenantRow[0].metadata).toMatchObject({ platform_admin_email: ops.email, platform_audit_id: platformRow[0].id,
      after: { plan_id: big }, offline_payment: { amount_minor: 118000 } });
    // Another workspace: row and entitlements unchanged.
    expect(await subRow(ids.paid)).toEqual(otherBefore);
    expect((await plan(ids.free)).planId).toBe('free');

    // The same offline payment again (a double click, a retry): the first result, nothing written, even with a new reason.
    const dup = await platformSetSubscription({ accountId: ids.none, adminEmail: ops.email, reason: 'Clicked save twice', plan: big, status: 'active',
      trialEndsAt: null, currentPeriodEnd: day(60), payment: { amountMinor: 118000, currency: 'INR', paidAt: new Date(platformRow[0].detail.offline_payment.paid_at), reference: 'NEFT 42' } });
    expect(dup).toMatchObject({ changed: true, duplicate: true, archiveQueued: false, after: { plan_id: big } });
    expect(new Date((await subRow(ids.none)).current_period_end).getTime()).toBe(paidUntil.getTime());
    expect((await owner.query("SELECT count(*)::int AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed'", [ids.none])).rows[0].n).toBe(1);

    // The same values again change and write nothing.
    const again = await changeSubscription(ops, ids.none, { plan: big, status: 'active', trialEndsAt: null, currentPeriodEnd: row.current_period_end.toISOString(),
      reason: 'Same values again', payment: null });
    expect(again.changed).toBe(false);
    expect((await owner.query("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='subscription.admin_changed'", [ids.none])).rows[0].n).toBe(1);
  });

  it('downgrades with the existing archive, queued in the same transaction and run by the worker, never deleting', async () => {
    const result = await changeSubscription(ops, ids.none, { plan: small, status: 'active', trialEndsAt: null, currentPeriodEnd: day(30).toISOString(),
      reason: 'Moved to the small plan', payment: null });
    expect(result).toMatchObject({ changed: true, archived: null, archiveFailed: false, archiveQueued: true });
    const jobs = (await owner.query("SELECT status, run_at <= now() AS due FROM jobs WHERE tenant_id=$1 AND type='billing.enforce_plan_limits'", [ids.none])).rows;
    expect(jobs).toEqual([{ status: 'pending', due: true }]);
    // Nothing archived in the request; the worker's run archives, and a second run changes nothing.
    expect((await owner.query('SELECT count(*)::int AS n FROM segments WHERE account_id=$1 AND archived_at IS NOT NULL', [ids.none])).rows[0].n).toBe(0);
    expect((await enforcePlanLimits(ids.none)).segments).toMatchObject({ archived: 1 });
    expect((await enforcePlanLimits(ids.none)).segments).toMatchObject({ archived: 0, restored: 0 });
    const detail = (await owner.query("SELECT detail FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed' ORDER BY created_at DESC, id DESC LIMIT 1",
      [ids.none])).rows[0].detail;
    expect(detail.archive_queued).toBe(true);
    const segments = (await owner.query('SELECT archived_at IS NOT NULL AS archived FROM segments WHERE account_id=$1', [ids.none])).rows;
    expect(segments).toHaveLength(2);
    expect(segments.filter((s) => s.archived)).toHaveLength(1);
    expect((await plan(ids.none)).limits.segments).toBe(1);
  });

  it('never changes provider ids on a provider-billed workspace, and needs the admin to acknowledge the live provider subscription', async () => {
    const change = { plan: small, status: 'past_due' as const, trialEndsAt: null, currentPeriodEnd: day(20).toISOString(), reason: 'Customer asked to pause', payment: null };
    const before = await subRow(ids.provider);
    await expect(changeSubscription(ops, ids.provider, change)).rejects.toMatchObject({ code: 'provider_subscription_live', status: 409 });
    expect(await subRow(ids.provider)).toEqual(before);
    expect((await owner.query("SELECT count(*)::int AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed'", [ids.provider])).rows[0].n).toBe(0);
    await changeSubscription(ops, ids.provider, { ...change, acknowledgeProviderSubscription: true });
    const row = await subRow(ids.provider);
    expect(row).toMatchObject({ plan_id: small, status: 'past_due', provider: 'razorpay', provider_customer_id: `cust_${tag}`,
      provider_subscription_id: `sub_${tag}`, interval: 'month' });
    const detail = (await owner.query("SELECT detail FROM platform_audit_log WHERE target_account_id=$1 AND action='subscription.admin_changed'", [ids.provider])).rows[0].detail;
    expect(detail.has_provider_subscription).toBe(true);
    expect(detail.acknowledged_provider_subscription).toBe(true);
  });

  it('keeps a manual change through the sweep until its paid-until runs out, then starts grace', async () => {
    const kept = await subRow(ids.none);
    await runLifecycleSweep(ids.none, null);
    expect(await subRow(ids.none)).toEqual(kept);
    expect((await worker.query('SELECT account_id FROM crm_accounts_for_billing_sweep() WHERE account_id=$1', [ids.none])).rows).toEqual([]);

    // Two days after the paid-until date.
    await owner.query("UPDATE account_subscriptions SET current_period_end=now()-interval '2 days' WHERE account_id=$1", [ids.none]);
    expect((await worker.query('SELECT account_id FROM crm_accounts_for_billing_sweep() WHERE account_id=$1', [ids.none])).rows).toEqual([{ account_id: ids.none }]);
    await runLifecycleSweep(ids.none, null);
    const grace = await subRow(ids.none);
    expect(grace).toMatchObject({ status: 'grace', plan_id: small });
    expect(new Date(grace.grace_ends_at).getTime()).toBeGreaterThan(day(6).getTime());
    // Still on the plan while in grace; the owner is told.
    expect((await plan(ids.none)).planId).toBe(small);
    expect((await owner.query("SELECT count(*)::int AS n FROM notifications WHERE account_id=$1 AND dedupe_key LIKE '%grace_started:%'", [ids.none])).rows[0].n).toBe(1);
    // A free-plan row is never expired.
    await owner.query("UPDATE account_subscriptions SET current_period_end=now()-interval '2 days' WHERE account_id=$1", [ids.free]);
    expect((await worker.query('SELECT account_id FROM crm_accounts_for_billing_sweep() WHERE account_id=$1', [ids.free])).rows).toEqual([]);
  });
});
