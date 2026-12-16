// The demo workspace on a real PostgreSQL: only the platform role runs the demo
// definers; create makes exactly one (owned by the admin's verified user, on the
// highest plan, seed job queued in the same call) and the overview does not
// count it; the seed is idempotent; a reset restores the sample rows, leaves
// another workspace untouched and does nothing once is_demo is off; every send
// gate refuses the demo workspace and nothing changes for a normal one.
// Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { requireSendingAllowed, suspensionReason } from '@/lib/billing/suspension';
import { manualRepliesBlockedIn, manualReplyBlockIn } from './lifecycle';
import { platformDemo, platformDemoCreate, platformDemoReset, platformOverview } from './db';
import { demoId } from './demo-data';
import { isDemoWorkspace, runDemoSeed } from './demo';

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
const ops = `ops-${tag}@bodhinox.test`;
const WHY = 'Prepare a sales demonstration';
const admin = randomUUID(), unverified = randomUUID(), otherOwner = randomUUID(), other = randomUUID();
const denied = expect.objectContaining({ code: '42501' });
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { platformCode?: string; code?: string; message?: string }) => e.platformCode ?? e.code ?? e.message);
const SAMPLE = { contacts: 12, conversations: 6, messages: 15, campaigns: 1, deals: 5, products: 4, orders: 3 };
let db: pg.Client, app: pg.Client, worker: pg.Client, auth: pg.Client, platform: pg.Client;
let demo: string;

const count = async (table: string, account: string) => Number((await db.query(`SELECT count(*) FROM ${table} WHERE account_id=$1`, [account])).rows[0].count);
const sampleCounts = async (account: string) => Object.fromEntries(await Promise.all(Object.entries({
  contacts: 'contacts', conversations: 'conversations', messages: 'messages', campaigns: 'broadcasts', deals: 'deals',
  products: 'shop_products', orders: 'orders',
}).map(async ([key, table]) => [key, await count(table, account)])));
const asWorker = <T>(account: string, run: Parameters<typeof withTenant<T>>[1]) => withTenant({ accountId: account, role: 'owner' }, run, getWorkerPrisma());

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Demo workspace on PostgreSQL', { timeout: 180_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    auth = new pg.Client({ connectionString: authUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [db, app, worker, auth, platform]) await c.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    // A disposable test database holds at most this test's demo workspace.
    await db.query('DELETE FROM jobs WHERE tenant_id IN (SELECT id FROM accounts WHERE is_demo)');
    await db.query('DELETE FROM accounts WHERE is_demo');
    await db.query(`INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES
      ($1,$2,'Ops Admin','test-only-hash',now()),($3,$4,'Unverified','test-only-hash',NULL),($5,$6,'Other owner','test-only-hash',now())`,
    [admin, `admin-${tag}@example.invalid`, unverified, `unverified-${tag}@example.invalid`, otherOwner, `other-${tag}@example.invalid`]);
    // A normal workspace with a contact and a conversation of its own.
    await db.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Normal shop',$2)", [other, otherOwner]);
    await db.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [other, otherOwner]);
    const contact = (await db.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Real customer','+12025550199') RETURNING id",
      [other, otherOwner])).rows[0].id;
    await db.query('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3)', [other, otherOwner, contact]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[]) OR tenant_id IN (SELECT id FROM accounts WHERE is_demo)', [[other]]);
      await db.query('DELETE FROM accounts WHERE is_demo OR id = $1', [other]);
      await db.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[admin, unverified, otherOwner]]);
    }
    for (const c of [db, app, worker, auth, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('runs the demo definers for the platform role only', async () => {
    for (const client of [app, worker, auth]) {
      await expect(client.query('SELECT crm_platform_demo()')).rejects.toEqual(denied);
      await expect(client.query('SELECT crm_platform_demo_create($1,$2)', [ops, admin])).rejects.toEqual(denied);
      await expect(client.query('SELECT crm_platform_demo_reset($1)', [ops])).rejects.toEqual(denied);
      await expect(client.query('SELECT crm_platform_demo_create($1,$2,$3)', [ops, admin, WHY])).rejects.toEqual(denied);
      await expect(client.query('SELECT crm_platform_demo_reset($1,$2)', [ops, WHY])).rejects.toEqual(denied);
    }
    expect((await platform.query('SELECT crm_platform_demo() AS d')).rows[0].d).toBeNull();
    expect(await code(platformDemoReset(ops, WHY))).toBe('no_demo');
    // A reason is required (the previous release's calls carry none and are refused).
    expect(await code(platformDemoReset(ops, 'too short'))).toBe('reason_required');
    await expect(platform.query('SELECT crm_platform_demo_reset($1)', [ops])).rejects.toThrow(/reason_required/);
  });

  it('creates one demo workspace, owned by the admin, seed queued in the same call, not counted in the overview', async () => {
    const before = await platformOverview();
    expect(await code(platformDemoCreate(ops, admin, ' short '))).toBe('reason_required');
    await expect(platform.query('SELECT crm_platform_demo_create($1,$2)', [ops, admin])).rejects.toThrow(/reason_required/);
    expect(await code(platformDemoCreate(ops, unverified, WHY))).toBe('demo_owner_invalid');
    demo = await platformDemoCreate(ops, admin, WHY);
    expect(await code(platformDemoCreate(ops, admin, WHY))).toBe('demo_exists');
    const account = (await db.query('SELECT name, slug, owner_user_id, is_demo FROM accounts WHERE id=$1', [demo])).rows[0];
    expect(account).toMatchObject({ name: 'Bodhinox Connect Demo', owner_user_id: admin, is_demo: true });
    expect(account.slug).toMatch(/^demo(-\d+)?$/);
    expect((await db.query('SELECT role FROM account_memberships WHERE account_id=$1 AND user_id=$2', [demo, admin])).rows).toEqual([{ role: 'owner' }]);
    const plan = (await db.query("SELECT id FROM plans WHERE id <> 'enterprise' ORDER BY sort DESC, id LIMIT 1")).rows[0].id;
    expect((await db.query('SELECT plan_id, status, plan_version_id IS NOT NULL AS pinned FROM account_subscriptions WHERE account_id=$1', [demo])).rows[0])
      .toEqual({ plan_id: plan, status: 'active', pinned: true });
    expect((await db.query("SELECT type, status, payload FROM jobs WHERE tenant_id=$1", [demo])).rows)
      .toEqual([{ type: 'platform.demo_seed', status: 'pending', payload: { mode: 'seed', by: ops } }]);
    expect((await db.query("SELECT admin_email, reason FROM platform_audit_log WHERE target_account_id=$1 AND action='demo.created'", [demo])).rows)
      .toEqual([{ admin_email: ops, reason: WHY }]);
    const after = await platformOverview();
    expect(after.total).toBe(before.total);
    expect(after.by_plan).toEqual(before.by_plan);
    expect(after.signups_7d).toBe(before.signups_7d);
  });

  it('seeds the sample data once: a second run adds nothing', async () => {
    expect(await runDemoSeed(demo, { mode: 'seed', by: ops })).toBe('seeded');
    expect(await sampleCounts(demo)).toEqual(SAMPLE);
    const ids = (await db.query('SELECT id FROM contacts WHERE account_id=$1 ORDER BY id', [demo])).rows;
    expect(await runDemoSeed(demo, { mode: 'seed', by: ops })).toBe('seeded');
    expect(await sampleCounts(demo)).toEqual(SAMPLE);
    expect((await db.query('SELECT id FROM contacts WHERE account_id=$1 ORDER BY id', [demo])).rows).toEqual(ids);
    // Fictional numbers only (+1 202 555 01xx), and no channel to send through.
    expect((await db.query("SELECT count(*)::int AS n FROM contacts WHERE account_id=$1 AND phone !~ '^\\+120255501[0-9]{2}$'", [demo])).rows[0].n).toBe(0);
    expect(await count('whatsapp_config', demo)).toBe(0);
    const shown = await platformDemo();
    expect(shown).toMatchObject({ account_id: demo, owner_email: `admin-${tag}@example.invalid`, counts: SAMPLE });
    expect(shown?.seeded_at).not.toBeNull();
    await expect(runDemoSeed(demo, { mode: 'wipe' })).rejects.toThrow('Invalid demo seed mode');
  });

  it('reset restores the sample rows and never touches another workspace', async () => {
    const first = demoId(demo, 'contact:0');
    await db.query("UPDATE contacts SET name='Edited during a demo' WHERE id=$1", [first]);
    await db.query('DELETE FROM deals WHERE id=$1', [demoId(demo, 'deal:0')]);
    const otherBefore = { contacts: await count('contacts', other), conversations: await count('conversations', other) };
    await platformDemoReset(ops, 'Sales demo tomorrow morning');
    expect((await db.query("SELECT reason FROM platform_audit_log WHERE target_account_id=$1 AND action='demo.reset'", [demo])).rows)
      .toEqual([{ reason: 'Sales demo tomorrow morning' }]);
    expect((await db.query("SELECT payload FROM jobs WHERE tenant_id=$1 AND payload->>'mode'='reset'", [demo])).rows).toEqual([{ payload: { mode: 'reset', by: ops } }]);
    expect(await runDemoSeed(demo, { mode: 'reset', by: ops })).toBe('reset');
    expect(await sampleCounts(demo)).toEqual(SAMPLE);
    expect((await db.query('SELECT name FROM contacts WHERE id=$1', [first])).rows[0].name).toBe('Aarav Mehta');
    // A job for a normal workspace (or one that is no longer the demo) changes nothing.
    expect(await runDemoSeed(other, { mode: 'reset', by: ops })).toBe('not_demo');
    expect({ contacts: await count('contacts', other), conversations: await count('conversations', other) }).toEqual(otherBefore);
    await db.query('UPDATE accounts SET is_demo=false WHERE id=$1', [demo]);
    try {
      expect(await runDemoSeed(demo, { mode: 'reset', by: ops })).toBe('not_demo');
    } finally {
      await db.query('UPDATE accounts SET is_demo=true WHERE id=$1', [demo]);
    }
  });

  it('refuses every send and channel connection for the demo workspace only', async () => {
    const demoTenant = { accountId: demo, userId: admin, role: 'owner' as const };
    const otherTenant = { accountId: other, userId: otherOwner, role: 'owner' as const };
    expect(await asWorker(demo, (tx) => suspensionReason(tx, demo))).toBe('demo');
    expect(await code(asWorker(demo, (tx) => requireSendingAllowed(tx, demo)))).toBe('demo_workspace');
    expect(await withTenant(demoTenant, (tx) => manualRepliesBlockedIn(tx, demo))).toBe(true);
    expect(await withTenant(demoTenant, (tx) => manualReplyBlockIn(tx, demo))).toBe('demo');
    expect(await withTenant(otherTenant, (tx) => manualReplyBlockIn(tx, other))).toBeNull();
    expect(await isDemoWorkspace(demoTenant)).toBe(true);
    expect(await asWorker(other, (tx) => suspensionReason(tx, other))).toBeNull();
    expect(await withTenant(otherTenant, (tx) => manualRepliesBlockedIn(tx, other))).toBe(false);
    expect(await isDemoWorkspace(otherTenant)).toBe(false);
  });
});
