import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ calls: [] as { sql: string; values: unknown[] }[], keys: new Set<string>(), tenant: 0 }));
vi.mock('@/lib/db/prisma', () => {
  const record = (parts: TemplateStringsArray, values: unknown[]) => { h.calls.push({ sql: parts.join('?'), values }); };
  const prisma = {
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => { record(parts, values); return [{ account_id: 'a1' }, { account_id: 'a2' }]; },
    $executeRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
      record(parts, values);
      const key = values.find((v) => String(v).startsWith('reply-open-times:')) as string;
      if (h.keys.has(key)) return 0;
      h.keys.add(key);
      return 1;
    },
  };
  return { getWorkerPrisma: () => prisma, getPrisma: () => prisma };
});
vi.mock('@/lib/db/tenant', () => ({ withTenant: async () => { h.tenant++; } }));

import { REPLY_OPEN_TIMES_INTERVAL_MS, resetReplyOpenTimesScheduleForTests, runReplyOpenTimes, scheduleReplyOpenTimes } from './reply-open-times';

const now = Date.UTC(2026, 11, 7, 10, 1);
beforeEach(() => { h.calls = []; h.keys.clear(); h.tenant = 0; resetReplyOpenTimesScheduleForTests(); });
afterEach(() => vi.unstubAllEnvs());

describe('scheduling the business-hours reply times', () => {
  it.each(['', 'TRUE', '1'])('does nothing at all while the switch is %j', async (value) => {
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', value);
    expect(await scheduleReplyOpenTimes(now, true)).toBe(0);
    expect(await runReplyOpenTimes('a1')).toEqual({ measured: 0, deleted: 0 });
    expect(h.calls).toEqual([]);
    expect(h.tenant).toBe(0);
  });

  it('queues one job per measuring workspace and 15-minute slot', async () => {
    vi.stubEnv('REPORT_BUSINESS_HOURS_ENABLED', 'true');
    expect(await scheduleReplyOpenTimes(now)).toBe(2);
    expect(await scheduleReplyOpenTimes(now + 60_000)).toBe(0); // not due again yet
    expect(h.calls).toHaveLength(3);
    expect(await scheduleReplyOpenTimes(now + 60_000, true)).toBe(0); // the same slot from another worker
    expect(await scheduleReplyOpenTimes(now + 60_000 + REPLY_OPEN_TIMES_INTERVAL_MS)).toBe(2);
    expect([...h.keys].filter((k) => k.includes(':a1:'))).toHaveLength(2);
  });
});
