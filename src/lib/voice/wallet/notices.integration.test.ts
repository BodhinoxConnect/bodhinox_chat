// ca3-a: the notices about the calling balance on PostgreSQL, through settleWallet and the real worker role: when each one comes, that it comes
// once, that another workspace gets none, and that a fault in them never undoes or stops the settling. The price of 600 paise is invented.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { istDay } from '@/lib/billing/reconciliation';
import { disconnectDatabases } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, type TenantFixture } from '@/test/tenancy/fixtures';
import { q } from '@/test/tenancy/voice';
import { notifyWallet } from './notices';
import { settleWallet } from './settle';
import { saveWalletCaps } from './view';

const PRICE = 600, MINUTE = PRICE, STAFF = `notices-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const dropPrices = () => q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
const staff = (t: TenantFixture, kind: string, paise: number) =>
  q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6)', [t.accountId, kind, paise, randomUUID(), STAFF, REASON]);
const caps = (t: TenantFixture, day: number | null, month: number | null) =>
  q('UPDATE voice_wallets SET daily_cap_paise = $2, monthly_cap_paise = $3 WHERE account_id = $1', [t.accountId, day, month]);
/** A call that was refused for money, as inbound.ts leaves it. */
const refuse = (t: TenantFixture, reason: 'no_balance' | 'spend_cap', ago = '0 seconds') => q(`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id,
  max_call_seconds, started_at, ended_at, end_reason, created_at) VALUES($1, 'pstn', 'inbound', 'missed', $2, 300, now() - $4::interval, now() - $4::interval, $3, now() - $4::interval)`,
[t.accountId, `app_${randomUUID()}`, reason, ago]);
/** Money used in the past or the future, and a call refused there. Far ahead, so that no notice of today counts as the answer to it. */
const used = (t: TenantFixture, at: string, minutes: number) => q(`INSERT INTO voice_wallet_holds(account_id, call_id, state, amount_paise, charged_paise, paise_per_minute,
  max_seconds, created_at, settled_at) VALUES($1, $2, 'charged', $3, $3, 600, 900, $4, $4)`, [t.accountId, randomUUID(), minutes * MINUTE, at]);
const refuseAt = (t: TenantFixture, at: string) => q(`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id,
  max_call_seconds, started_at, ended_at, end_reason, created_at) VALUES($1, 'pstn', 'inbound', 'missed', $2, 300, $3, $3, 'spend_cap', $3)`, [t.accountId, `app_${randomUUID()}`, at]);
/** The kinds and keys of the notices of a workspace: each once per owner and admin in the app, and one email job. */
async function told(t: TenantFixture): Promise<string[]> {
  const bell = await q<{ key: string; members: string[] }>(`SELECT dedupe_key AS key, array_agg(user_id::text ORDER BY user_id) AS members
    FROM notifications WHERE account_id = $1 AND type = 'billing' GROUP BY dedupe_key ORDER BY dedupe_key`, [t.accountId]);
  for (const row of bell) expect(row.members).toEqual([t.users.owner.userId, t.users.admin.userId].sort());
  const mails = await q<{ key: string }>("SELECT payload->>'dedupeKey' AS key FROM jobs WHERE type = 'billing.email' AND tenant_id = $1 ORDER BY 1", [t.accountId]);
  expect(mails.map((row) => `billing:${row.key}`)).toEqual(bell.map((row) => row.key));
  return bell.map((row) => row.key.replace(/^billing:voice-/, '').replace(/^(balance-\w+):\d+$/, '$1'));
}

describe.skipIf(!fixtureDatabaseUrls())('notices about the calling balance on PostgreSQL (ca3-a)', { timeout: 60_000 }, () => {
  let a: TenantFixture, b: TenantFixture;
  beforeAll(() => { vi.stubEnv('VOICE_AGENT_ENABLED', 'true'); });
  // New workspaces each time: a ledger cannot be emptied.
  beforeEach(async () => {
    ({ a, b } = await createTenantPair({ label: 'walletnotice' }));
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    await dropPrices();
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [PRICE, STAFF, REASON]);
  }, 60_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await cleanupTenants([a.accountId, b.accountId]);
  });
  afterAll(async () => {
    await dropPrices();
    await closeFixture();
    await disconnectDatabases();
  });

  it('low: under 30 free minutes, once until money comes in, also after the job and its email are long gone', async () => {
    await staff(a, 'credit', 30 * MINUTE);
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual([]);
    await staff(a, 'correction', 1);
    await Promise.all([settleWallet(a.accountId), settleWallet(a.accountId)]);
    expect(await told(a)).toEqual(['balance-low']);
    await q("DELETE FROM jobs WHERE tenant_id = $1 AND type = 'billing.email'", [a.accountId]);
    await staff(a, 'correction', MINUTE);
    await settleWallet(a.accountId);
    expect(await q("SELECT 1 FROM jobs WHERE tenant_id = $1 AND type = 'billing.email'", [a.accountId])).toEqual([]);

    await staff(a, 'credit', 1);
    await settleWallet(a.accountId);
    expect(await q("SELECT 1 FROM notifications WHERE account_id = $1 AND dedupe_key LIKE 'billing:voice-balance-low:%'", [a.accountId])).toHaveLength(4);
    expect(await told(b)).toEqual([]);
  });

  it('used up: under 2 minutes left, and then not low as well; money that a call holds is not used up', async () => {
    await staff(a, 'credit', 2 * MINUTE);
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, $3, 600, 120)', [b.accountId, randomUUID(), 2 * MINUTE]);
    await staff(b, 'credit', 2 * MINUTE);
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual(['balance-low']);
    await staff(a, 'correction', 1);
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual(['balance-empty', 'balance-low']);

    await staff(b, 'credit', 1);
    await staff(b, 'correction', 1);
    await settleWallet(b.accountId);
    expect(await told(b)).toEqual(['balance-low']);
  });

  it('used up: once until money comes in, also for a workspace that never had any', async () => {
    await refuse(b, 'no_balance');
    await settleWallet(b.accountId);
    await settleWallet(b.accountId);
    expect(await told(b)).toEqual(['balance-empty']);
    await staff(b, 'credit', 60 * MINUTE);
    await settleWallet(b.accountId);
    expect(await told(b)).toEqual(['balance-empty']);
  });

  it('a call refused while running calls hold all the money raises nothing, and the real used up still comes', async () => {
    await staff(a, 'credit', 40 * MINUTE);
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, $3, 600, 2400)', [a.accountId, randomUUID(), 40 * MINUTE]);
    await refuse(a, 'no_balance');
    await notifyWallet(a.accountId);
    expect(await told(a)).toEqual([]);
    await q('DELETE FROM voice_wallet_holds WHERE account_id = $1', [a.accountId]);
    await staff(a, 'correction', 39 * MINUTE);
    await notifyWallet(a.accountId);
    expect(await told(a)).toEqual(['balance-empty']);
  });

  it('a limit: once per day, or per month when the month\'s limit is the one reached, by the India day of the refused call', async () => {
    await staff(a, 'credit', 100 * MINUTE);
    await staff(b, 'credit', 100 * MINUTE);
    await caps(a, MINUTE, 90 * MINUTE);
    await refuse(a, 'spend_cap');
    await settleWallet(a.accountId);
    await refuse(a, 'spend_cap');
    await settleWallet(a.accountId);
    const today = istDay(new Date());
    expect(await told(a)).toEqual([`cap:${today}:600`]);

    await caps(b, null, MINUTE);
    await refuse(b, 'spend_cap', '2 days');
    await settleWallet(b.accountId);
    expect(await told(b)).toEqual([]);
    await refuse(b, 'spend_cap');
    await settleWallet(b.accountId);
    await settleWallet(b.accountId);
    expect(await told(b)).toEqual([`cap:${today.slice(0, 7)}:600`]);
  });

  it('a refusal by the day\'s limit is told for its own day only, and the month\'s limit still gets its notice the next day', async () => {
    await staff(a, 'credit', 1_000 * MINUTE);
    await caps(a, 10 * MINUTE, 100 * MINUTE);
    await used(a, '2099-05-10T06:00:00Z', 87);
    await used(a, '2099-05-20T06:00:00Z', 10);
    // 23:59 in India on the 20th. The first run is after midnight: 3 minutes of the month are left then, and 10 of the day.
    await refuseAt(a, '2099-05-20T18:29:00Z');
    for (const now of ['2099-05-20T18:31:00Z', '2099-05-21T06:00:00Z']) {
      await notifyWallet(a.accountId, new Date(now));
      expect(await told(a), now).toEqual(['cap:2099-05-20:6000']);
    }
    await used(a, '2099-05-21T07:00:00Z', 3);
    await notifyWallet(a.accountId, new Date('2099-05-21T08:00:00Z'));
    expect(await told(a)).toEqual(['cap:2099-05-20:6000']);
    await refuseAt(a, '2099-05-21T09:00:00Z');
    await notifyWallet(a.accountId, new Date('2099-05-21T09:01:00Z'));
    expect((await told(a)).sort()).toEqual(['cap:2099-05-20:6000', 'cap:2099-05:60000']);
  });

  it('a refusal by the month\'s limit on the last day is not told again on the 1st; when both limits are reached it is the month', async () => {
    await staff(a, 'credit', 1_000 * MINUTE);
    await caps(a, 10 * MINUTE, 100 * MINUTE);
    await used(a, '2099-05-10T06:00:00Z', 90);
    await used(a, '2099-05-31T06:00:00Z', 10);
    await refuseAt(a, '2099-05-31T18:00:00Z');
    for (const now of ['2099-05-31T18:01:00Z', '2099-05-31T18:31:00Z', '2099-06-01T06:00:00Z']) {
      await notifyWallet(a.accountId, new Date(now));
      expect(await told(a), now).toEqual(['cap:2099-05:60000']);
    }
    await used(a, '2099-06-01T07:00:00Z', 10);
    await refuseAt(a, '2099-06-01T08:00:00Z');
    await notifyWallet(a.accountId, new Date('2099-06-01T08:01:00Z'));
    expect((await told(a)).sort()).toEqual(['cap:2099-05:60000', 'cap:2099-06-01:6000']);
  });

  it('one refusal gives one notice, also when the limits are changed after it', async () => {
    await staff(a, 'credit', 100 * MINUTE);
    await caps(a, MINUTE, null);
    await refuse(a, 'spend_cap');
    await settleWallet(a.accountId);
    const day = `cap:${istDay(new Date())}:600`;
    expect(await told(a)).toEqual([day]);
    await caps(a, null, MINUTE);
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual([day]);
    await refuse(a, 'spend_cap');
    await settleWallet(a.accountId);
    expect((await told(a)).sort()).toEqual([day, `${day.slice(0, 11)}:600`].sort());
  });

  it('a limit that was raised and is reached again gives a new notice, but a refusal from before the change gives none', async () => {
    const save = (daily_cap_rupees: number) => saveWalletCaps({ accountId: a.accountId, userId: a.users.owner.userId, role: 'owner' }, { daily_cap_rupees });
    const run = async () => { await settleWallet(a.accountId); return (await told(a)).sort(); };
    const key = (paise: number) => `cap:${istDay(new Date())}:${paise}`;
    await staff(a, 'credit', 100 * MINUTE);
    await save(6);
    // The second refusal is newer than the notice, and stays without one of its own.
    for (let i = 0; i < 2; i++) {
      await refuse(a, 'spend_cap');
      expect(await run()).toEqual([key(600)]);
    }
    await save(7);
    expect(await run()).toEqual([key(600)]);
    await refuse(a, 'spend_cap');
    expect(await run()).toEqual([key(600), key(700)]);
    // Back to an amount already told today: quiet.
    await save(6);
    await refuse(a, 'spend_cap');
    expect(await run()).toEqual([key(600), key(700)]);
  });

  it('says nothing while calls are not charged, or for a workspace that is gone', async () => {
    await refuse(a, 'no_balance');
    vi.stubEnv('VOICE_WALLET_ENABLED', '');
    await settleWallet(a.accountId);
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    await dropPrices();
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual([]);
    await q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [PRICE, STAFF, REASON]);
    const gone = randomUUID();
    await settleWallet(gone);
    expect(await q('SELECT 1 FROM jobs WHERE tenant_id = $1', [gone])).toEqual([]);
  });

  it('a fault in a notice leaves the settling as it is and throws nothing; the next run tells it', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await staff(a, 'credit', 5 * MINUTE);
    const call = randomUUID();
    // Its call is gone, its length was read before: it is charged.
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds, seconds) VALUES($1, $2, 3000, 600, 300, 60)', [a.accountId, call]);
    const notify = await import('@/lib/billing/billing-notify');
    const broken = vi.spyOn(notify, 'recordBillingNotice').mockImplementation(async (tx) => { await tx.$executeRaw`SELECT 1 / 0`; });
    await settleWallet(a.accountId);
    expect(broken).toHaveBeenCalledTimes(1);
    expect(await q('SELECT state, charged_paise::int AS charged FROM voice_wallet_holds WHERE call_id = $1', [call])).toEqual([{ state: 'charged', charged: PRICE }]);
    expect(await q('SELECT balance_paise::int AS n FROM voice_wallets WHERE account_id = $1', [a.accountId])).toEqual([{ n: 4 * MINUTE }]);
    expect(await told(a)).toEqual([]);
    expect(logged).toHaveBeenCalledWith('[voice] balance notice failed', { error: expect.any(String) });
    broken.mockRestore();
    await settleWallet(a.accountId);
    expect(await told(a)).toEqual(['balance-low']);
  });
});
