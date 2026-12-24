import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ rows: [] as { account_id: string; timezone: string | null }[], query: vi.fn(), worker: vi.fn(), withTenant: vi.fn(), enqueue: vi.fn() }));
vi.mock('@/lib/db/prisma', async (original) => ({ ...(await original<typeof import('@/lib/db/prisma')>()), getWorkerPrisma: h.worker }));
vi.mock('@/lib/db/tenant', async (original) => ({ ...(await original<typeof import('@/lib/db/tenant')>()), withTenant: h.withTenant }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.enqueue }));

import { closingDue, resetDealClosingScheduleForTests, runDealClosingReminders, scheduleDealClosingReminders } from './deal-closing';

const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222';
// 10:00 in India, 04:30 UTC, still the day before in Los Angeles.
const NOW = Date.parse('2027-03-02T04:30:00Z');

beforeEach(() => {
  vi.clearAllMocks();
  resetDealClosingScheduleForTests();
  vi.stubEnv('TASKS_ON_LEADS_ENABLED', 'true');
  h.rows = [{ account_id: A, timezone: 'Asia/Kolkata' }, { account_id: B, timezone: 'UTC' }];
  h.query.mockImplementation(async () => h.rows);
  h.worker.mockReturnValue({ $queryRaw: h.query });
  h.enqueue.mockImplementation(async (_type, _payload, entries: unknown[]) => entries.length);
});
afterEach(() => vi.unstubAllEnvs());

describe('closingDue', () => {
  it.each([
    ['Asia/Kolkata', '2027-03-02T03:29:59Z', null],
    ['Asia/Kolkata', '2027-03-02T03:30:00Z', '2027-03-02'],
    ['America/Los_Angeles', '2027-03-02T04:30:00Z', '2027-03-01'],
    ['Pacific/Kiritimati', '2027-03-01T19:00:00Z', '2027-03-02'],
    // Not set or not valid: India time.
    [null, '2027-03-02T03:30:00Z', '2027-03-02'],
    ['Nowhere/Town', '2027-03-02T03:29:00Z', null],
  ])('%s at %s is %s', (zone, at, day) => {
    expect(closingDue(zone, new Date(at))).toEqual(day && { localDay: day });
  });
});

describe('scheduleDealClosingReminders', () => {
  it('queues the workspaces where it is 09:00, keyed by their local day', async () => {
    expect(await scheduleDealClosingReminders(NOW)).toBe(1);
    expect(h.enqueue).toHaveBeenCalledWith('deals.closing_reminders', {}, [{ tenantId: A, dedupeKey: `deal-closing:${A}:2027-03-02` }], 2);
  });
  it('asks the database at most every 10 minutes, and again at once after a failure', async () => {
    h.query.mockRejectedValueOnce(new Error('down'));
    await expect(scheduleDealClosingReminders(NOW)).rejects.toThrow('down');
    await scheduleDealClosingReminders(NOW + 1_000);
    expect(await scheduleDealClosingReminders(NOW + 60_000)).toBe(0);
    expect(h.query).toHaveBeenCalledTimes(2);
    await scheduleDealClosingReminders(NOW + 11 * 60_000);
    expect(h.query).toHaveBeenCalledTimes(3);
  });
});

it.each([undefined, 'false', '1'])('makes no query while the switch is %s', async (value) => {
  vi.stubEnv('TASKS_ON_LEADS_ENABLED', value);
  expect(await scheduleDealClosingReminders(NOW, true)).toBe(0);
  expect(await runDealClosingReminders(A)).toBe(0);
  expect(h.worker).not.toHaveBeenCalled();
  expect(h.withTenant).not.toHaveBeenCalled();
});
