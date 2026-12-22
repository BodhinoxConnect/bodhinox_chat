// v1.1-m on PostgreSQL: the language columns accept the seventeen codes and nothing else; APP_EXTRA_LOCALES decides whether a
// stored Hindi choice is used; and one workspace never reads or changes another's language.
import { randomUUID } from 'node:crypto';
import { config } from 'dotenv';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { disconnectDatabases, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant } from '@/lib/db/tenant';
import { getMemberPreferences, saveMemberLocale } from '@/lib/settings/member-preferences';
import { getWorkspaceSettings, parseWorkspaceUpdate, saveWorkspaceSettings, WorkspaceSettingsError } from '@/lib/settings/workspace-settings';
import { memberEmailLocales, workspaceEmailLocale } from './email-locale';
import { ALL_LOCALES } from './locales';

const configured = config({ path: '.env.test', quiet: true }).parsed;
const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL || configured?.DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL || configured?.WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const accountA = randomUUID(), accountB = randomUUID();
const userA = randomUUID(), userB = randomUUID();
const tenantA = { accountId: accountA, userId: userA, role: 'owner' as const };
const tenantB = { accountId: accountB, userId: userB, role: 'owner' as const };
let owner: pg.Client;

const rowB = async () => (await owner.query(
  'SELECT a.default_language, mp.language FROM accounts a JOIN member_preferences mp ON mp.account_id=a.id WHERE a.id=$1', [accountB])).rows[0];

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('interface languages on PostgreSQL', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    if (!/test/i.test((await owner.query('SELECT current_database() AS name')).rows[0].name)) throw new Error('Requires an isolated test database');
    await owner.query("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Language test', 'test-only-hash' FROM unnest($1::uuid[]) x",
      [[userA, userB]]);
    await owner.query("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Language A',$2),($3,'Language B',$4)", [accountA, userA, accountB, userB]);
    await owner.query("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'owner'),($3,$4,'owner')", [accountA, userA, accountB, userB]);
  });

  beforeEach(async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_LOCALE', '');
    vi.stubEnv('APP_EXTRA_LOCALES', 'hi');
    await owner.query("UPDATE accounts SET default_language = CASE WHEN id=$2 THEN 'ko' END WHERE id=ANY($1::uuid[])", [[accountA, accountB], accountB]);
    await owner.query('DELETE FROM member_preferences WHERE account_id=ANY($1::uuid[])', [[accountA, accountB]]);
    await owner.query("INSERT INTO member_preferences(account_id,user_id,language) VALUES($1,$2,'es')", [accountB, userB]);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (owner) {
      await owner.query('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[accountA, accountB]]);
      await owner.query('DELETE FROM profiles WHERE user_id=ANY($1::uuid[])', [[userA, userB]]);
      await owner.query('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[userA, userB]]);
      await owner.end();
    }
    await disconnectDatabases();
  });

  it('accepts the seventeen codes and NULL, refuses anything else, with both checks validated', async () => {
    for (const code of [...ALL_LOCALES, null]) {
      await owner.query('UPDATE accounts SET default_language=$2 WHERE id=$1', [accountB, code]);
      await owner.query('UPDATE member_preferences SET language=$2 WHERE account_id=$1', [accountB, code]);
      expect(await rowB()).toEqual({ default_language: code, language: code });
    }
    await expect(owner.query("UPDATE accounts SET default_language='xx' WHERE id=$1", [accountB])).rejects.toMatchObject({ code: '23514' });
    await expect(owner.query("UPDATE member_preferences SET language='xx' WHERE account_id=$1", [accountB])).rejects.toMatchObject({ code: '23514' });
    const checks = await owner.query(
      "SELECT conname, convalidated FROM pg_constraint WHERE conname IN ('accounts_default_language_check','member_preferences_language_check') ORDER BY conname");
    expect(checks.rows).toEqual([
      { conname: 'accounts_default_language_check', convalidated: true },
      { conname: 'member_preferences_language_check', convalidated: true },
    ]);
  });

  it('switch on: Hindi is stored, read back and used for emails, and only in this workspace', async () => {
    expect((await saveMemberLocale(tenantA, { language: 'hi' })).language).toBe('hi');
    expect((await saveWorkspaceSettings(tenantA, parseWorkspaceUpdate({ default_language: 'hi' }))).default_language).toBe('hi');
    expect((await getMemberPreferences(tenantA)).language).toBe('hi');
    expect((await getWorkspaceSettings(tenantA)).default_language).toBe('hi');
    const locales = await withTenant({ accountId: accountA }, (tx) => memberEmailLocales(tx, accountA, [userA]), getWorkerPrisma());
    expect(locales.get(userA)).toBe('hi');
    expect(await rowB()).toEqual({ default_language: 'ko', language: 'es' });
  });

  it('switch off: a stored Hindi reads as no choice and cannot be saved', async () => {
    await saveMemberLocale(tenantA, { language: 'hi' });
    await saveWorkspaceSettings(tenantA, { default_language: 'hi' });
    vi.stubEnv('APP_EXTRA_LOCALES', '');
    expect((await getMemberPreferences(tenantA)).language).toBeNull();
    expect((await getWorkspaceSettings(tenantA)).default_language).toBeNull();
    const [member, workspace] = await withTenant({ accountId: accountA }, async (tx) =>
      [(await memberEmailLocales(tx, accountA, [userA])).get(userA), await workspaceEmailLocale(tx, accountA)], getWorkerPrisma());
    expect([member, workspace]).toEqual(['en', 'en']);
    expect(() => parseWorkspaceUpdate({ default_language: 'hi' })).toThrow(WorkspaceSettingsError);
  });

  it('Arabic follows the same switch: stored and used only where it is listed, and only in this workspace', async () => {
    vi.stubEnv('APP_EXTRA_LOCALES', 'ar');
    expect((await saveMemberLocale(tenantA, { language: 'ar' })).language).toBe('ar');
    expect((await saveWorkspaceSettings(tenantA, parseWorkspaceUpdate({ default_language: 'ar' }))).default_language).toBe('ar');
    expect((await getMemberPreferences(tenantA)).language).toBe('ar');
    const emailLocale = () => withTenant({ accountId: accountA }, (tx) => memberEmailLocales(tx, accountA, [userA]), getWorkerPrisma());
    expect((await emailLocale()).get(userA)).toBe('ar');
    expect(await rowB()).toEqual({ default_language: 'ko', language: 'es' });

    vi.stubEnv('APP_EXTRA_LOCALES', '');
    expect((await getMemberPreferences(tenantA)).language).toBeNull();
    expect((await emailLocale()).get(userA)).toBe('en');
    expect(() => parseWorkspaceUpdate({ default_language: 'ar' })).toThrow(WorkspaceSettingsError);
  });

  it('another workspace cannot read or change this one’s language', async () => {
    await saveMemberLocale(tenantA, { language: 'hi' });
    const seen = await withTenant(tenantB, async (tx) => ({
      rows: await tx.$queryRaw<unknown[]>`SELECT language FROM member_preferences WHERE account_id=${accountA}::uuid`,
      changed: await tx.$executeRaw`UPDATE member_preferences SET language='ko' WHERE account_id=${accountA}::uuid`,
    }));
    expect(seen).toEqual({ rows: [], changed: 0 });
    expect((await getMemberPreferences(tenantA)).language).toBe('hi');
  });
});
