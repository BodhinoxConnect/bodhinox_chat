// Platform staff on a real PostgreSQL: only the platform role runs the staff
// definers and it still cannot read platform_staff; add refuses an active
// duplicate (any case) and your own email; role change and removal refuse your
// own row and unknown or removed rows; each change writes one platform audit
// row; a removed member has no role; the list shows env owners read-only with
// account and two-step state. A role change or removal re-checks, under the staff
// lock, that a non-owner actor is still an active super_admin, and never demotes or
// removes the last super_admin while no env owner exists.
// Runs only against an isolated *test* database.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { platformStaffAdd, platformStaffList, platformStaffRemove, platformStaffRole, platformStaffSetRole } from './db';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
const authUrl = process.env.TEST_AUTH_DATABASE_URL || configured?.AUTH_DATABASE_URL;
const platformUrl = process.env.TEST_PLATFORM_DATABASE_URL || configured?.PLATFORM_DATABASE_URL;
if (platformUrl) process.env.PLATFORM_DATABASE_URL = platformUrl;

const tag = randomUUID().slice(0, 8);
const boss = `boss-${tag}@bodhinox.test`, owner = `owner-${tag}@bodhinox.test`;
const member = `member-${tag}@bodhinox.test`, later = `later-${tag}@bodhinox.test`;
const memberUser = randomUUID();
const denied = expect.objectContaining({ code: '42501' });
// boss is an env owner (PLATFORM_ADMIN_EMAILS), as the server computes it.
const asOwner = { actorIsOwner: true, envOwner: true };
const asStaff = { actorIsOwner: false, envOwner: true };
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { platformCode?: string; message?: string }) => e.platformCode ?? e.message);
let db: pg.Client, app: pg.Client, worker: pg.Client, auth: pg.Client, platform: pg.Client;

const audit = async (ref: string) => (await db.query(
  'SELECT admin_email, action, reason, detail FROM platform_audit_log WHERE target_ref = $1 ORDER BY created_at', [ref])).rows;

describe.skipIf(!ownerUrl || !appUrl || !workerUrl || !authUrl || !platformUrl)('Platform staff on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    app = new pg.Client({ connectionString: appUrl });
    worker = new pg.Client({ connectionString: workerUrl });
    auth = new pg.Client({ connectionString: authUrl });
    platform = new pg.Client({ connectionString: platformUrl });
    for (const c of [db, app, worker, auth, platform]) await c.connect();
    if (!/test/i.test((await db.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    // The member already has a verified account with a verified two-step factor.
    await db.query("INSERT INTO auth_users(id,email,full_name,password_hash,email_verified_at) VALUES($1,$2,'Member','test-only-hash',now())", [memberUser, member]);
    await db.query("INSERT INTO auth_mfa_factors(user_id,secret_encrypted,verified_at) VALUES($1,'enc:test-only',now())", [memberUser]);
  });

  afterAll(async () => {
    if (db) {
      await db.query('DELETE FROM platform_staff WHERE email LIKE $1', [`%-${tag}@bodhinox.test`]);
      await db.query('DELETE FROM auth_users WHERE id = $1', [memberUser]);
      // platform_audit_log is append-only by design: its test rows stay.
    }
    for (const c of [db, app, worker, auth, platform]) await c?.end().catch(() => {});
    await disconnectDatabases();
  });

  it('runs the staff definers for the platform role only, which cannot read the table', async () => {
    for (const client of [app, worker, auth]) {
      await expect(client.query('SELECT crm_platform_staff_role($1)', [member])).rejects.toEqual(denied);
      await expect(client.query('SELECT * FROM crm_platform_staff_list($1::text[])', [[owner]])).rejects.toEqual(denied);
      await expect(client.query("SELECT crm_platform_staff_add($1,$2,'support','reason')", [boss, later])).rejects.toEqual(denied);
      await expect(client.query("SELECT crm_platform_staff_set_role($1,$2,'support','reason')", [boss, randomUUID()])).rejects.toEqual(denied);
      await expect(client.query("SELECT crm_platform_staff_remove($1,$2,'reason')", [boss, randomUUID()])).rejects.toEqual(denied);
      await expect(client.query('SELECT 1 FROM platform_staff LIMIT 1')).rejects.toEqual(denied);
    }
    await expect(platform.query('SELECT 1 FROM platform_staff LIMIT 1')).rejects.toEqual(denied);
    await expect(platform.query("INSERT INTO platform_staff(email,role,added_by_email) VALUES($1,'super_admin',$1)", [later])).rejects.toEqual(denied);
    expect((await platform.query('SELECT crm_platform_staff_role($1) AS role', [member])).rows[0].role).toBeNull();
    const rls = (await db.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'platform_staff'")).rows[0];
    expect(rls).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  it('adds staff once (case-insensitive), never yourself, with a reason, and audits it', async () => {
    expect(await code(platformStaffAdd({ adminEmail: boss, email: member, role: 'support', reason: 'x' }))).toBe('reason_required');
    expect(await code(platformStaffAdd({ adminEmail: boss, email: 'not-an-email', role: 'support', reason: 'Joins support' }))).toBe('invalid_staff_email');
    expect(await code(platformStaffAdd({ adminEmail: boss, email: member, role: 'owner' as 'support', reason: 'Joins support' }))).toBe('invalid_staff_role');
    expect(await code(platformStaffAdd({ adminEmail: boss, email: boss.toUpperCase(), role: 'support', reason: 'Myself' }))).toBe('staff_self');
    const id = await platformStaffAdd({ adminEmail: boss, email: member, role: 'support', reason: 'Joins support' });
    expect(await code(platformStaffAdd({ adminEmail: boss, email: member.toUpperCase(), role: 'billing', reason: 'Again' }))).toBe('staff_exists');
    expect(await platformStaffRole(member.toUpperCase())).toBe('support');
    expect(await audit(id)).toEqual([{ admin_email: boss, action: 'staff.added', reason: 'Joins support', detail: { email: member, role: 'support' } }]);
    // Nobody signed up with this one yet: allowed, shown without an account.
    await platformStaffAdd({ adminEmail: boss, email: later, role: 'billing', reason: 'Starts next week' });
  });

  it('lists env owners read-only first, then staff, with account and two-step state', async () => {
    const rows = (await platformStaffList([owner.toUpperCase(), ' '])).filter((r) => r.email.endsWith(`-${tag}@bodhinox.test`));
    expect(rows.map((r) => [r.email, r.role, r.owner, r.id === null, r.hasAccount, r.hasMfa])).toEqual([
      [owner, 'super_admin', true, true, false, false],
      [member, 'support', false, false, true, true],
      [later, 'billing', false, false, false, false],
    ]);
    expect(rows[1].addedByEmail).toBe(boss);
    // A staff email that is also an env owner is listed once, as the owner.
    const both = (await platformStaffList([member])).filter((r) => r.email === member);
    expect(both).toEqual([expect.objectContaining({ owner: true, id: null })]);
  });

  it('changes a role (not your own), audits it, and is a no-op for the same role', async () => {
    const id = (await platformStaffList([])).find((r) => r.email === member)!.id!;
    // A support member is no super_admin: refused before anything else; as a (hypothetical) owner, still not their own row.
    expect(await code(platformStaffSetRole({ ...asStaff, adminEmail: member, id, role: 'super_admin', reason: 'Promote myself' }))).toBe('platform_forbidden');
    expect(await code(platformStaffSetRole({ ...asOwner, adminEmail: member, id, role: 'super_admin', reason: 'Promote myself' }))).toBe('staff_self');
    expect(await code(platformStaffSetRole({ ...asOwner, adminEmail: boss, id: randomUUID(), role: 'billing', reason: 'Nobody' }))).toBe('unknown_staff');
    expect(await code(platformStaffSetRole({ ...asOwner, adminEmail: boss, id, role: 'billing', reason: '' }))).toBe('reason_required');
    expect(await platformStaffSetRole({ ...asOwner, adminEmail: boss, id, role: 'billing', reason: 'Moves to billing' })).toBe(true);
    expect(await platformStaffSetRole({ ...asOwner, adminEmail: boss, id, role: 'billing', reason: 'Moves to billing' })).toBe(false);
    expect(await platformStaffRole(member)).toBe('billing');
    expect((await audit(id)).map((r) => [r.action, r.detail])).toEqual([
      ['staff.added', { email: member, role: 'support' }],
      ['staff.role_changed', { email: member, before: 'support', after: 'billing' }],
    ]);
  });

  it('removes (not yourself), after which the role is gone and the email can be added again', async () => {
    const id = (await platformStaffList([])).find((r) => r.email === member)!.id!;
    expect(await code(platformStaffRemove({ ...asOwner, adminEmail: member.toUpperCase(), id, reason: 'Leaving' }))).toBe('staff_self');
    await platformStaffRemove({ ...asOwner, adminEmail: boss, id, reason: 'Left the company' });
    expect(await platformStaffRole(member)).toBeNull();
    expect(await code(platformStaffRemove({ ...asOwner, adminEmail: boss, id, reason: 'Again' }))).toBe('unknown_staff');
    expect(await code(platformStaffSetRole({ ...asOwner, adminEmail: boss, id, role: 'support', reason: 'Back?' }))).toBe('unknown_staff');
    expect((await audit(id)).at(-1)).toMatchObject({ action: 'staff.removed', reason: 'Left the company', detail: { email: member, role: 'billing' } });
    expect((await db.query('SELECT removed_at FROM platform_staff WHERE id=$1', [id])).rows[0].removed_at).toBeInstanceOf(Date);
    const again = await platformStaffAdd({ adminEmail: boss, email: member, role: 'support', reason: 'Rejoined' });
    expect(again).not.toBe(id);
    expect(await platformStaffRole(member)).toBe('support');
  });

  it('re-checks a staff actor under the lock: a demoted super_admin is refused, a current one may act', async () => {
    const chief = `chief-${tag}@bodhinox.test`, deputy = `deputy-${tag}@bodhinox.test`;
    const chiefId = await platformStaffAdd({ adminEmail: boss, email: chief, role: 'super_admin', reason: 'Runs the console' });
    const deputyId = await platformStaffAdd({ adminEmail: boss, email: deputy, role: 'support', reason: 'Helps support' });
    expect(await platformStaffSetRole({ ...asStaff, adminEmail: chief, id: deputyId, role: 'billing', reason: 'Moves to billing' })).toBe(true);
    // The chief is demoted (their request was already let in): the next change is refused and writes nothing.
    await platformStaffSetRole({ ...asOwner, adminEmail: boss, id: chiefId, role: 'support', reason: 'No longer runs it' });
    expect(await code(platformStaffSetRole({ ...asStaff, adminEmail: chief, id: deputyId, role: 'support', reason: 'Back to support' })))
      .toBe('platform_forbidden');
    expect(await code(platformStaffRemove({ ...asStaff, adminEmail: chief, id: deputyId, reason: 'Removing deputy' }))).toBe('platform_forbidden');
    expect(await platformStaffRole(deputy)).toBe('billing');
    // A removed email is refused too; the flag only ever comes from the server's owner list.
    await platformStaffRemove({ ...asOwner, adminEmail: boss, id: chiefId, reason: 'Left the company' });
    expect(await code(platformStaffRemove({ ...asStaff, adminEmail: chief, id: deputyId, reason: 'Removing deputy' }))).toBe('platform_forbidden');
  });

  it('never demotes or removes the last super_admin while no env owner exists', async () => {
    const solo = `solo-${tag}@bodhinox.test`;
    const soloId = await platformStaffAdd({ adminEmail: boss, email: solo, role: 'super_admin', reason: 'Only super admin' });
    const noOwner = { actorIsOwner: true, envOwner: false };
    // Isolated from other active super_admins in this database: every other one is hidden in a rolled-back transaction.
    await db.query('BEGIN');
    try {
      await db.query("UPDATE platform_staff SET removed_at=now() WHERE removed_at IS NULL AND role='super_admin' AND id<>$1", [soloId]);
      for (const sql of ["SELECT crm_platform_staff_set_role($1,$2,'support','Step down now',$3,$4)",
        "SELECT crm_platform_staff_remove($1,$2,'Remove the last one',$3,$4)"]) {
        await db.query('SAVEPOINT s');
        await expect(db.query(sql, [boss, soloId, noOwner.actorIsOwner, noOwner.envOwner]))
          .rejects.toThrow(/staff_last_super_admin/);
        await db.query('ROLLBACK TO SAVEPOINT s');
      }
      // With an env owner configured, the owner may.
      await db.query("SELECT crm_platform_staff_set_role($1,$2,'support','Step down now',true,true)", [boss, soloId]);
      expect((await db.query('SELECT role FROM platform_staff WHERE id=$1', [soloId])).rows[0].role).toBe('support');
    } finally {
      await db.query('ROLLBACK');
    }
    expect(await platformStaffRole(solo)).toBe('super_admin');
  });
});
