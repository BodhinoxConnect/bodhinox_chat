import { describe, expect, it } from 'vitest';

import type { OverviewReport } from '@/components/analytics/overview-section';
import type { TrendReport } from '@/lib/analytics/insights';
import { buildHighlights } from './highlights';

const stats = (count: number, reply: number, started: number, unanswered = 0) => ({
  started: { total: started, inbound: started, business: 0, campaignReply: 0, ad: 0 },
  byLifecycle: { bot: 0, requesting: 0, assigned: 0, resolved: 0 },
  firstResponse: { count, unanswered, medianSeconds: reply, p90Seconds: reply },
  resolution: { resolved: 0, count: 0, medianSeconds: null, p90Seconds: null },
});
const overview = (now: ReturnType<typeof stats>, before: ReturnType<typeof stats>) => ({ current: now, previous: before }) as unknown as OverviewReport;
const trend = (newC: number[], channels: { key: string; newC: number }[] = []) => ({
  bucket: 'day', points: newC.map((n, i) => ({ key: `2026-12-0${i + 1}`, newC: n })), channels,
  totals: { newC: newC.reduce((a, b) => a + b, 0) },
}) as unknown as TrendReport;
const keys = (...args: Parameters<typeof buildHighlights>) => buildHighlights(...args).map((h) => h.key);

describe('what changed', () => {
  it('needs 20 replies in both periods and a change of 10%', () => {
    expect(keys({ overview: overview(stats(20, 90, 0), stats(20, 100, 0)), trend: trend([0]), compare: true, measure: 'clock' })).toEqual(['faster']);
    expect(keys({ overview: overview(stats(20, 120, 0), stats(20, 100, 0)), trend: trend([0]), compare: true, measure: 'clock' })).toEqual(['slower']);
    expect(keys({ overview: overview(stats(19, 50, 0), stats(20, 100, 0)), trend: trend([0]), compare: true, measure: 'clock' })).toEqual([]);
    expect(keys({ overview: overview(stats(20, 91, 0), stats(20, 100, 0)), trend: trend([0]), compare: true, measure: 'clock' })).toEqual([]);
  });

  it('compares business hours when those are chosen', () => {
    const open = (seconds: number, openCount = 20) => {
      const s = stats(20, 100, 0);
      return { ...s, firstResponse: { ...s.firstResponse, openCount, openMedianSeconds: seconds } };
    };
    const args = { overview: overview(open(50), open(100)), trend: trend([0]), compare: true };
    expect(keys({ ...args, measure: 'open' })).toEqual(['faster']);
    expect(keys({ ...args, measure: 'clock' })).toEqual([]);
    expect(keys({ ...args, overview: overview(open(50, 19), open(100)), measure: 'open' })).toEqual([]);
  });

  it('makes no comparison when the switch is off', () => {
    expect(keys({ overview: overview(stats(50, 50, 80), stats(50, 100, 40)), trend: trend([0]), compare: false, measure: 'clock' })).toEqual([]);
  });

  it('names the busiest day and the leading channel from 20 conversations, three lines at most', () => {
    const channels = [{ key: 'instagram', newC: 5 }, { key: 'whatsapp', newC: 15 }];
    expect(buildHighlights({ overview: overview(stats(0, 0, 20), stats(0, 0, 0)), trend: trend([5, 15], channels), compare: true, measure: 'clock' }))
      .toEqual([{ key: 'busiestDay', day: '2026-12-02', count: 15 }, { key: 'channelLead', channel: 'whatsapp', share: 0.75 }]);
    expect(keys({ overview: overview(stats(0, 0, 19), stats(0, 0, 0)), trend: trend([4, 15], channels), compare: true, measure: 'clock' })).toEqual([]);
    expect(keys({ overview: overview(stats(20, 50, 20, 2), stats(20, 100, 40)), trend: trend([5, 15], channels), compare: true, measure: 'clock' }))
      .toEqual(['faster', 'down', 'unanswered']);
  });
});
