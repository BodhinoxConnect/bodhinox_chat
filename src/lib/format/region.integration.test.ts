// v1.1-q on PostgreSQL: the region columns accept a well-formed tag or NULL and nothing else; REGION_FORMAT_ENABLED decides
// whether a stored region is used; and one workspace never reads or changes another's.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getMemberPreferences, saveMemberLocale } from '@/lib/settings/member-preferences';
import { getWorkspaceSettings, parseWorkspaceUpdate, saveWorkspaceSettings, WorkspaceSettingsError } from '@/lib/settings/workspace-settings';
import { effectiveRegion } from './region';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;

const accountA = randomUUID(), accountB = randomUUID();
const userA = randomUUID(), userB = randomUUID(), mateA = randomUUID();
const tenantA = { accountId: accountA, userId: userA, role: 'owner' as const };
const tenantB = { accountId: accountB, userId: userB, role: 'owner' as const };
const tenantMate = { accountId: accountA, userId: mateA, role: 'agent' as const };
let owner: pg.Client;

const stored = async (account: string, user: string) => (await owner.query(
  'SELECT a.region_format AS workspace, mp.region_format AS member FROM accounts a LEFT JOIN member_preferences mp ON mp.account_id=a.id AND mp.user_id=$2 WHERE a.id=$1',
  [account, user])).rows[0];

describe.skipIf(!ownerUrl || !appUrl)('region formats on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Region test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[userA, userB, mateA]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Region A',$2),($3,'Region B',$4)", [accountA, userA, accountB, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner'),($1,$5,'agent')", [accountA, userA, accountB, userB, mateA]);
  });

  beforeEach(async () => {
    vi.stubEnv('REGION_FORMAT_ENABLED', 'true');
    await owner.query("UPDATE accounts SET region_format = CASE WHEN id=$2 THEN 'de-DE' END WHERE id=ANY($1::uuid[])", [[accountA, accountB], accountB]);
    await owner.query('DELETE FROM member_preferences WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
    await owner.query("INSERT INTO member_preferences(account_id,user_id,region_format) VALUES($1,$2,'fr-FR')", [accountB, userB]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM profiles WHERE user_id=ANY($1::uuid[])', [[userA, userB, mateA]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB, mateA]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('accepts a tag or NULL and refuses anything else, with both checks validated', async () => {
    for (const tag of ['en-IN', null]) {
      await owner.query('UPDATE accounts SET region_format=$2 WHERE id=$1', [accountB, tag]);
      await owner.query('UPDATE member_preferences SET region_format=$2 WHERE account_id=$1', [accountB, tag]);
      expect(await stored(accountB, userB)).toEqual({ workspace: tag, member: tag });
    }
    for (const bad of ['xx', 'en_IN', 'EN-IN', 'en-IN; x', '']) {
      await expect(owner.query('UPDATE accounts SET region_format=$2 WHERE id=$1', [accountB, bad]), bad).rejects.toMatchObject({ code: '23514' });
      await expect(owner.query('UPDATE member_preferences SET region_format=$2 WHERE account_id=$1', [accountB, bad]), bad).rejects.toMatchObject({ code: '23514' });
    }
    const checks = await owner.query(
      "SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('accounts_region_format_check','member_preferences_region_format_check') ORDER BY conname");
    expect(checks.rows).toEqual([
      { conname: 'accounts_region_format_check', convalidated: true },
      { conname: 'member_preferences_region_format_check', convalidated: true },
    ]);
  });

  it('stores and reads back both choices without touching the language, the name or other workspaces', async () => {
    await saveMemberLocale(tenantA, { language: 'es' });
    expect((await saveMemberLocale(tenantA, { region_format: 'en-IN' })).region_format).toBe('en-IN');
    expect(await getMemberPreferences(tenantA)).toMatchObject({ language: 'es', region_format: 'en-IN' });
    expect(await saveWorkspaceSettings(tenantA, parseWorkspaceUpdate({ region_format: 'en-GB' }))).toMatchObject({ name: 'Region A', region_format: 'en-GB' });
    // A later save of something else keeps the region.
    expect(await saveWorkspaceSettings(tenantA, parseWorkspaceUpdate({ name: 'Region A' }))).toMatchObject({ region_format: 'en-GB' });
    expect((await saveMemberLocale(tenantA, { region_format: null })).region_format).toBeNull();
    expect((await getMemberPreferences(tenantMate)).region_format).toBeNull();
    expect(await stored(accountB, userB)).toEqual({ workspace: 'de-DE', member: 'fr-FR' });
    const audit = await owner.query("SELECT metadata::text AS text FROM audit_logs WHERE account_id=$1 AND metadata::text LIKE '%region_changed%'", [accountA]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].text).not.toContain('en-GB');
  });

  it('switch off: a stored region stays in the table, reads as no choice and cannot be saved', async () => {
    await saveMemberLocale(tenantA, { region_format: 'en-IN' });
    await saveWorkspaceSettings(tenantA, { region_format: 'en-GB' });
    vi.stubEnv('REGION_FORMAT_ENABLED', '');
    const [member, workspace] = [(await getMemberPreferences(tenantA)).region_format, (await getWorkspaceSettings(tenantA)).region_format];
    expect([member, workspace, effectiveRegion('en-IN', 'en-GB')]).toEqual([null, null, null]);
    expect(() => parseWorkspaceUpdate({ region_format: 'en-IN' })).toThrow(WorkspaceSettingsError);
    expect(await stored(accountA, userA)).toEqual({ workspace: 'en-GB', member: 'en-IN' });
  });

  it('keeps workspaces, teammates and agents apart', async () => {
    await saveMemberLocale(tenantA, { region_format: 'en-IN' });
    await saveWorkspaceSettings(tenantA, { region_format: 'en-GB' });
    const seen = await withTenant(tenantB, async (tx) => ({
      accounts: await tx.$queryRaw<unknown[]>`SELECT region_format FROM accounts WHERE id=${accountA}::uuid`,
      preferences: await tx.$queryRaw<unknown[]>`SELECT region_format FROM member_preferences WHERE account_id=${accountA}::uuid`,
      changed: await tx.$executeRaw`UPDATE accounts SET region_format='ko-KR' WHERE id=${accountA}::uuid`,
      changedMember: await tx.$executeRaw`UPDATE member_preferences SET region_format='ko-KR' WHERE account_id=${accountA}::uuid`,
    }));
    expect(seen).toEqual({ accounts: [], preferences: [], changed: 0, changedMember: 0 });
    // An agent of the same workspace: no workspace change, and not the owner's own preference.
    const mate = await withTenant(tenantMate, async (tx) => [
      await tx.$executeRaw`UPDATE accounts SET region_format='ko-KR' WHERE id=${accountA}::uuid`,
      await tx.$executeRaw`UPDATE member_preferences SET region_format='ko-KR' WHERE account_id=${accountA}::uuid AND user_id=${userA}::uuid`,
    ]);
    expect(mate).toEqual([0, 0]);
    expect(await stored(accountA, userA)).toEqual({ workspace: 'en-GB', member: 'en-IN' });
  });
});
