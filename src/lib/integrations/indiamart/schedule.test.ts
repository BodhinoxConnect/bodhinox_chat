import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ queryRaw: vi.fn(), executeRaw: vi.fn() }));
vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: (strings: TemplateStringsArray) => db.queryRaw(strings.join('?')),
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => db.executeRaw(strings.join('?'), values),
  }),
}));
import { indiamartPullDedupeKey, scheduleIndiamartPulls } from './schedule';

const A = '6f1c2d3e-0000-4000-8000-0000000000aa';
beforeEach(() => { vi.clearAllMocks(); db.queryRaw.mockResolvedValue([{ account_id: A }]); db.executeRaw.mockResolvedValue(1); });
afterEach(() => vi.unstubAllEnvs());

it('reads and queues nothing while the switch is off', async () => {
  for (const value of ['', 'TRUE', '1']) {
    vi.stubEnv('INDIAMART_ENABLED', value);
    expect(await scheduleIndiamartPulls(0, true)).toBe(0);
  }
  expect(db.queryRaw).not.toHaveBeenCalled();
});

it('queues one pull per due workspace, and reads the list at most once a minute', async () => {
  vi.stubEnv('INDIAMART_ENABLED', 'true');
  const now = Date.parse('2026-12-20T10:20:00Z');
  expect(await scheduleIndiamartPulls(now)).toBe(1);
  expect(db.queryRaw.mock.calls[0][0]).toContain('indiamart_connections_due()');
  expect(db.executeRaw.mock.calls[0][0]).toContain('ON CONFLICT(dedupe_key) DO NOTHING');
  expect(db.executeRaw.mock.calls[0][1]).toEqual(['indiamart.pull', A, indiamartPullDedupeKey(A, now)]);
  expect(await scheduleIndiamartPulls(now + 30_000)).toBe(0);
  expect(db.queryRaw).toHaveBeenCalledTimes(1);
  expect(indiamartPullDedupeKey(A, now + 60_000)).toBe(indiamartPullDedupeKey(A, now));
  expect(indiamartPullDedupeKey(A, now + 300_000)).not.toBe(indiamartPullDedupeKey(A, now));
});
