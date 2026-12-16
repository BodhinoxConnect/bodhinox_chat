// Call reports (v2.0-f): the pure helpers, and every query's bindings and columns through a recording tx.
import { beforeEach, describe, expect, it } from 'vitest';

import {
  answerRate, callNumberAccessSql, callReport, callSummaryRows, callTotals, fillSeries, missedReturnedSql, MISSED_RETURN_WINDOW_MINUTES,
} from './calls';
import { previousRange } from './http';
import { AnalyticsInputError } from './queries';
import { parseRange } from './range';

const A = '11111111-1111-4111-8111-111111111111';
const N = '44444444-4444-4444-8444-444444444444';
const calls: { sql: string; values: unknown[] }[] = [];
let jitOff = 0;
const tx = {
  $queryRaw: async (query: { sql: string; values: unknown[] }) => {
    // Each query function first turns JIT off for its transaction; the report queries are recorded.
    if (query.sql.includes("set_config('jit', 'off', true)")) jitOff += 1;
    else calls.push({ sql: query.sql, values: query.values });
    return [];
  },
};
const range = parseRange({ from: '2026-10-01', to: '2026-10-07' }, 'Asia/Kolkata', new Date('2026-11-03T00:00:00Z'));
const prev = previousRange(range);

beforeEach(() => {
  calls.length = 0;
  jitOff = 0;
});

describe('answerRate', () => {
  it('is null without answered, missed or rejected calls, and counts rejected calls in the denominator', () => {
    expect(answerRate(0, 0, 0)).toBeNull();
    expect(answerRate(3, 1, 0)).toBe(0.75);
    expect(answerRate(2, 1, 1)).toBe(0.5);
    expect(answerRate(0, 2, 0)).toBe(0);
  });
});

describe('fillSeries', () => {
  it('zero-fills every day in order', () => {
    const out = fillSeries([{ key: '2026-10-03', incoming: 2, answered: 1, missed: 1, outgoing: 0 }],
      { startDay: '2026-10-01', endDay: '2026-10-04', bucket: 'day' });
    expect(out.map((p) => p.key)).toEqual(['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04']);
    expect(out[2]).toMatchObject({ incoming: 2, missed: 1 });
    expect(out[0]).toEqual({ key: '2026-10-01', incoming: 0, answered: 0, missed: 0, outgoing: 0 });
  });

  it('zero-fills Monday week keys', () => {
    // 2026-10-01 is a Thursday: its week starts on Monday 2026-09-28.
    const out = fillSeries([{ key: '2026-10-05', incoming: 1, answered: 1, missed: 0, outgoing: 0 }],
      { startDay: '2026-10-01', endDay: '2026-10-20', bucket: 'week' });
    expect(out.map((p) => p.key)).toEqual(['2026-09-28', '2026-10-05', '2026-10-12', '2026-10-19']);
    expect(out[1].incoming).toBe(1);
  });
});

describe('SQL fragments', () => {
  it('refuse a bad alias', () => {
    expect(() => callNumberAccessSql('c; DROP TABLE x')).toThrow();
    expect(() => missedReturnedSql('1c')).toThrow();
    expect(callNumberAccessSql('c')).toContain('member_channel_grants g');
    expect(callNumberAccessSql('c')).toContain("NOT IN ('agent','viewer')");
  });

  it('returns a missed call only by an outbound call on the same contact and number within the window', () => {
    const sql = missedReturnedSql('m');
    expect(MISSED_RETURN_WINDOW_MINUTES).toBe(60);
    expect(sql).toContain("m.status = 'missed'");
    expect(sql).toContain('rc.contact_id = m.contact_id');
    expect(sql).toContain('rc.whatsapp_config_id = m.whatsapp_config_id');
    expect(sql).toContain("rc.direction = 'outbound'");
    expect(sql).toContain("interval '60 minutes'");
    // v2.0-c: a refused or unclear dial never reached the customer.
    expect(sql).toContain("NOT (rc.status IN ('failed', 'unknown') AND rc.ended_by IS NULL)");
  });
});

const FORBIDDEN = /meta_call_id|sdp_|\.phone|contacts\.name|content_text|media_url|caption|conversation_id/;

describe('queries', () => {
  it('callReport binds the workspace, both ranges and the time zone, and selects no identifying column', async () => {
    const report = await callReport(tx as never, A, range, prev);
    expect(calls).toHaveLength(3);
    expect(jitOff).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.values).toContain(A);
      expect(c.values).toContain('Asia/Kolkata');
      expect(c.sql).toMatch(/c\.account_id=\?::uuid/);
      expect(c.sql).toContain('AS MATERIALIZED');
      expect(c.sql).not.toMatch(FORBIDDEN);
      expect(c.values).not.toContain(N);
    }
    expect(calls[0].values).toEqual(expect.arrayContaining([range.from.toISOString(), range.to.toISOString()]));
    expect(calls[1].values).toEqual(expect.arrayContaining([prev.from.toISOString(), prev.to.toISOString()]));
    expect(calls[2].values).toEqual(expect.arrayContaining([range.from.toISOString(), range.to.toISOString(), 'day']));
    // Empty results are zeros, full series and fixed slots.
    expect(report.totals).toMatchObject({ incoming: 0, answerRate: null, avgTalkSeconds: null, missedReturned: 0 });
    expect(report.series).toHaveLength(7);
    expect(report.byHour.incoming).toHaveLength(24);
    expect(report.byWeekday.missed).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(report.agents).toEqual([]);
    expect(report.numbers).toEqual([]);
  });

  it('binds the number filter only when given, and refuses a number that is not a UUID', async () => {
    await callTotals(tx as never, A, range, { whatsappConfigId: N });
    expect(calls[0].values).toContain(N);
    expect(calls[0].sql).toMatch(/c\.whatsapp_config_id=\?::uuid/);
    calls.length = 0;
    await callTotals(tx as never, A, range, {});
    expect(calls[0].sql).not.toMatch(/c\.whatsapp_config_id=\?::uuid/);
    await expect(callReport(tx as never, A, range, prev, { whatsappConfigId: 'not-a-uuid' })).rejects.toBeInstanceOf(AnalyticsInputError);
    await expect(callTotals(tx as never, A, range, { whatsappConfigId: "x' OR 1=1" })).rejects.toBeInstanceOf(AnalyticsInputError);
  });

  it('callSummaryRows binds the workspace, range, time zone and row cap, and selects no identifying column', async () => {
    await callSummaryRows(tx as never, A, range, 100_001);
    expect(calls).toHaveLength(1);
    expect(jitOff).toBe(1);
    const [c] = calls;
    expect(c.values).toEqual(expect.arrayContaining([A, range.from.toISOString(), range.to.toISOString(), 'Asia/Kolkata', 100_001]));
    expect(c.sql).toMatch(/LIMIT \?/);
    expect(c.sql).not.toMatch(FORBIDDEN);
  });
});
