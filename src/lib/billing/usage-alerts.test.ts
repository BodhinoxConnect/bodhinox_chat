import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  accounts: [] as { account_id: string }[],
  enqueue: vi.fn(async (_type: string, _payload: unknown, entries: unknown[]) => entries.length),
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: async () => h.accounts }) }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: h.enqueue }));

import { alertThresholds, resetUsageAlertsScheduleForTests, scheduleUsageAlerts, SWEEP_INTERVAL_MS, usageNumber } from './usage-alerts';

const A = '11111111-1111-4111-8111-111111111111';
const NOW = Date.UTC(2026, 11, 5, 9, 0, 0);

beforeEach(() => {
  resetUsageAlertsScheduleForTests();
  h.enqueue.mockClear();
  h.accounts = [{ account_id: A }, { account_id: 'not-a-uuid' }];
});

describe('alertThresholds', () => {
  it('reaches 80% and 100% of a finite, positive cap only', () => {
    expect(alertThresholds(7, 10)).toEqual([]);
    expect(alertThresholds(8, 10)).toEqual([80]);
    expect(alertThresholds(12, 10)).toEqual([80, 100]);
    // No usage, or a cap of 0 (not included in the plan), never alerts.
    expect(alertThresholds(0, 10)).toEqual([]);
    expect(alertThresholds(0, 0)).toEqual([]);
    expect(alertThresholds(3, 0)).toEqual([]);
  });

  it('skips the 80% mark for a small cap, as the write-path notice does', () => {
    expect(alertThresholds(3, 4)).toEqual([]);
    expect(alertThresholds(4, 4)).toEqual([100]);
    expect(alertThresholds(4, 4, [50, 90, 100])).toEqual([100]);
  });

  it('uses the levels it is given (v1.3-e)', () => {
    expect(alertThresholds(49, 100, [50, 90, 100])).toEqual([]);
    expect(alertThresholds(90, 100, [50, 90, 100])).toEqual([50, 90]);
    expect(alertThresholds(100, 100, [50, 90, 100])).toEqual([50, 90, 100]);
  });
});

describe('usageNumber', () => {
  it('shows counts as whole numbers and sizes in MB or GB', () => {
    expect(usageNumber('segments', 8.6, 10)).toMatch(/: 8\/10$/);
    expect(usageNumber('storage_bytes', 4.5 * 1024 ** 3, 5 * 1024 ** 3)).toMatch(/: 4\.5 GB\/5 GB$/);
    expect(usageNumber('knowledge_base_bytes', 800 * 1024 ** 2, 1024 ** 3)).toMatch(/: 800 MB\/1 GB$/);
  });
});

describe('scheduleUsageAlerts', () => {
  it('queues one job per listed workspace once per window, in one statement', async () => {
    expect(await scheduleUsageAlerts(NOW)).toBe(1);
    expect(h.enqueue).toHaveBeenCalledWith('billing.usage_alerts', {}, [
      { tenantId: A, dedupeKey: `usage-alerts:${A}:${Math.floor(NOW / SWEEP_INTERVAL_MS)}` },
    ], 2);
    // The same window again: nothing queried or queued.
    expect(await scheduleUsageAlerts(NOW + 60_000)).toBe(0);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(await scheduleUsageAlerts(NOW + SWEEP_INTERVAL_MS)).toBe(1);
  });
});
