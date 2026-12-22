// v3.2-c: nothing is queried or queued while the switch is off; one job per workspace and hour while it is on.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ query: vi.fn(), withTenant: vi.fn(), enqueue: vi.fn() }));
vi.mock('@/lib/db/prisma', async (original) => ({ ...(await original<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: () => ({ $queryRaw: h.query }) }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: h.withTenant }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.enqueue }));
import { runApiKeyExpiryReminders, scheduleApiKeyExpiryReminders } from './expiry-reminders';

const A = '11111111-1111-4111-8111-111111111111';
beforeEach(() => { vi.clearAllMocks(); h.query.mockResolvedValue([{ account_id: A }]); });
afterEach(() => vi.unstubAllEnvs());

it('switch off: no query, no job', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', '');
  expect(await scheduleApiKeyExpiryReminders()).toBe(0);
  expect(await runApiKeyExpiryReminders(A)).toBe(0);
  for (const mock of [h.query, h.withTenant, h.enqueue]) expect(mock).not.toHaveBeenCalled();
});

it('switch on: one job per workspace and hour', async () => {
  vi.stubEnv('API_KEY_EXPIRY_ENABLED', 'true');
  expect(await scheduleApiKeyExpiryReminders(5 * 3_600_000 + 1)).toBe(1);
  await scheduleApiKeyExpiryReminders(6 * 3_600_000 - 1);
  expect(h.enqueue.mock.calls).toEqual(Array(2).fill(['api_keys.expiry_reminders', {}, [{ tenantId: A, dedupeKey: `api-key-expiry:${A}:5` }], 2]));
});
