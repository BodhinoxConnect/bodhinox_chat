// ca3-a: the calling balance as members see it, through the real routes, sessions and roles on PostgreSQL: who may see it, only their own
// workspace's money, the history page by page, the two limits, and what stays while calls are not charged. The price of 600 paise is invented.
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { standingRole, type CustomRole } from '@/lib/auth/custom-roles';
import { setRouteHeader } from '@/lib/auth/route-header';
import { clearSessionCacheForTests } from '@/lib/auth/session-cache';
import { disconnectDatabases, getAuthPrisma } from '@/lib/db/prisma';
import { cleanupTenants, closeFixture, createTenantPair, fixtureDatabaseUrls, signedRequest, type FixtureUser, type TenantFixture } from '@/test/tenancy/fixtures';
import { callRoute } from '@/test/tenancy/request-scope';
import { q } from '@/test/tenancy/voice';
import type { WalletEntriesPage, WalletView } from './view';

vi.mock('next/headers', async () => (await import('@/test/tenancy/request-scope')).nextHeadersMock);
vi.mock('@/lib/rate-limit', async (original) => ({
  ...(await original<typeof import('@/lib/rate-limit')>()),
  checkRateLimit: async () => ({ success: true, remaining: 1, reset: Date.now() + 1000, limit: 30 }),
}));

const PRICE = 600, STAFF = `view-${randomUUID().slice(0, 8)}@example.invalid`, REASON = 'Written by a database test';
const setPrice = () => q('SELECT crm_platform_voice_price_set($1, NULL, $2, $3)', [PRICE, STAFF, REASON]);
const dropPrices = () => q('DELETE FROM voice_rate_cards WHERE created_by_email = $1', [STAFF]);
const staff = (t: TenantFixture, kind: string, paise: number) =>
  q('SELECT crm_platform_voice_wallet_entry($1, $2, $3, NULL, $4, $5, $6)', [t.accountId, kind, paise, randomUUID(), STAFF, REASON]);

describe.skipIf(!fixtureDatabaseUrls())('the calling balance on the screens, on PostgreSQL (ca3-a)', { timeout: 120_000 }, () => {
  let a: TenantFixture, b: TenantFixture;

  async function ask(user: FixtureUser, path = '', method = 'GET', body?: unknown) {
    const request = await signedRequest(user, method, `/api/voice/wallet${path}`, body);
    setRouteHeader(request.headers, new URL(request.url).pathname);
    const file = path.startsWith('/entries') ? await import('@/app/api/voice/wallet/entries/route') : await import('@/app/api/voice/wallet/route');
    const response = await callRoute((file as unknown as Record<string, Parameters<typeof callRoute>[0]>)[method], request);
    return { status: response.status, text: await response.text() };
  }
  const wallet = async (user: FixtureUser) => JSON.parse((await ask(user)).text) as WalletView;
  const page = async (user: FixtureUser, before?: string | null) => JSON.parse((await ask(user, `/entries${before ? `?before=${before}` : ''}`)).text) as WalletEntriesPage;

  beforeAll(async () => {
    ({ a, b } = await createTenantPair({ label: 'walletview' }));
    await staff(a, 'credit', 100_000);
  }, 120_000);
  beforeEach(async () => {
    vi.stubEnv('VOICE_AGENT_ENABLED', 'true');
    vi.stubEnv('VOICE_WALLET_ENABLED', 'true');
    await dropPrices();
    await setPrice();
    await q('DELETE FROM role_permission_restrictions WHERE account_id = $1', [a.accountId]);
  });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await dropPrices();
    if (a) await cleanupTenants([a.accountId, b.accountId]);
    await closeFixture();
    await disconnectDatabases();
  });

  it('shows free and held money, the minutes, the price and the level, and never an id of an order or a payment', async () => {
    const call = randomUUID(), top = randomUUID();
    await q("INSERT INTO voice_topups(id, account_id, credit_paise, charge_paise, status, provider_order_id, provider_payment_id, paid_at) VALUES($1, $2, 10000, 11800, 'paid', $3, $4, now())",
      [top, a.accountId, `order_${top.replaceAll('-', '').slice(0, 20)}`, `pay_${top.replaceAll('-', '').slice(0, 20)}`]);
    const [{ seq }] = await q<{ seq: string }>("INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, topup_id) VALUES($1, 'topup', 10000, 'topup:' || $2::text, $2::uuid) RETURNING seq::text", [a.accountId, top]);
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, 3000, 600, 300)', [a.accountId, call]);
    const seen = await ask(a.users.admin);
    expect(JSON.parse(seen.text)).toEqual({
      on: true, balance_paise: 110_000, held_paise: 3_000, free_paise: 107_000, paise_per_minute: PRICE, minutes: 178, level: 'ok', limit: null,
      daily_cap_rupees: null, monthly_cap_rupees: null, number_rent: false, last_topup: seq, topup: null,
    });
    const history = await ask(a.users.admin, '/entries');
    for (const secret of ['order_', 'pay_', top, STAFF]) expect(seen.text + history.text).not.toContain(secret);
    await q('DELETE FROM voice_wallet_holds WHERE account_id = $1', [a.accountId]);

    // Money can be added once payments are set up.
    for (const [name, value] of Object.entries({ BILLING_RAZORPAY_KEY_ID: 'rzp_test_view', BILLING_RAZORPAY_KEY_SECRET: 'x'.repeat(24), BILLING_RAZORPAY_WEBHOOK_SECRET: 'y'.repeat(32), BILLING_SELLER_STATE_CODE: '36' }))
      vi.stubEnv(name, value);
    expect((await wallet(a.users.owner)).topup).toEqual({ min_rupees: 100, max_rupees: 100_000, gst_bps: 1_800 });
  });

  it('is for owners, admins and roles with billing: nobody else reads or changes anything', async () => {
    const caps = { daily_cap_rupees: 900, monthly_cap_rupees: null };
    const all = async (user: FixtureUser) => [(await ask(user)).status, (await ask(user, '/entries')).status, (await ask(user, '', 'PUT', caps)).status];
    for (const role of ['agent', 'viewer'] as const) expect(await all(a.users[role]), role).toEqual([403, 403, 403]);
    // An admin from whom the owner took billing.
    await q("INSERT INTO role_permission_restrictions(account_id, role, permission, created_by) VALUES($1, 'admin', 'settings.billing', $2)", [a.accountId, a.users.owner.userId]);
    expect(await all(a.users.admin)).toEqual([403, 403, 403]);
    await q('DELETE FROM role_permission_restrictions WHERE account_id = $1', [a.accountId]);

    // A custom role that manages billing, first with the permission taken away.
    const give = async (access: CustomRole['access'], restricted: string[]) => {
      const [role] = await getAuthPrisma().$queryRaw<{ id: string }[]>`INSERT INTO account_roles(account_id, name, base_role, access, restricted_permissions)
        VALUES(${a.accountId}::uuid, ${`Role ${randomUUID().slice(0, 8)}`}, 'admin', ${JSON.stringify(access)}::jsonb, ${restricted}) RETURNING id::text AS id`;
      await getAuthPrisma().$executeRaw`UPDATE account_memberships SET role = ${standingRole({ baseRole: 'admin', access })}, custom_role_id = ${role.id}::uuid
        WHERE account_id = ${a.accountId}::uuid AND user_id = ${a.users.viewer.userId}::uuid`;
      clearSessionCacheForTests();
    };
    await give({ billing: 'admin' }, ['settings.billing']);
    expect(await all(a.users.viewer)).toEqual([403, 403, 403]);
    expect((await wallet(a.users.admin)).daily_cap_rupees).toBeNull();
    // Managing calls and settings is not managing money.
    await give({ calls: 'admin', settings: 'admin' }, []);
    expect(await all(a.users.viewer)).toEqual([403, 403, 403]);
    await give({ billing: 'admin' }, []);
    expect(await all(a.users.viewer)).toEqual([200, 200, 200]);
  });

  it('saves whole-rupee limits with an audit row, takes them away again, and touches no money', async () => {
    const before = await wallet(a.users.admin);
    const saved = JSON.parse((await ask(a.users.admin, '', 'PUT', { daily_cap_rupees: 500, monthly_cap_rupees: 9_000 })).text) as WalletView;
    expect(saved).toEqual({ ...before, daily_cap_rupees: 500, monthly_cap_rupees: 9_000 });
    expect(await q('SELECT daily_cap_paise::int AS day, monthly_cap_paise::int AS month, updated_by::text AS by FROM voice_wallets WHERE account_id = $1', [a.accountId]))
      .toEqual([{ day: 50_000, month: 900_000, by: a.users.admin.userId }]);
    await ask(a.users.admin, '', 'PUT', { daily_cap_rupees: null, monthly_cap_rupees: null });
    expect(await wallet(a.users.admin)).toEqual({ ...before, daily_cap_rupees: null, monthly_cap_rupees: null });
    // One limit alone leaves the other as somebody else may have set it.
    await ask(a.users.owner, '', 'PUT', { monthly_cap_rupees: 80 });
    await ask(a.users.owner, '', 'PUT', { daily_cap_rupees: 40 });
    expect(await wallet(a.users.owner)).toMatchObject({ daily_cap_rupees: 40, monthly_cap_rupees: 80 });
    await ask(a.users.owner, '', 'PUT', { daily_cap_rupees: null });
    expect(await wallet(a.users.owner)).toMatchObject({ daily_cap_rupees: null, monthly_cap_rupees: 80 });
    await ask(a.users.owner, '', 'PUT', { monthly_cap_rupees: null });
    const audits = await q<{ metadata: unknown }>("SELECT metadata FROM audit_logs WHERE account_id = $1 AND user_id = $2 AND action = 'voice.wallet.limits_updated' ORDER BY created_at DESC LIMIT 2",
      [a.accountId, a.users.admin.userId]);
    expect(audits.map((row) => row.metadata)).toEqual([{ daily_cap_rupees: null, monthly_cap_rupees: null }, { daily_cap_rupees: 500, monthly_cap_rupees: 9_000 }]);
  });

  it('names the limit that leaves less than 2 minutes: the day\'s, or the month\'s when both do; held money is no low balance', async () => {
    const level = async () => { const { level, limit } = await wallet(a.users.admin); return [level, limit]; };
    const save = (daily_cap_rupees: number | null, monthly_cap_rupees: number | null) => ask(a.users.admin, '', 'PUT', { daily_cap_rupees, monthly_cap_rupees });
    await save(12, 12);
    expect(await level()).toEqual(['ok', null]);
    await save(11, 12);
    expect(await level()).toEqual(['ok', 'day']);
    await save(null, 11);
    expect(await level()).toEqual(['ok', 'month']);
    await save(11, 11);
    expect(await level()).toEqual(['ok', 'month']);
    await save(null, null);
    const { balance_paise } = await wallet(a.users.admin);
    await q('INSERT INTO voice_wallet_holds(account_id, call_id, amount_paise, paise_per_minute, max_seconds) VALUES($1, $2, $3, 600, 300)', [a.accountId, randomUUID(), balance_paise]);
    expect(await wallet(a.users.admin)).toMatchObject({ free_paise: 0, minutes: 0, level: 'ok', limit: null });
    await q('DELETE FROM voice_wallet_holds WHERE account_id = $1', [a.accountId]);
  });

  it('the history comes newest first, 50 at a time, each entry once, also when money moves in between', async () => {
    await staff(a, 'credit', 60_000);
    await q(`INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, call_id, seconds, paise_per_minute)
      SELECT $1, 'call', -600, 'call:' || c::text, c, 60, 600 FROM (SELECT gen_random_uuid() AS c FROM generate_series(1, 100)) g`, [a.accountId]);
    const all = (await q<{ id: string }>('SELECT seq::text AS id FROM voice_wallet_ledger WHERE account_id = $1 ORDER BY seq DESC', [a.accountId])).map((row) => row.id);
    const first = await page(a.users.admin);
    await staff(a, 'credit', 1);
    const seen = [...first.entries];
    for (let next = first.next; next;) {
      const more = await page(a.users.admin, next);
      expect(more.entries.length).toBeLessThanOrEqual(50);
      seen.push(...more.entries);
      next = more.next;
    }
    expect(first.entries).toHaveLength(50);
    expect(seen.map((entry) => entry.id)).toEqual(all);
    // These calls are gone, so there is nothing to open.
    expect(first.entries[0]).toEqual({ id: all[0], kind: 'call', amount_paise: -600, seconds: 60, at: expect.any(String), call_id: null, last4: null, month: null });
  });

  it('a call that still exists is named with the time it began', async () => {
    const [{ id }] = await q<{ id: string }>(`INSERT INTO voice_calls(account_id, channel, direction, status, livekit_call_id, max_call_seconds, started_at, answered_at, ended_at)
      VALUES($1, 'pstn', 'inbound', 'completed', $2, 300, '2026-01-05T10:00:00Z', '2026-01-05T10:00:05Z', '2026-01-05T10:02:00Z') RETURNING id::text`, [a.accountId, `app_${randomUUID()}`]);
    await q("INSERT INTO voice_wallet_ledger(account_id, kind, amount_paise, entry_key, call_id, seconds, paise_per_minute) VALUES($1, 'call', -1150, 'call:' || $2::text, $2::uuid, 115, 600)", [a.accountId, id]);
    expect((await page(a.users.admin)).entries[0]).toMatchObject({ kind: 'call', call_id: id, seconds: 115, at: '2026-01-05T10:00:00.000Z' });
  });

  it('another workspace sees its own empty balance, whatever cursor it sends, and its limits stay its own', async () => {
    expect(await wallet(b.users.admin)).toMatchObject({ balance_paise: 0, free_paise: 0, minutes: 0, level: 'empty', last_topup: null });
    const newest = (await page(a.users.admin)).entries[0].id;
    for (const before of [null, `${BigInt(newest) + BigInt(1)}`]) expect(await page(b.users.admin, before)).toEqual({ entries: [], next: null });
    // The first limits make the wallet.
    expect((await ask(b.users.admin, '', 'PUT', { daily_cap_rupees: 70, monthly_cap_rupees: null })).status).toBe(200);
    expect([(await wallet(b.users.admin)).daily_cap_rupees, (await wallet(a.users.admin)).daily_cap_rupees]).toEqual([70, null]);
  });

  it('while calls are not charged, money that is left stays visible without a way to pay; without money there is nothing', async () => {
    const off: [string, () => Promise<unknown>][] = [
      ['the balance is off', async () => vi.stubEnv('VOICE_WALLET_ENABLED', '')],
      ['AI calling is off', async () => vi.stubEnv('VOICE_AGENT_ENABLED', '')],
      ['no price', async () => { vi.stubEnv('VOICE_AGENT_ENABLED', 'true'); vi.stubEnv('VOICE_WALLET_ENABLED', 'true'); await dropPrices(); }],
    ];
    for (const [name, turnOff] of off) {
      await turnOff();
      expect(await wallet(a.users.admin), name).toMatchObject({ on: false, paise_per_minute: null, minutes: null, level: null, topup: null });
      expect((await page(a.users.admin)).entries, name).toHaveLength(50);
      expect((await ask(a.users.admin, '', 'PUT', { daily_cap_rupees: 1, monthly_cap_rupees: null })).status, name).toBe(404);
      expect([(await ask(b.users.admin)).status, (await ask(b.users.admin, '/entries')).status], name).toEqual([404, 404]);
    }
  });
});
