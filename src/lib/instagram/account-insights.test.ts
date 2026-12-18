// v2.4-h: the account insights parsers, error handling, scheduler and job, with Meta and the database mocked.
// account-insights.integration.test.ts covers the stored rows on a real database.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MetaApiError } from '@/lib/whatsapp/meta-api';

const h = vi.hoisted(() => ({
  accounts: [] as { id: string; ig_user_id: string; connection_kind: string | null; access_token_enc: string | null }[],
  writes: [] as { sql: string; values: unknown[] }[],
  jobs: [] as unknown[][],
  sweep: [] as { account_id: string }[] | Error,
  dbCalls: 0,
}));

vi.mock('@/lib/db/prisma', () => ({
  getWorkerPrisma: () => ({
    $queryRaw: async () => { h.dbCalls++; if (h.sweep instanceof Error) throw h.sweep; return h.sweep; },
    $executeRaw: async (_s: TemplateStringsArray, ...values: unknown[]) => { h.dbCalls++; h.jobs.push(values); return 1; },
  }),
}));
vi.mock('./connection', () => ({
  asWorker: async (_accountId: string, work: (tx: unknown) => Promise<unknown>) => work({
    $queryRaw: async () => { h.dbCalls++; return h.accounts; },
    $executeRaw: async (sql: { strings: readonly string[]; values: unknown[] }) => {
      h.writes.push({ sql: sql.strings.join('?'), values: sql.values });
      return 1;
    },
  }),
  readToken: (row: { access_token_enc: string | null }) => row.access_token_enc,
}));

import {
  classifyInsightsError, parseBreakdown, parseDailySeries, resetInstagramInsightsScheduleForTests, runInsightsSync,
  scheduleInstagramInsights,
} from './account-insights';

const A = '11111111-1111-4111-8111-111111111111';
const IG_ROW = '22222222-2222-4222-8222-222222222222';
const NOW = Date.parse('2026-12-19T10:00:00Z');
const fetchMock = vi.fn();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const metaError = (code: number, status = 400, subcode?: number) =>
  json({ error: { code, message: 'secret meta text', ...(subcode ? { error_subcode: subcode } : {}) } }, status);
const series = {
  data: [
    { name: 'reach', period: 'day', values: [{ value: 40, end_time: '2026-12-17T08:00:00+0000' }, { value: 55, end_time: '2026-12-18T08:00:00+0000' }] },
    { name: 'follower_count', period: 'day', values: [{ value: 3, end_time: '2026-12-18T08:00:00+0000' }] },
  ],
};
const breakdown = (key: string, value = 10) => ({ data: [{ name: 'follower_demographics', total_value: { breakdowns: [{ dimension_keys: ['x'], results: [{ dimension_values: [key], value }] }] } }] });

/** Answers per call; `over` replaces one: followers | series | age | gender | city. */
function meta(over: Partial<Record<string, () => Response>> = {}) {
  fetchMock.mockImplementation(async (url: string) => {
    const u = new URL(url);
    const which = u.searchParams.get('fields') === 'followers_count' ? 'followers'
      : u.searchParams.get('metric') === 'reach,follower_count' ? 'series' : u.searchParams.get('breakdown') ?? 'other';
    if (over[which]) return over[which]!();
    if (which === 'followers') return json({ followers_count: 250, id: '1' });
    if (which === 'series') return json(series);
    return json(breakdown(which === 'gender' ? 'F' : which === 'age' ? '25-34' : 'Pune'));
  });
}
const kinds = () => fetchMock.mock.calls.map(([url]) => {
  const u = new URL(String(url));
  return u.searchParams.get('breakdown') ?? (u.searchParams.get('fields') ? 'followers' : 'series');
});
const rowFor = (day: string) => h.writes.find((w) => w.values.includes(day));

beforeEach(() => {
  vi.stubEnv('INSTAGRAM_ENABLED', 'true');
  vi.stubEnv('IG_INSIGHTS_ENABLED', 'true');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  h.accounts = [{ id: IG_ROW, ig_user_id: '17841400000000001', connection_kind: 'instagram_login', access_token_enc: 'tok' }];
  h.writes = [];
  h.jobs = [];
  h.sweep = [{ account_id: A }];
  h.dbCalls = 0;
  resetInstagramInsightsScheduleForTests();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('parsers', () => {
  it('maps end_time to the day before, drops values that are not non-negative integers', () => {
    const days = parseDailySeries([
      { name: 'reach', values: [{ value: 5, end_time: '2026-12-18T08:00:00+0000' }, { value: -1, end_time: '2026-12-17T08:00:00+0000' },
        { value: 1.5, end_time: '2026-12-16T08:00:00+0000' }, { value: '9', end_time: '2026-12-15T08:00:00+0000' }, { value: 2, end_time: 'garbage' }] },
      { name: 'follower_count', values: [{ value: 7, end_time: '2026-12-18T08:00:00Z' }] },
      { name: 'other', values: [{ value: 1, end_time: '2026-12-18T08:00:00Z' }] },
      'junk', null,
    ]);
    expect([...days]).toEqual([['2026-12-17', { reach: 5, newFollowers: 7 }]]);
    expect(parseDailySeries([]).size).toBe(0);
    expect(parseDailySeries(null).size).toBe(0);
    expect(parseDailySeries({ data: 1 }).size).toBe(0);
  });

  it('caps a breakdown at 45 entries and 64-character keys, strips control characters, null for an unknown shape', () => {
    const results = Array.from({ length: 60 }, (_, i) => ({ dimension_values: [`city${i}`], value: i }));
    results.unshift({ dimension_values: [`a\u0000b\u001f${'x'.repeat(100)}`], value: 1 }, { dimension_values: ['bad'], value: -2 } as never);
    const parsed = parseBreakdown([{ name: 'follower_demographics', total_value: { breakdowns: [{ results }] } }])!;
    expect(parsed).toHaveLength(45);
    expect(parsed[0].k).toBe(`ab${'x'.repeat(62)}`);
    expect(parsed.some((entry) => entry.k === 'bad')).toBe(false);
    for (const data of [null, [], [{ name: 'follower_demographics' }], [{ name: 'follower_demographics', total_value: { breakdowns: [{ results: [] }] } }], 'x'])
      expect(parseBreakdown(data)).toBeNull();
  });

  it('classifies Meta errors', () => {
    const err = (code: number, status = 400) => new MetaApiError('Meta API error', { code, httpStatus: status });
    expect(classifyInsightsError(err(10))).toBe('permission');
    expect(classifyInsightsError(err(200, 403))).toBe('permission');
    expect(classifyInsightsError(err(100))).toBe('unsupported');
    expect(classifyInsightsError(err(4))).toBe('throttle');
    expect(classifyInsightsError(err(1, 429))).toBe('throttle');
    expect(classifyInsightsError(err(80002))).toBe('throttle');
    expect(classifyInsightsError(new MetaApiError('Meta API error', { code: 10, subcode: 2108006, httpStatus: 400 }))).toBe('unsupported');
    expect(classifyInsightsError(err(190, 401))).toBe('token');
    expect(classifyInsightsError(new Error('x'))).toBe('other');
  });
});

describe('scheduleInstagramInsights', () => {
  it('queues nothing and touches no database while either switch is off', async () => {
    for (const [name, value] of [['IG_INSIGHTS_ENABLED', ''], ['INSTAGRAM_ENABLED', 'false']] as const) {
      vi.stubEnv('INSTAGRAM_ENABLED', 'true');
      vi.stubEnv('IG_INSIGHTS_ENABLED', 'true');
      vi.stubEnv(name, value);
      expect(await scheduleInstagramInsights(NOW, true)).toBe(0);
    }
    expect(h.dbCalls).toBe(0);
  });

  it('queues one job per workspace per UTC day, at most once an hour', async () => {
    expect(await scheduleInstagramInsights(NOW)).toBe(1);
    expect(h.jobs).toEqual([['instagram.insights_sync', A, `iginsights:${A}:2026-12-19`]]);
    expect(await scheduleInstagramInsights(NOW + 30 * 60_000)).toBe(0);
    expect(await scheduleInstagramInsights(NOW + 61 * 60_000)).toBe(1);
    expect(h.jobs).toHaveLength(2);
  });

  it('returns 0 once the sweep function is missing', async () => {
    h.sweep = new Error('function crm_instagram_accounts_for_sweep() does not exist');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await scheduleInstagramInsights(NOW, true)).toBe(0);
    log.mockRestore();
  });
});

describe('runInsightsSync', () => {
  it('makes no Meta call and writes nothing with the switch off', async () => {
    vi.stubEnv('IG_INSIGHTS_ENABLED', 'false');
    meta();
    expect(await runInsightsSync(A, NOW)).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
    expect(h.dbCalls).toBe(0);
  });

  it('stores followers and audience for today, reach and new followers for the complete days', async () => {
    meta();
    expect(await runInsightsSync(A, NOW)).toBe(1);
    expect(kinds()).toEqual(['followers', 'series', 'age', 'gender', 'city']);
    const series = new URL(String(fetchMock.mock.calls[1][0])).searchParams;
    expect([series.get('since'), series.get('until')]).toEqual([String(Date.parse('2026-12-16T00:00:00Z') / 1000), String(Date.parse('2026-12-19T00:00:00Z') / 1000)]);
    expect(h.writes).toHaveLength(3);
    expect(rowFor('2026-12-19')!.values).toEqual([A, IG_ROW, '2026-12-19', 'ok', 250, null, null,
      JSON.stringify({ age: [{ k: '25-34', v: 10 }], gender: [{ k: 'F', v: 10 }], city: [{ k: 'Pune', v: 10 }] })]);
    expect(rowFor('2026-12-17')!.values.slice(3)).toEqual(['ok', null, 3, 55, null]);
    expect(rowFor('2026-12-16')!.values.slice(3)).toEqual(['ok', null, null, 40, null]);
    expect(h.writes[0].sql).toContain('ON CONFLICT (account_id, instagram_account_id, day) DO UPDATE');
    expect(h.writes[0].sql).toContain('COALESCE(EXCLUDED.reach, instagram_insights_daily.reach)');
  });

  it('marks no_permission and skips the account\'s other calls on code 10 or 200', async () => {
    meta({ series: () => metaError(10, 403) });
    await runInsightsSync(A, NOW);
    expect(kinds()).toEqual(['followers', 'series']);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].values.slice(2)).toEqual(['2026-12-19', 'no_permission', 250, null, null, null]);
  });

  it('keeps reach, new followers and the ok status when a breakdown is refused with code 10 after the series succeeded', async () => {
    meta({ age: () => metaError(10, 400, 2108006), gender: () => metaError(10, 403) });
    await runInsightsSync(A, NOW);
    expect(kinds()).toEqual(['followers', 'series', 'age', 'gender', 'city']);
    expect(h.writes).toHaveLength(3);
    expect(rowFor('2026-12-19')!.values.slice(3)).toEqual(['ok', 250, null, null, JSON.stringify({ city: [{ k: 'Pune', v: 10 }] })]);
    expect(rowFor('2026-12-17')!.values.slice(3)).toEqual(['ok', null, 3, 55, null]);
    expect(rowFor('2026-12-16')!.values.slice(3)).toEqual(['ok', null, null, 40, null]);
  });

  it('keeps the other breakdowns when one gives code 100', async () => {
    meta({ gender: () => metaError(100) });
    await runInsightsSync(A, NOW);
    expect(kinds()).toEqual(['followers', 'series', 'age', 'gender', 'city']);
    expect(JSON.parse(rowFor('2026-12-19')!.values[7] as string)).toEqual({ age: [{ k: '25-34', v: 10 }], city: [{ k: 'Pune', v: 10 }] });
  });

  it('rethrows a throttle so the job retries', async () => {
    meta({ age: () => metaError(4) });
    await expect(runInsightsSync(A, NOW)).rejects.toBeInstanceOf(MetaApiError);
    expect(h.writes).toEqual([]);
  });

  it('skips an account with an invalid token without writing', async () => {
    meta({ followers: () => metaError(190, 401) });
    expect(await runInsightsSync(A, NOW)).toBe(0);
    expect(kinds()).toEqual(['followers']);
    expect(h.writes).toEqual([]);
  });

  it('logs only the error name for any other failure, never Meta\'s text or the token', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    meta({ city: () => new Response('not json', { status: 500 }) });
    await runInsightsSync(A, NOW);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain('tok');
    expect(logged).not.toContain('secret meta text');
    log.mockRestore();
    expect(rowFor('2026-12-19')).toBeDefined();
  });

  it('routes each account to its connection kind', async () => {
    h.accounts = [{ ...h.accounts[0], connection_kind: 'unified' }];
    meta();
    await runInsightsSync(A, NOW);
    expect(fetchMock.mock.calls.every(([url]) => String(url).startsWith('https://graph.facebook.com/'))).toBe(true);
  });
});
