import { beforeEach, expect, it, vi } from 'vitest';

const ip = vi.hoisted(() => ({ current: vi.fn(async () => '203.0.113.9' as string | null) }));
vi.mock('@/lib/auth/request-ip', async (original) => ({
  ...(await original<typeof import('@/lib/auth/request-ip')>()), currentRequestIp: ip.current,
}));
import { withTenant, type TenantContext } from './tenant';

const accountId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
/** The app.client_ip value the transaction starts with. */
async function settingFor(context: Omit<TenantContext, 'accountId'>): Promise<unknown> {
  const seen: { sql: string; values: unknown[] }[] = [];
  const tx = { $queryRaw: async (q: { sql: string; values: unknown[] }) => { seen.push(q); return []; } };
  await withTenant({ accountId, ...context }, async () => undefined, { $transaction: (fn: (t: unknown) => unknown) => fn(tx) } as never);
  expect(seen).toHaveLength(1); // No extra round trip.
  expect(seen[0].sql).toContain("set_config('app.client_ip'");
  return seen[0].values.at(-1);
}
beforeEach(() => ip.current.mockClear());

it('waits 10 s for a connection and 30 s for the work, unless the caller has less time', async () => {
  const $transaction = vi.fn(async () => undefined);
  await withTenant({ accountId }, async () => undefined, { $transaction } as never);
  await withTenant({ accountId }, async () => undefined, { $transaction } as never, { timeoutMs: 900, maxWaitMs: 800 });
  expect($transaction.mock.calls.map((call: unknown[]) => call[1])).toEqual([{ maxWait: 10_000, timeout: 30_000 }, { maxWait: 800, timeout: 900 }]);
});
it('uses the member’s request address when the context has a user', async () => {
  expect(await settingFor({ userId })).toBe('203.0.113.9');
});
it('never asks for headers without a user', async () => {
  expect(await settingFor({ role: 'owner' })).toBe('');
  expect(ip.current).not.toHaveBeenCalled();
});
it('an explicit address wins, null means none, and an invalid one is dropped', async () => {
  expect(await settingFor({ userId, clientIp: '2001:db8::1' })).toBe('2001:db8::1');
  expect(await settingFor({ userId, clientIp: null })).toBe('');
  expect(await settingFor({ userId, clientIp: 'nonsense' })).toBe('');
  expect(ip.current).not.toHaveBeenCalled();
});
