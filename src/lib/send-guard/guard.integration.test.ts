// ie-a on PostgreSQL: the weekly limit is taken atomically per contact, an unclear send stays counted, a refused one is
// given back, workspaces stay apart, and only admins write the settings and only the worker the ledger.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { disconnectDatabases } from '@/lib/db/prisma';
import { withTenant, type TenantContext } from '@/lib/db/tenant';
import { UncertainDispatchError } from '@/lib/jobs/dispatch';
import { MetaApiError } from '@/lib/whatsapp/meta-api';
import { checkSendGuard, loadActiveSendGuard, releaseSendGuard, releaseUnsent } from './guard';
import { loadSendGuardSettings, saveSendGuardSettings, SEND_GUARD_DEFAULTS } from './settings';

const ownerUrl = process.env.TEST_DATABASE_URL;
const appUrl = process.env.TEST_APP_DATABASE_URL;
const workerUrl = process.env.TEST_WORKER_DATABASE_URL;
if (appUrl) process.env.DATABASE_URL = appUrl;
if (workerUrl) process.env.WORKER_DATABASE_URL = workerUrl;

const A = randomUUID(), B = randomUUID();
const adminA = randomUUID(), agentA = randomUUID(), ownerB = randomUUID();
const asAdmin: TenantContext = { accountId: A, userId: adminA, role: 'admin' };
const asAgent: TenantContext = { accountId: A, userId: agentA, role: 'agent' };
const asB: TenantContext = { accountId: B, userId: ownerB, role: 'owner' };
const seed = String(Date.now()).slice(-7);
let db: pg.Client;
let phones = 0;
const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows;
const contact = async (account = A) => (await q('INSERT INTO contacts(account_id,user_id,name,phone) VALUES($1,$2,$3,$4) RETURNING id',
  [account, account === A ? adminA : ownerB, 'Guard', `9198${seed}${phones++}`]))[0].id as string;
const ledger = async (contactId: string) => (await q('SELECT guard_key, source FROM send_guard_ledger WHERE contact_id=$1 ORDER BY created_at, guard_key', [contactId]));
const check = (contactId: string, key: string, accountId = A) =>
  checkSendGuard({ accountId, contactId, category: 'MARKETING', key: `${contactId}:${key}`, source: 'flow' });
const limit = (weeklyMarketingLimit: number | null) =>
  saveSendGuardSettings(asAdmin, { ...SEND_GUARD_DEFAULTS, quietHoursEnabled: false, weeklyMarketingLimit });
const ALLOWED = expect.objectContaining({ kind: 'allow', reserved: true }), SKIPPED = { kind: 'skip', reason: 'marketing_limit' };

describe.skipIf(!ownerUrl || !appUrl || !workerUrl)('send guard on PostgreSQL (ie-a)', { timeout: 120_000 }, () => {
  beforeAll(async () => {
    db = new pg.Client({ connectionString: ownerUrl });
    await db.connect();
    if (!/test/i.test((await q('SELECT current_database() AS name'))[0].name)) throw new Error('Requires an isolated test database');
    await q("INSERT INTO auth_users(id,email,full_name,password_hash) SELECT x, x::text || '@example.invalid', 'Send guard', 'test-only-hash' FROM unnest($1::uuid[]) x", [[adminA, agentA, ownerB]]);
    await q("INSERT INTO accounts(id,name,owner_user_id) VALUES($1,'Guard A',$2),($3,'Guard B',$4)", [A, adminA, B, ownerB]);
    await q("INSERT INTO account_memberships(account_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'agent'),($4,$5,'owner')", [A, adminA, agentA, B, ownerB]);
  });
  beforeEach(() => { vi.stubEnv('SEND_GUARD_ENABLED', 'true'); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    if (db) {
      await q('DELETE FROM accounts WHERE id=ANY($1::uuid[])', [[A, B]]);
      await q('DELETE FROM auth_users WHERE id=ANY($1::uuid[])', [[adminA, agentA, ownerB]]);
      await db.end();
    }
    await disconnectDatabases();
  });

  it('uses the defaults until something is saved', async () => {
    expect(await loadSendGuardSettings(asAgent)).toEqual({ settings: SEND_GUARD_DEFAULTS, workspaceZone: 'Asia/Kolkata' });
    expect((await loadActiveSendGuard(A))?.settings).toEqual(SEND_GUARD_DEFAULTS);
    const c = await contact();
    // 16:30 UTC is 22:00 in India: held, and nothing is counted. By day there is no limit to count for.
    expect(await checkSendGuard({ accountId: A, contactId: c, category: 'MARKETING', key: 'night', source: 'flow', now: new Date('2027-03-13T16:30:00Z') }))
      .toEqual({ kind: 'hold', until: new Date('2027-03-14T03:30:00Z') });
    expect(await checkSendGuard({ accountId: A, contactId: c, category: 'MARKETING', key: 'day', source: 'flow', now: new Date('2027-03-13T06:30:00Z') }))
      .toEqual({ kind: 'allow', reserved: false });
    expect(await ledger(c)).toEqual([]);
  });

  it('skips past the limit and never counts the same send twice', async () => {
    await limit(2);
    const c = await contact();
    expect(await check(c, 'one')).toEqual(ALLOWED);
    expect(await check(c, 'one')).toEqual(ALLOWED);
    expect(await ledger(c)).toHaveLength(1);
    expect(await check(c, 'two')).toEqual(ALLOWED);
    expect(await check(c, 'three')).toEqual(SKIPPED);
    // A replay of an earlier send still passes; another person has their own count.
    expect(await check(c, 'one')).toEqual(ALLOWED);
    expect(await check(await contact(), 'three')).toEqual(ALLOWED);
    expect(await ledger(c)).toHaveLength(2);
  });

  it('gives the last slot to one of several workers', async () => {
    await limit(1);
    for (let round = 0; round < 5; round++) {
      const c = await contact();
      const verdicts = await Promise.all(['a', 'b', 'c'].map((key) => check(c, key)));
      expect(verdicts.map((v) => v.kind).sort()).toEqual(['allow', 'skip', 'skip']);
      expect(await ledger(c)).toHaveLength(1);
    }
  });

  it('keeps an unclear send counted and frees a refused one', async () => {
    await limit(1);
    const c = await contact();
    expect(await check(c, 'unclear')).toEqual(ALLOWED);
    await releaseUnsent(A, `${c}:unclear`, new UncertainDispatchError());
    expect(await check(c, 'next')).toEqual(SKIPPED);
    const d = await contact();
    expect(await check(d, 'refused')).toEqual(ALLOWED);
    await releaseUnsent(A, `${d}:refused`, new MetaApiError('Refused', { httpStatus: 400, code: 131026 }));
    expect(await check(d, 'next')).toEqual(ALLOWED);
  });

  it('counts seven days back', async () => {
    await limit(1);
    const c = await contact();
    const old = (days: string) => q("INSERT INTO send_guard_ledger(account_id,contact_id,guard_key,source,created_at) VALUES($1,$2,$3,'campaign',now() - $4::interval)", [A, c, randomUUID(), days]);
    await old('7 days 1 minute');
    expect(await check(c, 'one')).toEqual(ALLOWED);
    await q('DELETE FROM send_guard_ledger WHERE contact_id=$1', [c]);
    await old('6 days 23 hours');
    expect(await check(c, 'two')).toEqual(SKIPPED);
  });

  it('keeps workspaces apart', async () => {
    await limit(1);
    const a = await contact(), b = await contact(B);
    await saveSendGuardSettings(asB, { ...SEND_GUARD_DEFAULTS, quietHoursEnabled: false, weeklyMarketingLimit: 3 });
    const shared = 'shared-key';
    const both = (accountId: string, contactId: string) => checkSendGuard({ accountId, contactId, category: 'MARKETING', key: shared, source: 'flow' });
    expect(await both(B, b)).toEqual(ALLOWED);
    expect(await both(A, a)).toEqual(ALLOWED);
    // Releasing one workspace's key leaves the other's.
    await releaseSendGuard(A, shared);
    expect(await ledger(a)).toEqual([]);
    expect(await ledger(b)).toEqual([{ guard_key: shared, source: 'flow' }]);
    // A foreign contact cannot be counted at all.
    await expect(check(b, 'foreign')).rejects.toThrow();
    const seen = await withTenant(asB, (tx) => tx.$queryRaw<{ settings: number; ledger: number }[]>`SELECT
      (SELECT count(*)::int FROM send_guard_settings WHERE account_id=${A}::uuid) AS settings,
      (SELECT count(*)::int FROM send_guard_ledger WHERE account_id<>${B}::uuid) AS ledger`);
    expect(seen).toEqual([{ settings: 0, ledger: 0 }]);
  });

  it('keeps the stored times when quiet hours are switched off without usable ones', async () => {
    const off = { quietHoursEnabled: false, quietStart: null, quietEnd: null, weeklyMarketingLimit: 5 };
    await saveSendGuardSettings(asAdmin, { quietHoursEnabled: true, quietStart: 1200, quietEnd: 480, weeklyMarketingLimit: null });
    expect((await saveSendGuardSettings(asAdmin, off)).settings).toEqual({ quietHoursEnabled: false, quietStart: 1200, quietEnd: 480, weeklyMarketingLimit: 5 });
    const [audit] = await q("SELECT metadata FROM audit_logs WHERE account_id=$1 AND action='send_guard.settings_updated' ORDER BY created_at DESC LIMIT 1", [A]);
    expect(audit.metadata).toMatchObject({ quiet_start: '20:00', quiet_end: '08:00' });
    // Never saved before: the defaults.
    await q('DELETE FROM send_guard_settings WHERE account_id=$1', [A]);
    expect((await saveSendGuardSettings(asAdmin, off)).settings).toEqual({ ...SEND_GUARD_DEFAULTS, quietHoursEnabled: false, weeklyMarketingLimit: 5 });
    await saveSendGuardSettings(asAdmin, SEND_GUARD_DEFAULTS);
  });

  it('lets admins write the settings, members read them, and only the worker write the ledger', async () => {
    await limit(4);
    expect((await loadSendGuardSettings(asAgent)).settings.weeklyMarketingLimit).toBe(4);
    await expect(saveSendGuardSettings(asAgent, SEND_GUARD_DEFAULTS)).rejects.toThrow();
    const c = await contact();
    await expect(withTenant(asAdmin, (tx) => tx.$executeRaw`INSERT INTO send_guard_ledger(contact_id,guard_key,source) VALUES(${c}::uuid,'x','flow')`)).rejects.toThrow();
    const [audit] = await q("SELECT user_id, metadata FROM audit_logs WHERE account_id=$1 AND action='send_guard.settings_updated' ORDER BY created_at DESC LIMIT 1", [A]);
    expect(audit).toEqual({ user_id: adminA, metadata: { quiet_hours_enabled: false, quiet_start: '21:00', quiet_end: '09:00', weekly_marketing_limit: 4 } });
  });
});
