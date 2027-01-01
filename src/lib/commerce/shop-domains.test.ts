import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), enqueue: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({}), getPrisma: () => ({}) }));
vi.mock('@/lib/db/tenant', async (orig) => ({ ...(await orig<object>()),
  withTenant: (_ctx: unknown, work: (tx: unknown) => unknown) => work({ $queryRaw: mocks.query, $executeRaw: mocks.execute }) }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: mocks.enqueue }));
import { handleShopDomainVerifyJob, scheduleShopDomainChecks, verifyDelayMs, VERIFY_WINDOW_MS, type ResolveTxt } from './shop-domains';

const ACCOUNT = '00000000-0000-4000-8000-000000000001', ID = '00000000-0000-4000-8000-000000000002', TOKEN = 'ab'.repeat(16);
const T0 = new Date('2027-02-01T00:00:00Z');
const run = (resolve: ResolveTxt, { attempt = 0, manual = false, now = T0 } = {}) =>
  handleShopDomainVerifyJob(ACCOUNT, { domainId: ID, attempt, manual }, resolve, () => now);
const fails = (code: string): ResolveTxt => async () => { throw Object.assign(new Error('dns'), { code }); };
/** The bound values of every query, without the one that shows the rows of links addresses to the transaction. */
const asked = () => mocks.query.mock.calls.filter(([sql]) => !(sql as string[]).join('?').includes('app.link_domains')).map(([, ...values]) => values);
/** The bound values of every UPDATE. */
const updates = () => mocks.execute.mock.calls.map(([sql, ...values]) => ({ sql: (sql as string[]).join('?'), values }));

describe('looking for the TXT record of a shop address (v1.4-f)', () => {
  beforeEach(() => {
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', 'true');
    mocks.query.mockReset().mockResolvedValue([{ hostname: 'shop.brand.com', token: TOKEN, created_at: T0, status: 'pending' }]);
    mocks.execute.mockReset().mockResolvedValue(1);
    mocks.enqueue.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('verifies on the exact value, also when it arrives in chunks next to other records', async () => {
    const resolve = vi.fn<ResolveTxt>(async () => [['v=spf1 -all'], ['bodhinox-verify=', TOKEN]]);
    expect(await run(resolve)).toBe('verified');
    expect(resolve).toHaveBeenCalledWith('_bodhinox-shop.shop.brand.com');
    expect(updates()).toHaveLength(1);
    expect(updates()[0].sql).toContain("status='verified'");
    expect(updates()[0].sql).toContain("AND status='pending'");
    expect(updates()[0].values).toEqual([ACCOUNT, ID, TOKEN]);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('never accepts another value, and records why', async () => {
    const value = `bodhinox-verify=${TOKEN}`;
    const cases: [ResolveTxt, string][] = [
      [async () => [[`${value}x`], [value.toUpperCase()], [` ${value}`], [TOKEN]], 'mismatch'], [async () => [], 'not_found'],
      [fails('ENOTFOUND'), 'not_found'], [fails('ENODATA'), 'not_found'], [fails('ETIMEOUT'), 'dns_error'], [fails('ESERVFAIL'), 'dns_error'],
    ];
    for (const [resolve, outcome] of cases) {
      mocks.execute.mockClear();
      expect(await run(resolve), outcome).toBe(outcome);
      expect(updates().map((u) => u.values)).toEqual([[outcome, ACCOUNT, ID, TOKEN]]);
      expect(updates()[0].sql).not.toContain('verified');
    }
  });

  it('checks again after 1, 2, 4 ... 60 minutes until 72 hours after the claim', async () => {
    expect([0, 1, 5, 6, 200].map((n) => verifyDelayMs(n) / 60_000)).toEqual([1, 2, 32, 60, 60]);
    await run(fails('ENOTFOUND'), { attempt: 2 });
    expect(mocks.enqueue).toHaveBeenCalledWith('shop.domain_verify', { domainId: ID, attempt: 3, manual: false },
      { tenantId: ACCOUNT, dedupeKey: `shop.domain_verify:${ID}:3`, runAt: new Date(T0.getTime() + 4 * 60_000) });
    mocks.enqueue.mockClear();
    await run(fails('ENOTFOUND'), { attempt: 80, now: new Date(T0.getTime() + VERIFY_WINDOW_MS) });
    await run(fails('ENOTFOUND'), { manual: true });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('stops when another workspace proved the address first, or the claim is gone', async () => {
    mocks.execute.mockRejectedValueOnce(Object.assign(new Error('unique'), { code: 'P2010', meta: { code: '23505' } }));
    expect(await run(async () => [[`bodhinox-verify=${TOKEN}`]])).toBe('taken');
    expect(updates()[1].values[0]).toBe('taken');
    mocks.execute.mockResolvedValue(0);
    expect(await run(fails('ENOTFOUND'))).toBe('gone');
    mocks.query.mockResolvedValue([]);
    const resolve = vi.fn<ResolveTxt>();
    expect(await run(resolve)).toBe('gone');
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('asks the database about a proven address only with a definite answer', async () => {
    const cases: [ResolveTxt, string][] = [[async () => [[`bodhinox-verify=${TOKEN}`]], 'found'], [async () => [['other']], 'mismatch'], [async () => [], 'not_found'],
      [fails('ENOTFOUND'), 'not_found'], [fails('ENODATA'), 'not_found']];
    for (const status of ['verified', 'active', 'stopped']) {
      mocks.query.mockResolvedValue([{ hostname: 'shop.brand.com', token: TOKEN, created_at: T0, status, outcome: 'kept' }]);
      for (const [resolve, answer] of cases) {
        mocks.query.mockClear();
        expect(await run(resolve, { manual: true })).toBe('kept');
        expect(asked()[1], answer).toEqual([ID, TOKEN, answer]);
      }
      for (const code of ['ETIMEOUT', 'ESERVFAIL', 'EREFUSED', 'ECONNREFUSED', 'ECANCELLED']) {
        mocks.query.mockClear();
        expect(await run(fails(code), { manual: true })).toBe('dns_error');
        expect(asked()).toHaveLength(1);
      }
    }
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('does nothing while the switch is off, and never logs the token', async () => {
    const logs = (['log', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await run(async () => [['other']]);
    await run(fails('ESERVFAIL'));
    expect(JSON.stringify(logs.flatMap((l) => l.mock.calls))).not.toContain(TOKEN);
    mocks.query.mockClear();
    vi.stubEnv('SHOP_CUSTOM_DOMAIN_ENABLED', '');
    const resolve = vi.fn<ResolveTxt>();
    expect(await run(resolve)).toBe('off');
    expect(await scheduleShopDomainChecks(Date.now(), true)).toBe(0);
    expect(resolve).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
