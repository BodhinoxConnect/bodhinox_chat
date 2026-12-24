import { describe, expect, it } from 'vitest';

import type { TenantTransaction } from '@/lib/db/tenant';
import { buildReport, failureReport, failureReportCsv } from './failures';
import { failureReportEnabled } from './failures-config';
import { AnalyticsRangeError, parseRange } from './range';

const A = '11111111-1111-4111-8111-111111111111';
const range = (from: string, to: string) => parseRange({ from, to }, 'UTC', new Date('2026-12-15T12:00:00Z'));

describe('failure report switch', () => {
  it('is on only for exactly "true"', () => {
    expect(failureReportEnabled({})).toBe(false);
    for (const v of ['TRUE', '1', 'yes', ' true', '']) expect(failureReportEnabled({ FAILURE_REPORT_ENABLED: v })).toBe(false);
    expect(failureReportEnabled({ FAILURE_REPORT_ENABLED: 'true' })).toBe(true);
  });
});

describe('failureReport', () => {
  it('refuses a range over 92 days before running any query, and accepts 92', async () => {
    const calls: unknown[] = [];
    const tx = { $queryRaw: async (...args: unknown[]) => { calls.push(args); return []; } } as unknown as TenantTransaction;
    await expect(failureReport(tx, A, range('2026-09-13', '2026-12-14'), {}, 'owner')).rejects.toBeInstanceOf(AnalyticsRangeError);
    expect(calls).toEqual([]);
    const ok = await failureReport(tx, A, range('2026-09-14', '2026-12-14'), {}, 'agent');
    expect(ok).toMatchObject({ total: 0, reasons: [], groups: [], metaLimits: [], maxDays: 92 });
    expect(calls).toHaveLength(1); // agents get no retry-log query
    await failureReport(tx, A, range('2026-09-14', '2026-12-14'), {}, 'admin');
    expect(calls).toHaveLength(3);
  });

  it('groups, merges and sorts rows, with retries for owners and admins only', () => {
    const rows = [
      { code: 131047, uncertain: false, chat: 3, campaign: 0 },
      { code: 131048, uncertain: false, chat: 0, campaign: 2 },
      { code: 131048, uncertain: true, chat: 0, campaign: 1 },
      { code: null, uncertain: false, chat: 1, campaign: 1 },
      { code: 4, uncertain: false, chat: 0, campaign: 2 },
    ];
    const r = buildReport(rows, new Map([[131048, 5]]));
    expect(r).toMatchObject({ total: 10, chat: 4, campaign: 6 });
    expect(r.reasons.map((x) => [x.code, x.reason, x.total])).toEqual([
      [131047, 'window_closed', 3], [4, 'app_rate_limit', 2], [131048, 'spam_rate_limit', 2], [null, 'no_code', 2], [131048, 'outcome_unclear', 1],
    ]);
    expect(r.groups).toEqual([{ group: 'meta_limit', total: 4 }, { group: 'window_closed', total: 3 }, { group: 'our_side', total: 1 }, { group: 'unknown', total: 2 }]);
    expect(r.metaLimits.map((x) => [x.reason, x.autoRetried])).toEqual([['app_rate_limit', 0], ['spam_rate_limit', 5]]);
    expect(buildReport(rows, null).reasons.every((x) => x.autoRetried === null)).toBe(true);
  });

  it('names our own campaign skips by their reason, without the internal code', () => {
    const r = buildReport([{ code: -4701, uncertain: false, chat: 0, campaign: 2 }, { code: -4702, uncertain: false, chat: 0, campaign: 1 }], new Map());
    expect(r.reasons.map((x) => [x.code, x.reason, x.total])).toEqual([[null, 'campaign_missing_value', 2], [null, 'campaign_media_link', 1]]);
    expect(failureReportCsv(r)).not.toContain('-470');
  });

  it('lists Meta limits the retry got past in the limits card only, never in the totals', () => {
    const r = buildReport([{ code: 131047, uncertain: false, chat: 1, campaign: 0 }], new Map([[130429, 3], [131047, 2], [131056, 0]]));
    expect(r).toMatchObject({ total: 1, chat: 1, campaign: 0 });
    expect(r.reasons.map((x) => x.code)).toEqual([131047]);
    expect(r.metaLimits.map((x) => [x.code, x.reason, x.total, x.autoRetried])).toEqual([[130429, 'throughput_limit', 0, 3]]);
    expect(buildReport([], null).metaLimits).toEqual([]);
  });
});

describe('failure series', () => {
  const rows = [
    { code: 131047, uncertain: false, chat: 3, campaign: 0, day: '2026-10-01' },
    { code: 131047, uncertain: false, chat: 0, campaign: 2, day: '2026-10-03' },
    { code: null, uncertain: false, chat: 1, campaign: 1, day: '2026-10-03' },
  ];

  it('splits by day without changing the reasons, groups or totals', () => {
    const merged = [{ code: 131047, uncertain: false, chat: 3, campaign: 2 }, { code: null, uncertain: false, chat: 1, campaign: 1 }];
    const split = buildReport(rows, null, ['2026-10-01', '2026-10-02', '2026-10-03']);
    const whole = buildReport(merged, null);
    expect({ ...split, series: [] }).toEqual(whole);
    expect(split.series).toEqual([
      { key: '2026-10-01', chat: 3, campaign: 0 }, { key: '2026-10-02', chat: 0, campaign: 0 }, { key: '2026-10-03', chat: 1, campaign: 3 },
    ]);
    expect(split.series.reduce((n, p) => n + p.chat + p.campaign, 0)).toBe(split.total);
    expect(whole.series).toEqual([]);
  });
});

describe('failureReportCsv', () => {
  const report = buildReport([
    { code: 131047, uncertain: false, chat: 3, campaign: 1 },
    { code: null, uncertain: false, chat: 1, campaign: 0 },
  ], null);

  it('writes machine ids and counts only, with a BOM and CRLF', () => {
    const csv = failureReportCsv(report);
    expect(csv.startsWith('﻿')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines[0]).toBe('code,group,reason,retry,chat,campaign,total');
    expect(lines[1]).toBe('"131047","window_closed","window_closed","after_customer_replies","3","1","4"');
    expect(lines[2]).toBe('"","unknown","no_code","never","1","0","1"');
    expect(lines[3]).toBe('');
    expect(csv.slice(1)).toMatch(/^[a-z0-9_,"\r\n]+$/);
  });

  it('neutralises formula cells', () => {
    const evil = { ...report, reasons: [{ ...report.reasons[0], group: '=HYPERLINK("x")' as never }] };
    expect(failureReportCsv(evil)).toContain(`"'=HYPERLINK(""x"")"`);
  });
});
