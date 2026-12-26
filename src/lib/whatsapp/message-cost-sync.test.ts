import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  numbers: [] as Record<string, unknown>[],
  accounts: [] as { account_id: string }[],
  enqueued: [] as unknown[][],
  stored: [] as unknown[][],
}));
vi.mock('@/lib/db/prisma', () => ({ getWorkerPrisma: () => ({ $queryRaw: async () => h.accounts }) }));
vi.mock('@/lib/db/tenant', () => ({
  withTenant: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { h.stored.push(values); return JSON.parse(values[3] as string).length; },
  }),
}));
vi.mock('@/lib/jobs/queue', () => ({ enqueueJob: async (...args: unknown[]) => { h.enqueued.push(args); return 'job'; } }));
vi.mock('./encryption', () => ({ decrypt: (value: string) => { if (value === 'bad') throw new Error('bad'); return `token-${value}`; } }));
vi.mock('@/lib/data/admin', () => ({
  createAdminClient: () => {
    const b = { select: () => b, eq: () => b, then: (resolve: (r: unknown) => unknown) => resolve({ data: h.numbers, error: null }) };
    return { from: () => b };
  },
}));

import {
  MESSAGE_COST_SYNC_JOB, messageCostSyncDedupeKey, pricingAnalyticsUrl, pricingRows, resetMessageCostScheduleForTests,
  runMessageCostSync, scheduleMessageCostSync,
} from './message-cost-sync';

const BASE = 'https://graph.test/v27.0';
const NOW = Date.UTC(2026, 11, 14, 10, 30);
const number = (id: string, extra: Record<string, unknown> = {}) => ({
  id, account_id: 'acct', user_id: 'owner-1', status: 'connected', access_token: 'enc', waba_id: '111', is_default: false,
  created_at: '2026-01-01T00:00:00Z', ...extra,
});
const point = (over: Record<string, unknown> = {}) => ({
  start: Date.UTC(2026, 11, 12, 18, 30) / 1000, end: Date.UTC(2026, 11, 13, 18, 30) / 1000, // an IST day: 13 Dec
  country: 'IN', pricing_type: 'REGULAR', pricing_category: 'MARKETING', volume: 10, cost: 7.5, ...over,
});

beforeEach(() => {
  h.numbers = []; h.accounts = []; h.enqueued = []; h.stored = [];
  resetMessageCostScheduleForTests();
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('message cost sync scheduling', () => {
  it('queues one job per workspace per UTC day, and checks at most hourly', async () => {
    h.accounts = [{ account_id: 'a1' }, { account_id: 'a2' }];
    expect(await scheduleMessageCostSync(NOW)).toBe(2);
    expect(h.enqueued).toEqual([
      [MESSAGE_COST_SYNC_JOB, {}, { tenantId: 'a1', dedupeKey: messageCostSyncDedupeKey('a1', NOW), maxAttempts: 3 }],
      [MESSAGE_COST_SYNC_JOB, {}, { tenantId: 'a2', dedupeKey: messageCostSyncDedupeKey('a2', NOW), maxAttempts: 3 }],
    ]);
    expect(await scheduleMessageCostSync(NOW + 60_000)).toBe(0);
    expect(messageCostSyncDedupeKey('a1', NOW)).not.toBe(messageCostSyncDedupeKey('a1', NOW + 24 * 3600_000));
  });
});

describe('pricing analytics parsing', () => {
  it('asks Meta for 35 whole UTC days of daily figures by category, type and country', () => {
    const url = pricingAnalyticsUrl('111', NOW, BASE);
    expect(url).toBe(`${BASE}/111?fields=currency,pricing_analytics.start(${Date.UTC(2026, 10, 9) / 1000}).end(${NOW / 1000}).granularity(DAILY)`
      + '.dimensions(PRICING_CATEGORY,PRICING_TYPE,COUNTRY)');
  });

  it('keeps the day of a local-midnight bucket, sums duplicates, and drops what it cannot trust', () => {
    const rows = pricingRows([{ data: [{ data_points: [
      point(), point({ volume: 5, cost: 2.5 }),
      point({ pricing_type: 'FREE_CUSTOMER_SERVICE', pricing_category: 'SERVICE', volume: 3, cost: 0, country: undefined }),
      point({ pricing_category: 'DROP TABLE', volume: 1 }), point({ volume: -1 }), point({ volume: 1.5 }),
      point({ pricing_category: 'UTILITY', cost: undefined, volume: 2 }),
      point({ pricing_category: 'MARKETING_LITE', volume: 4, cost: 2 }),
    ] }] }]);
    expect(rows).toEqual([
      { day: '2026-12-13', category: 'marketing_lite', pricingType: 'regular', country: 'IN', volume: 4, cost: 2 },
      { day: '2026-12-13', category: 'marketing', pricingType: 'regular', country: 'IN', volume: 15, cost: 10 },
      { day: '2026-12-13', category: 'service', pricingType: 'free_customer_service', country: 'ZZ', volume: 3, cost: 0 },
      { day: '2026-12-13', category: 'utility', pricingType: 'regular', country: 'IN', volume: 2, cost: null },
    ]);
  });
});

describe('runMessageCostSync', () => {
  it('reads each WABA once with its own token, follows paging on the Graph host only, and stores the rows', async () => {
    h.numbers = [number('n1'), number('n2'), number('n3', { waba_id: '222', access_token: 'two' }), number('n4', { status: 'disconnected', waba_id: '333' })];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      if (url.includes('page2')) return Response.json({ data: [{ data_points: [point({ country: 'US' })] }], paging: { next: 'https://evil.test/x' } });
      if (url.startsWith(`${BASE}/111?`)) {
        expect(auth).toBe('Bearer token-enc');
        return Response.json({ currency: 'INR', pricing_analytics: { data: [{ data_points: [point()] }], paging: { next: `${BASE}/111/page2` } } });
      }
      expect(auth).toBe('Bearer token-two');
      return Response.json({ currency: 'USD', pricing_analytics: { data: [{ data_points: [point({ country: 'BR' })] }] } });
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await runMessageCostSync('acct', { now: NOW, apiBase: BASE })).toEqual({ wabas: 2, skipped: 0, stored: 3 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(h.stored.map((v) => [v[1], v[2], JSON.parse(v[3] as string).map((r: { country: string }) => r.country)])).toEqual([
      ['111', 'INR', ['IN', 'US']], ['222', 'USD', ['BR']],
    ]);
  });

  it('stops after ten pages, stores them as before and says so in the log (WHATSAPP_SPEND_REPORT_ENABLED off)', async () => {
    vi.stubEnv('WHATSAPP_SPEND_REPORT_ENABLED', '');
    h.numbers = [number('n1')];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async () => {
      const page = { data: [{ data_points: [point()] }], paging: { next: `${BASE}/111/more` } };
      return Response.json(fetchMock.mock.calls.length === 1 ? { currency: 'INR', pricing_analytics: page } : page);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await runMessageCostSync('acct', { now: NOW, apiBase: BASE })).toEqual({ wabas: 1, skipped: 0, stored: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(h.stored).toHaveLength(1);
    expect(warn.mock.calls.map((c) => c[1])).toEqual([{ category: 'cut_off' }]);
    vi.unstubAllEnvs();
  });

  it('skips a WABA Meta refuses, times out or whose token cannot be read, logging a category only', async () => {
    h.numbers = [number('n1'), number('n2', { waba_id: '222' }), number('n3', { waba_id: '333', access_token: 'bad' })];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/111?')) return Response.json({ error: { message: 'secret detail' } }, { status: 400 });
      throw Object.assign(new Error('slow'), { name: 'TimeoutError' });
    }));
    expect(await runMessageCostSync('acct', { now: NOW, apiBase: BASE })).toEqual({ wabas: 3, skipped: 3, stored: 0 });
    expect(warn.mock.calls.map((c) => c[1])).toEqual([{ category: 'meta_400' }, { category: 'timeout' }, { category: 'token' }]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret detail');
    expect(h.stored).toEqual([]);
  });
});
