// A super admin deletes a workspace, on a real PostgreSQL with the constrained roles:
// only the platform role runs crm_platform_delete_workspace and no role reads or writes
// the order table; refusals (unknown, demo, own workspace, live subscription, wrong name,
// short reason, missing or wrong code) change nothing; an order closes the workspace at
// once (also from admin_suspended or the owner's own closing), queues the purge job, audits
// it and is idempotent; the owner cannot cancel it; the purge then deletes that workspace
// and only that one with WORKSPACE_PURGE_ENABLED off, keeping its invoices, the purge
// record, the order and the audit row, while a closing workspace without an order is
// still only a dry run.
// Runs only against an isolated *test* database.
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cancelWorkspaceDeletion, requestWorkspaceDeletion } from '@/lib/account/deletion';
import type { AuthContext } from '@/lib/auth/session';
import { disconnectDatabases, getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { runWorkspacePurge } from '@/lib/privacy/workspace-purge';
import type { PlatformAdmin } from '@/types/platform';
import { platformDeleteWorkspace, platformDeletionPreview } from './db';
import { orderWorkspaceDeletion } from './deletion';
import { platformCan } from './permissions';
import { getTenant, listTenants } from './tenants';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;
if (authUrl) process.env.AUTH_DATABASE_URL = authUrl;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
// D: deleted (starts admin-suspended). K: kept. E: the owner asked to delete it. N: closing past due, no order.
// L: live provider subscription. H: the admin's own current workspace.
// X: deletion-locked.
const ws = { D: randomUUID(), K: randomUUID(), E: randomUUID(), N: randomUUID(), L: randomUUID(), H: randomUUID(), X: randomUUID() };
const owners = Object.fromEntries(Object.keys(ws).map((k) => [k, randomUUID()])) as Record<keyof typeof ws, string>;
/** Member of D and K: keeps K; D's owner has no other workspace. */
const shared = randomUUID();
const adminUser = randomUUID();
const name = (k: keyof typeof ws) => `Delete ${tag} ${k}`;
const admin: PlatformAdmin = { userId: adminUser, sessionId: randomUUID(), email: `ops-${tag}@bodhinox.test`, role: 'super_admin', owner: true, accountId: ws.H };
const REASON = 'Customer asked us to erase everything';
const RECOVERY = ['DELWS-ONE-0001', 'DELWS-TWO-0002'];
const recoveryHash = (code: string) => createHash('sha256').update(code).digest('hex');
const denied = expect.objectContaining({ code: '42501' });
const invoiceNumber = () => `DW/2026-27/${randomInt(100_000_000, 999_999_999)}`;
const invoiceD = invoiceNumber(), invoiceK = invoiceNumber();
let owner: pg.Client, app: pg.Client, worker: pg.Client, auth: pg.Client, platform: pg.Client;

const n = async (sql: string, params: unknown[]) => Number((await owner.query(sql, params)).rows[0].n);
const orders = (account: string) => n('SELECT count(*) AS n FROM platform_workspace_deletions WHERE account_id=$1', [account]);
const lifecycle = async (account: string) => (await owner.query(
  'SELECT status, purge_after, suspend_reason, deletion_requested_at FROM account_lifecycle WHERE account_id=$1', [account])).rows[0];
const order = (account: string, extra: Partial<Parameters<typeof platformDeleteWorkspace>[0]> = {}) => platformDeleteWorkspace({
  accountId: account, adminEmail: admin.email, adminUserId: adminUser, adminAccountId: ws.H, confirmName: name(account === ws.D ? 'D'
    : account === ws.E ? 'E' : account === ws.L ? 'L' : account === ws.H ? 'H' : 'K'), reason: REASON, ...extra });

async function seedContent(account: string, user: string) {
  const contact = (await owner.query("INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,'Del contact',$3) RETURNING id",
    [account, user, `9199${Math.floor(Math.random() * 1e8)}`])).rows[0].id;
  const conversation = (await owner.query('INSERT INTO conversations(account_id,user_id,contact_id) VALUES($1,$2,$3) RETURNING id',
    [account, user, contact])).rows[0].id;
  await owner.query("INSERT INTO messages(account_id,conversation_id,sender_type,content_text) VALUES($1,$2,'customer','hello')", [account, conversation]);
  await owner.query("INSERT INTO whatsapp_config(account_id,user_id,phone_number_id,access_token,status) VALUES($1,$2,$3,'unused','connected')",
    [account, user, `pn${account.slice(0, 8)}${tag}`]);
}

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform workspace deletion on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    auth = new pg.Client({ connectionString: authUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [owner, app, worker, auth, platform]) await c.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');

    for (const id of [...Object.values(owners), shared, adminUser])
      await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) VALUES($1,$2,'Del','test-only-hash')", [id, `${id}@example.invalid`]);
    await owner.query('INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at,recovery_hashes) VALUES($1,$2,now(),$3)',
      [adminUser, 'unused-in-this-test', RECOVERY.map(recoveryHash)]);
    for (const [k, id] of Object.entries(ws) as [keyof typeof ws, string][]) {
      await owner.query('INSERT INTO accounts(id,name,owner_user_id) VALUES($1,$2,$3)', [id, name(k), owners[k]]);
      await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner')", [id, owners[k]]);
    }
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$3,'agent'),($2,$3,'agent')", [ws.D, ws.K, shared]);
    await seedContent(ws.D, owners.D);
    await seedContent(ws.K, owners.K);
    for (const [account, number] of [[ws.D, invoiceD], [ws.K, invoiceK]])
      await withTenant({ accountId: account, role: 'owner' }, (tx) => tx.$executeRaw`INSERT INTO invoices(number,subtotal_minor,total_minor) VALUES(${number},100,100)`, getWorkerPrisma());
    await owner.query("INSERT INTO account_lifecycle(account_id,status,suspended_at,suspend_reason,suspended_by_email) VALUES($1,'admin_suspended',now(),'Abuse report under review',$2)",
      [ws.D, admin.email]);
    await owner.query("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,deletion_requested_by,purge_after) VALUES($1,'closing',now(),$2,now()+interval '30 days')",
      [ws.E, owners.E]);
    await owner.query("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,deletion_requested_by,purge_after) VALUES($1,'closing',now()-interval '31 days',$2,now()-interval '1 day')",
      [ws.N, owners.N]);
    await owner.query(`INSERT INTO account_subscriptions(account_id,plan_id,status,provider,provider_customer_id,provider_subscription_id,"interval",current_period_end)
      VALUES($1,'free','active','razorpay',$2,$3,'month',now()+interval '20 days')`, [ws.L, `cust_${tag}`, `sub_${tag}`]);
  });

  beforeEach(() => {
    // No object storage here: storage clean-up reports "not cleared" instead of calling S3.
    for (const key of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) delete process.env[key];
  });

  afterAll(async () => {
    if (owner) {
      const ids = Object.values(ws);
      await owner.query('UPDATE accounts SET is_demo=false WHERE id = ANY($1::uuid[])', [ids]);
      await owner.query('DELETE FROM jobs WHERE tenant_id = ANY($1::uuid[])', [ids]);
      await owner.query('DELETE FROM accounts WHERE id = ANY($1::uuid[])', [ids]);
      await owner.query('DELETE FROM workspace_purges WHERE account_id = ANY($1::uuid[])', [ids]);
      await owner.query('DELETE FROM purged_invoices WHERE account_id = ANY($1::uuid[])', [ids]);
      await owner.query('DELETE FROM auth_users WHERE id = ANY($1::uuid[])', [[...Object.values(owners), shared, adminUser]]);
      // platform_workspace_deletions and platform_audit_log are append-only by design: their test rows stay.
    }
    for (const c of [owner, app, worker, auth, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('lets only the platform role order a deletion; no role reads or writes the order table', async () => {
    for (const client of [app, worker, auth, platform]) {
      await expect(client.query('SELECT 1 FROM platform_workspace_deletions LIMIT 1')).rejects.toEqual(denied);
      await expect(client.query("INSERT INTO platform_workspace_deletions(account_id,requested_by_user_id,requested_by_email,reason) VALUES($1,$2,'x@y.z','forged order here')",
        [ws.K, owners.K])).rejects.toEqual(denied);
      await expect(client.query("UPDATE platform_workspace_deletions SET reason='edited reason!' WHERE account_id=$1", [ws.K])).rejects.toEqual(denied);
    }
    for (const client of [app, worker, auth]) {
      await expect(client.query("SELECT crm_platform_delete_workspace($1,'x@y.z',$2,NULL,$3,'a long enough reason')", [ws.K, owners.K, name('K')])).rejects.toEqual(denied);
      await expect(client.query('SELECT crm_platform_deletion_preview($1)', [ws.K])).rejects.toEqual(denied);
      await expect(client.query('SELECT * FROM crm_platform_deletion_orders($1::uuid[])', [[ws.K]])).rejects.toEqual(denied);
    }
    // The purge's order check is for the worker only, and only for the workspace in its tenant scope.
    for (const client of [app, auth, platform]) await expect(client.query('SELECT crm_workspace_deletion_ordered($1)', [ws.K])).rejects.toEqual(denied);
    expect((await worker.query('SELECT crm_workspace_deletion_ordered($1) AS ordered', [ws.K])).rows[0].ordered).toBe(false);
    // Only super admins hold the console permission.
    expect([platformCan('super_admin', 'delete_workspace'), platformCan('billing', 'delete_workspace'), platformCan('support', 'delete_workspace')])
      .toEqual([true, false, false]);
    expect(await orders(ws.K)).toBe(0);
  });

  it('refuses unknown, demo, own, live-subscription, wrong-name and short-reason orders without changing anything', async () => {
    const refused = async (promise: Promise<unknown>, code: string) => expect(promise).rejects.toMatchObject({ code });
    await refused(order(randomUUID()), 'unknown_account');
    await owner.query('UPDATE accounts SET is_demo=true WHERE id=$1', [ws.K]);
    await refused(order(ws.K), 'demo_workspace');
    await owner.query('UPDATE accounts SET is_demo=false WHERE id=$1', [ws.K]);
    await refused(order(ws.H), 'own_workspace');
    await refused(order(ws.L), 'live_subscription');
    await refused(order(ws.K, { confirmName: name('K').toLowerCase() }), 'name_mismatch');
    await refused(order(ws.K, { confirmName: `${name('K')} ` }), 'name_mismatch');
    await refused(order(ws.K, { reason: 'too short' }), 'reason_required');
    for (const id of [ws.K, ws.H, ws.L]) {
      expect(await orders(id)).toBe(0);
      expect(await lifecycle(id)).toBeUndefined();
      expect(await n("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='workspace.purge'", [id])).toBe(0);
    }
  });

  it('refuses a missing or wrong authenticator code before anything changes', async () => {
    const input = { confirmName: name('D'), reason: REASON };
    await expect(orderWorkspaceDeletion(admin, ws.D, { ...input, mfaCode: '' })).rejects.toMatchObject({ code: 'mfa_required' });
    await expect(orderWorkspaceDeletion(admin, ws.D, { ...input, mfaCode: 'NOT-A-CODE' })).rejects.toMatchObject({ code: 'mfa_invalid' });
    expect(await orders(ws.D)).toBe(0);
    expect((await lifecycle(ws.D)).status).toBe('admin_suspended');
  });

  it('closes a suspended workspace at once, records the order, audits it and queues the purge; a repeat changes nothing', async () => {
    expect(await orderWorkspaceDeletion(admin, ws.D, { confirmName: name('D'), reason: REASON, mfaCode: RECOVERY[0].toLowerCase() })).toEqual({ created: true });
    const l = await lifecycle(ws.D);
    expect(l.status).toBe('closing');
    expect(new Date(l.purge_after).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    // The admin hold is kept: it still reads as held.
    expect(l.suspend_reason).toBe('Abuse report under review');
    expect((await owner.query('SELECT requested_by_user_id, requested_by_email, reason FROM platform_workspace_deletions WHERE account_id=$1', [ws.D])).rows)
      .toEqual([{ requested_by_user_id: adminUser, requested_by_email: admin.email, reason: REASON }]);
    expect((await owner.query("SELECT dedupe_key, status FROM jobs WHERE tenant_id=$1 AND type='workspace.purge'", [ws.D])).rows)
      .toEqual([{ dedupe_key: `workspace-purge:${ws.D}:ordered`, status: 'pending' }]);
    const audit = (await owner.query("SELECT admin_email, reason, detail FROM platform_audit_log WHERE target_account_id=$1 AND action='workspace.deletion_ordered'", [ws.D])).rows;
    expect(audit).toEqual([{ admin_email: admin.email, reason: REASON,
      detail: { name: name('D'), previous_status: 'admin_suspended', requested_by_user_id: adminUser } }]);
    expect(await n("SELECT count(*) AS n FROM audit_logs WHERE account_id=$1 AND action='workspace.deletion_ordered'", [ws.D])).toBe(1);
    // The recovery code is used up.
    await expect(orderWorkspaceDeletion(admin, ws.D, { confirmName: name('D'), reason: REASON, mfaCode: RECOVERY[0] })).rejects.toMatchObject({ code: 'mfa_invalid' });

    // Repeating the order (database call) changes nothing.
    expect(await order(ws.D)).toEqual({ created: false });
    expect(await orders(ws.D)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='workspace.purge'", [ws.D])).toBe(1);
    expect(await n("SELECT count(*) AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='workspace.deletion_ordered'", [ws.D])).toBe(1);

    // What the console shows: the preview counts, the order on the detail and "Deleting" in the list.
    expect(await platformDeletionPreview(ws.D)).toEqual({ account_id: ws.D, name: name('D'), is_demo: false, deletion_locked: false, live_subscription: false, ordered: true,
      members: 2, sole_members: 1, contacts: 1, conversations: 1, messages: 1, whatsapp_numbers: 1, instagram_accounts: 0 });
    expect((await getTenant(ws.D))?.deletion_order).toMatchObject({ requested_by_email: admin.email });
    expect((await getTenant(ws.K))?.deletion_order).toBeNull();
    const listed = (await listTenants({ search: `Delete ${tag}`, cursor: null, limit: 50 })).tenants;
    expect(Object.fromEntries(listed.map((t) => [t.accountId, t.deletionOrdered]))).toMatchObject({ [ws.D]: true, [ws.K]: false, [ws.N]: false });
  });

  it('keeps an ordered deletion out of the owner\'s reach: cancel is refused and the lifecycle row cannot be moved', async () => {
    expect(await order(ws.E)).toEqual({ created: true });
    const l = await lifecycle(ws.E);
    expect(l.status).toBe('closing');
    expect(new Date(l.purge_after).getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const ownerE = { accountId: ws.E, userId: owners.E, role: 'owner' } as AuthContext;
    await expect(cancelWorkspaceDeletion(ownerE)).rejects.toMatchObject({ code: 'deletion_ordered' });
    await expect(withTenant({ accountId: ws.E, userId: owners.E, role: 'owner' }, (tx) => tx.$executeRaw`
      UPDATE account_lifecycle SET purge_after=now()+interval '30 days' WHERE account_id=${ws.E}::uuid`, getPrisma())).rejects.toThrow(/workspace_deletion_ordered/);
    expect((await lifecycle(ws.E)).status).toBe('closing');
    expect(await orders(ws.E)).toBe(1);
  });

  it('never deletes a locked workspace: no order, no owner request, no purge; no constrained role can change the lock', async () => {
    await owner.query('UPDATE accounts SET deletion_locked=true WHERE id=$1', [ws.X]);
    // The console order is refused before anything changes.
    await expect(order(ws.X, { confirmName: name('X') })).rejects.toMatchObject({ code: 'locked_workspace' });
    expect(await orders(ws.X)).toBe(0);
    expect(await lifecycle(ws.X)).toBeUndefined();
    expect(await n("SELECT count(*) AS n FROM jobs WHERE tenant_id=$1 AND type='workspace.purge'", [ws.X])).toBe(0);
    expect((await platformDeletionPreview(ws.X))?.deletion_locked).toBe(true);
    expect((await platformDeletionPreview(ws.K))?.deletion_locked).toBe(false);
    // The owner's own request is refused up front (it would schedule a purge that never runs).
    const ownerX = { accountId: ws.X, userId: owners.X, role: 'owner' } as AuthContext;
    await expect(requestWorkspaceDeletion(ownerX, { password: 'unused' })).rejects.toMatchObject({ code: 'deletion_locked' });
    expect(await lifecycle(ws.X)).toBeUndefined();

    // Even closing and past its purge date (set directly here), the purge re-check refuses it, flag on or off.
    await owner.query("INSERT INTO account_lifecycle(account_id,status,deletion_requested_at,deletion_requested_by,purge_after) VALUES($1,'closing',now()-interval '31 days',$2,now()-interval '1 day')",
      [ws.X, owners.X]);
    expect(await runWorkspacePurge(ws.X, { WORKSPACE_PURGE_ENABLED: 'true' })).toEqual({ state: 'skipped', reason: 'locked_workspace' });
    expect(await runWorkspacePurge(ws.X, {})).toMatchObject({ state: 'dry_run', reason: 'locked_workspace' });
    const finish = await withTenant({ accountId: ws.X, role: 'owner' }, (tx) => tx.$queryRaw<{ reason: string }[]>`
      SELECT crm_workspace_purge_finish(${ws.X}::uuid, '{}'::jsonb, 0) AS reason`, getWorkerPrisma());
    expect(finish[0].reason).toBe('locked_workspace');
    expect(await n('SELECT count(*) AS n FROM accounts WHERE id=$1', [ws.X])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM workspace_purges WHERE account_id=$1', [ws.X])).toBe(0);

    // An owner (app role, admin-level write) cannot lift the lock or flip is_demo; nor can the worker,
    // identity or platform roles, which hold table-level UPDATE or the identity policy on accounts.
    for (const [flag, value] of [['deletion_locked', false], ['is_demo', true]] as const) {
      await expect(withTenant({ accountId: ws.X, userId: owners.X, role: 'owner' }, (tx) =>
        tx.$executeRawUnsafe(`UPDATE accounts SET ${flag}=${value} WHERE id='${ws.X}'`), getPrisma())).rejects.toThrow(/accounts_protected_flag/);
      await expect(withTenant({ accountId: ws.X, role: 'owner' }, (tx) =>
        tx.$executeRawUnsafe(`UPDATE accounts SET ${flag}=${value} WHERE id='${ws.X}'`), getWorkerPrisma())).rejects.toThrow(/accounts_protected_flag/);
      await expect(auth.query(`UPDATE accounts SET ${flag}=${value} WHERE id=$1`, [ws.X])).rejects.toThrow(/accounts_protected_flag|permission denied/);
    }
    await expect(auth.query("INSERT INTO accounts(id,name,owner_user_id,deletion_locked) VALUES($1,'Forged lock',$2,true)", [randomUUID(), owners.X]))
      .rejects.toThrow(/accounts_protected_flag|permission denied/);
    // Other columns stay writable for the owner, and the lock is still on.
    await withTenant({ accountId: ws.X, userId: owners.X, role: 'owner' }, (tx) =>
      tx.$executeRaw`UPDATE accounts SET name=${`${name('X')} renamed`} WHERE id=${ws.X}::uuid`, getPrisma());
    expect((await owner.query('SELECT deletion_locked, is_demo FROM accounts WHERE id=$1', [ws.X])).rows[0]).toEqual({ deletion_locked: true, is_demo: false });
  });

  it('purges the ordered workspace with WORKSPACE_PURGE_ENABLED off and only that one; without an order it stays a dry run', async () => {
    expect(await runWorkspacePurge(ws.N, {})).toMatchObject({ state: 'dry_run', reason: null });
    expect(await n('SELECT count(*) AS n FROM accounts WHERE id=$1', [ws.N])).toBe(1);

    expect(await runWorkspacePurge(ws.D, {})).toMatchObject({ state: 'purged', invoicesRetained: 1, storageCleared: false,
      counts: expect.objectContaining({ contacts: 1, conversations: 1, messages: 1, invoices: 1 }) });
    for (const table of ['accounts', 'account_memberships', 'contacts', 'messages', 'whatsapp_config', 'account_lifecycle']) {
      const column = table === 'accounts' ? 'id' : 'account_id';
      expect(await n(`SELECT count(*) AS n FROM ${table} WHERE ${column}=$1`, [ws.D]), table).toBe(0);
    }
    // Kept: the tax invoice, the purge record, the order and the platform audit row; every member's sign-in.
    expect((await owner.query('SELECT number FROM purged_invoices WHERE account_id=$1', [ws.D])).rows).toEqual([{ number: invoiceD }]);
    expect(await n('SELECT count(*) AS n FROM workspace_purges WHERE account_id=$1', [ws.D])).toBe(1);
    expect(await orders(ws.D)).toBe(1);
    expect(await n("SELECT count(*) AS n FROM platform_audit_log WHERE target_account_id=$1 AND action='workspace.deletion_ordered'", [ws.D])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM auth_users WHERE id = ANY($1::uuid[])', [[owners.D, shared]])).toBe(2);

    // Workspace K (sharing a member with D) is untouched.
    expect(await n('SELECT count(*) AS n FROM accounts WHERE id=$1', [ws.K])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM account_memberships WHERE account_id=$1', [ws.K])).toBe(2);
    expect(await n('SELECT count(*) AS n FROM account_memberships WHERE account_id=$1 AND user_id=$2', [ws.K, shared])).toBe(1);
    for (const table of ['contacts', 'conversations', 'messages', 'whatsapp_config'])
      expect(await n(`SELECT count(*) AS n FROM ${table} WHERE account_id=$1`, [ws.K]), table).toBe(1);
    expect(await n('SELECT count(*) AS n FROM invoices WHERE account_id=$1 AND number=$2', [ws.K, invoiceK])).toBe(1);
    expect(await n('SELECT count(*) AS n FROM purged_invoices WHERE account_id=$1', [ws.K])).toBe(0);
    // N (closing, due, no order) is still there after D's purge.
    expect(await n('SELECT count(*) AS n FROM accounts WHERE id=$1', [ws.N])).toBe(1);
  });
});
