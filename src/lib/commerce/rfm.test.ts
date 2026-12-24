import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryRaw, enqueue } = vi.hoisted(() => ({ queryRaw: vi.fn(), enqueue: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: queryRaw }), getPrisma: vi.fn() }));
vi.mock('@/lib/jobs/queue', () => ({ enqueueTenantJobs: enqueue }));

import { resetRfmScheduleForTests, rfmCuts, scheduleRfmRefresh } from './rfm';
import { rfmSegmentsEnabled } from './rfm-config';

const A = '00000000-0000-4000-8000-0000000000aa';
const own = { recency: [1, 2, 3, 4], frequency: [1, 3, 6, 9], monetary: ['10', '20', '30', '40'] };

describe('rfmCuts', () => {
  it('uses the workspace\'s own fifths from 50 buyers and fixed cut points below that', () => {
    expect(rfmCuts(50, own, '100')).toEqual({ mode: 'quintiles', cuts: own });
    expect(rfmCuts(49, own, '100')).toEqual({ mode: 'fixed',
      cuts: { recency: [30, 60, 120, 240], frequency: [1, 2, 4, 7], monetary: ['50', '100', '200', '400'] } });
  });
  it('never lets a frequency fifth fall below its fixed cut, so a second order is not "very often"', () => {
    expect(rfmCuts(50, { ...own, frequency: [1, 1, 1, 1] }, '100').cuts.frequency).toEqual([1, 2, 4, 7]);
    expect(rfmCuts(50, { ...own, frequency: [1, 1, 5, 6] }, '100').cuts.frequency).toEqual([1, 2, 5, 7]);
  });
  it('keeps amounts above the safe integer range exact, and a median of nothing at zero', () => {
    expect(rfmCuts(3, own, '9007199254740993').cuts.monetary).toEqual(['4503599627370496', '9007199254740993', '18014398509481986', '36028797018963972']);
    expect(rfmCuts(3, own, '0').cuts.monetary).toEqual(['0', '0', '0', '0']);
  });
});

it('is on only for exactly "true"', () => {
  expect(['true', 'TRUE', '1', '', undefined].map((value) => rfmSegmentsEnabled({ RFM_SEGMENTS_ENABLED: value }))).toEqual([true, false, false, false, false]);
});

describe('scheduleRfmRefresh', () => {
  beforeEach(() => {
    resetRfmScheduleForTests();
    queryRaw.mockReset().mockResolvedValue([{ account_id: A, timezone: 'Asia/Kolkata' }]);
    enqueue.mockReset().mockImplementation(async (_type, _payload, entries: unknown[]) => entries.length);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('runs no query and queues nothing while the switch is off', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', '');
    expect(await scheduleRfmRefresh(Date.now(), true)).toBe(0);
    expect(queryRaw).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('waits for 03:00 workspace time, then queues once per local day', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    expect(await scheduleRfmRefresh(Date.parse('2027-03-01T21:29:00Z'), true)).toBe(0); // 02:59 on 2 March
    expect(await scheduleRfmRefresh(Date.parse('2027-03-01T21:30:00Z'), true)).toBe(1);
    expect(enqueue).toHaveBeenLastCalledWith('commerce.rfm_refresh', {}, [{ tenantId: A, dedupeKey: `rfm:${A}:2027-03-02` }], 2);
  });
  it('checks at most every ten minutes', async () => {
    vi.stubEnv('RFM_SEGMENTS_ENABLED', 'true');
    const at = Date.parse('2027-03-01T22:00:00Z');
    await scheduleRfmRefresh(at);
    expect(await scheduleRfmRefresh(at + 9 * 60_000)).toBe(0);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    await scheduleRfmRefresh(at + 10 * 60_000);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });
});
