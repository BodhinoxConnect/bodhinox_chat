// Per-workspace entitlement overrides on a real PostgreSQL: tenant roles read only their own
// workspace's unexpired override through billing_entitlement_override() and can neither read the
// table nor write it; only the platform role runs the crm_platform_* functions (and still reads no
// table); an override unlocks a feature on a small plan and locks one on a big plan without touching
// another workspace; the SQL validates keys against the catalogue functions, values, reason and end
// date; both audit rows are written; an expired override stops applying; lowering a limit archives
// the excess (deleting nothing) and removing the override restores it.
// Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getEntitlements, PlanLimitError, requireFeature } from '@/lib/billing/entitlements';
import type { PlatformAdmin } from '@/types/platform';
import { platformSetEntitlementOverrides } from './db';
import { getWorkspaceEntitlements, setWorkspaceEntitlements } from './entitlements';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
const big = `eob_${tag}`, small = `eos_${tag}`;
const ops: PlatformAdmin = { userId: randomUUID(), sessionId: randomUUID(), email: `ops-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: randomUUID() };
// small: a small-plan workspace; big: a big-plan workspace; other: untouched by every override.
const ids = { small: randomUUID(), big: randomUUID(), other: randomUUID() };
const owners = { small: randomUUID(), big: randomUUID(), other: randomUUID() };
const denied = expect.objectContaining({ code: '42501' });
let owner: pg.Client, app: pg.Client, worker: pg.Client, platform: pg.Client;

const ent = (key: keyof typeof ids) =>
  withTenant({ accountId: ids[key], userId: owners[key], role: 'owner' }, (tx) => getEntitlements(tx, ids[key]));
const day = (n: number) => new Date(Date.now() + n * 86_400_000);
const count = async (sql: string, values: unknown[]) => (await owner.query(sql, values)).rows[0].n as number;
/** Runs `sql` as a tenant role inside a transaction scoped to `account`. */
async function asTenant(client: pg.Client, account: string, sql: string, values: unknown[] = []) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.account_role', 'owner', true)", [account]);
    return (await client.query(sql, values)).rows;
  } finally {
    await client.query('ROLLBACK');
  }
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !platformUrl)('Per-workspace entitlement overrides on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [owner, app, worker, platform]) await c.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');

    await owner.query(`INSERT INTO plans(id,name,sort,features,limits) VALUES($1,'Big',953,'{"contact_export":true}','{}'),
      ($2,'Small',952,'{}','{"segments":5}')`, [big, small]);
    await owner.query(`INSERT INTO plan_versions(plan_id,version,features,limits) VALUES($1,1,'{"contact_export":true}','{}'),($2,1,'{}','{"segments":5}')`, [big, small]);
    for (const key of Object.keys(ids) as (keyof typeof ids)[]) {
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,$3,'test-only-hash')",
        [owners[key], `${owners[key]}@example.invalid`, `Owner ${key}`]);
      await owner.query('INSERT INTO accounts(id,name,owner_user_id,slug) VALUES($1,$2,$3,$4)', [ids[key], `EO ${tag} ${key}`, owners[key], `eo-${tag}-${key}`]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [ids[key], owners[key]]);
      const plan = key === 'big' ? big : small;
      await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,plan_version_id)
        SELECT $1, $2, 'active', v.id FROM plan_versions v WHERE v.plan_id=$2 AND v.version=1`, [ids[key], plan]);
    }
    // Three saved segments on the big-plan workspace, for the archive.
    for (const n of [1, 2, 3])
      await owner.query(`INSERT INTO segments(account_id,user_id,name,filter,updated_at) VALUES($1,$2,$3,'{"conditions":[]}',now()-make_interval(days => $4::int))`,
        [ids.big, owners.big, `Seg ${n}`, n]);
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
    for (const c of [owner, app, worker, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('keeps the table behind FORCE RLS with no role grants; only the platform role runs the console functions', async () => {
    const [table] = (await owner.query(`SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced FROM pg_class c
      WHERE c.relname='account_entitlement_overrides'`)).rows;
    expect(table).toEqual({ rls: true, forced: true });
    for (const client of [app, worker, platform]) {
      await expect(client.query('SELECT 1 FROM account_entitlement_overrides LIMIT 1')).rejects.toEqual(denied);
      await expect(client.query("INSERT INTO account_entitlement_overrides(account_id,reason,set_by_email) VALUES($1,'test reason','x@y.z')",
        [ids.small])).rejects.toEqual(denied);
      await expect(client.query("UPDATE account_entitlement_overrides SET features='{}'")).rejects.toEqual(denied);
      await expect(client.query('DELETE FROM account_entitlement_overrides')).rejects.toEqual(denied);
    }
    for (const client of [app, worker]) {
      await expect(client.query('SELECT crm_platform_entitlements($1)', [ids.small])).rejects.toEqual(denied);
      await expect(client.query("SELECT crm_platform_set_entitlement_overrides($1,'{}','{}',NULL,'x@y.z','test reason')", [ids.small]))
        .rejects.toEqual(denied);
    }
    await expect(platform.query('SELECT * FROM billing_entitlement_override()')).rejects.toEqual(denied);
    expect((await platform.query('SELECT crm_platform_entitlements($1) AS e', [ids.small])).rows[0].e).toHaveProperty('plan');
  });

  it('validates the set in SQL against the catalogue functions and writes nothing on a refusal', async () => {
    const set = (over: Partial<Parameters<typeof platformSetEntitlementOverrides>[0]>) => platformSetEntitlementOverrides({
      accountId: ids.small, features: { contact_export: true }, limits: {}, expiresAt: null, adminEmail: ops.email, reason: 'Pilot for a partner', ...over });
    await expect(set({ features: { no_such_feature: true } })).rejects.toMatchObject({ code: 'invalid_entitlement_override', status: 400 });
    await expect(set({ features: { contact_export: 'yes' as never } })).rejects.toMatchObject({ code: 'invalid_entitlement_override' });
    await expect(set({ limits: { no_such_limit: 1 } })).rejects.toMatchObject({ code: 'invalid_entitlement_override' });
    await expect(set({ limits: { segments: -1 } })).rejects.toMatchObject({ code: 'invalid_entitlement_override' });
    await expect(set({ limits: { segments: 1.5 } })).rejects.toMatchObject({ code: 'invalid_entitlement_override' });
    await expect(set({ limits: { segments: '5' as never } })).rejects.toMatchObject({ code: 'invalid_entitlement_override' });
    await expect(set({ expiresAt: day(-1) })).rejects.toMatchObject({ code: 'invalid_override_expiry', status: 400 });
    await expect(set({ expiresAt: day(4000) })).rejects.toMatchObject({ code: 'invalid_override_expiry' });
    await expect(set({ reason: '  x ' })).rejects.toMatchObject({ code: 'reason_required' });
    await expect(set({ reason: 'x'.repeat(501) })).rejects.toMatchObject({ code: 'reason_required' });
    await expect(set({ accountId: randomUUID() })).rejects.toMatchObject({ code: 'unknown_account', status: 404 });
    expect(await count('SELECT count(*)::int AS n FROM account_entitlement_overrides WHERE account_id=$1', [ids.small])).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM audit_logs WHERE account_id=$1 AND action='entitlements.admin_changed'", [ids.small])).toBe(0);
    // Nothing to remove: no row, no audit.
    expect(await set({ features: {}, limits: {} })).toEqual({ changed: false });
  });

  it('unlocks a feature on a small plan and locks one on a big plan, each workspace reading only its own', async () => {
    expect((await ent('small')).features.contact_export).toBe(false);
    await setWorkspaceEntitlements(ops, ids.small, { features: { contact_export: true }, limits: {}, expiresAt: null, reason: 'Pilot for a partner' });
    await setWorkspaceEntitlements(ops, ids.big, { features: { contact_export: false }, limits: {}, expiresAt: day(30).toISOString(), reason: 'Abuse review' });
    expect(await ent('small')).toMatchObject({ planId: small, features: expect.objectContaining({ contact_export: true }),
      overridden: { features: ['contact_export'], limits: [] } });
    expect((await ent('big')).features.contact_export).toBe(false);
    await expect(withTenant({ accountId: ids.big, userId: owners.big, role: 'owner' }, (tx) => requireFeature(tx, ids.big, 'contact_export')))
      .rejects.toBeInstanceOf(PlanLimitError);
    // Another workspace on the same small plan is unaffected.
    expect(await ent('other')).toMatchObject({ features: expect.objectContaining({ contact_export: false }), overridden: { features: [], limits: [] } });

    // The tenant read path returns only the scoped workspace's override, and no reason or admin email.
    for (const client of [app, worker]) {
      const own = await asTenant(client, ids.small, 'SELECT * FROM billing_entitlement_override()');
      expect(own).toEqual([{ features: { contact_export: true }, limits: {}, expires_at: null }]);
      expect(await asTenant(client, ids.other, 'SELECT * FROM billing_entitlement_override()')).toEqual([]);
    }
  });

  it('writes the platform and the workspace audit rows with the reason and the before/after overrides', async () => {
    const platformRows = (await owner.query("SELECT * FROM platform_audit_log WHERE target_account_id=$1 AND action='entitlements.admin_changed'", [ids.small])).rows;
    expect(platformRows).toHaveLength(1);
    expect(platformRows[0]).toMatchObject({ admin_email: ops.email, reason: 'Pilot for a partner',
      detail: { before: null, after: { features: { contact_export: true }, limits: {}, expires_at: null } } });
    const tenantRows = (await owner.query("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='entitlements.admin_changed'", [ids.small])).rows;
    expect(tenantRows).toHaveLength(1);
    expect(tenantRows[0].user_id).toBeNull();
    expect(tenantRows[0].metadata).toMatchObject({ platform_admin_email: ops.email, platform_audit_id: platformRows[0].id,
      before: null, after: { features: { contact_export: true } } });
  });

  it('shows the plan, the override and the effective value per key in the console view', async () => {
    const view = (await getWorkspaceEntitlements(ids.big))!;
    expect(view.plan).toEqual({ id: big, name: 'Big', version: 1 });
    expect(view.features.find((f) => f.key === 'contact_export')).toEqual({ key: 'contact_export', plan: true, override: false, effective: false });
    expect(view.limits.find((l) => l.key === 'segments')).toEqual({ key: 'segments', plan: null, addon: 0, effective: null, used: 3 });
    expect(view.override).toMatchObject({ reason: 'Abuse review', setByEmail: ops.email });
    expect(await getWorkspaceEntitlements(randomUUID())).toBeNull();
  });

  it('stops applying an override once it expires', async () => {
    await owner.query("UPDATE account_entitlement_overrides SET expires_at=now()-interval '1 minute' WHERE account_id=$1", [ids.big]);
    expect(await ent('big')).toMatchObject({ features: expect.objectContaining({ contact_export: true }), overridden: { features: [], limits: [] } });
    expect(await asTenant(app, ids.big, 'SELECT * FROM billing_entitlement_override()')).toEqual([]);
    // The console still shows the stored (expired) value, and the plan's value as effective.
    expect((await getWorkspaceEntitlements(ids.big))!.features.find((f) => f.key === 'contact_export')).toMatchObject({ override: false, effective: true });
  });

  it('archives the excess when a limit is lowered, deleting nothing, and restores it when the override is removed', async () => {
    const lowered = await setWorkspaceEntitlements(ops, ids.big, { features: {}, limits: { segments: 1 }, expiresAt: null, reason: 'Trial of a smaller limit' });
    expect(lowered).toMatchObject({ archived: 2, archiveFailed: false });
    expect(lowered!.limits.find((l) => l.key === 'segments')).toEqual({ key: 'segments', plan: null, addon: 0, override: 1, effective: 1, used: 1 });
    expect(await count('SELECT count(*)::int AS n FROM segments WHERE account_id=$1', [ids.big])).toBe(3);
    expect(await count('SELECT count(*)::int AS n FROM segments WHERE account_id=$1 AND archived_at IS NOT NULL', [ids.big])).toBe(2);
    expect((await ent('big')).limits.segments).toBe(1);

    // Two empty objects remove the override: the limit is unlimited again and the archive restores.
    const removed = await setWorkspaceEntitlements(ops, ids.big, { features: {}, limits: {}, expiresAt: null, reason: 'Trial over' });
    expect(removed).toMatchObject({ archived: 0, archiveFailed: false, override: null });
    expect(await count('SELECT count(*)::int AS n FROM account_entitlement_overrides WHERE account_id=$1', [ids.big])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM segments WHERE account_id=$1 AND archived_at IS NULL', [ids.big])).toBe(3);
    expect(await count("SELECT count(*)::int AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='entitlements.admin_changed'", [ids.big])).toBe(3);
    // A change that leaves every effective limit as it was runs no archive.
    expect(await setWorkspaceEntitlements(ops, ids.big, { features: { contact_export: true }, limits: {}, expiresAt: null, reason: 'Feature only' }))
      .toMatchObject({ archived: null, archiveFailed: false });
  });
});
