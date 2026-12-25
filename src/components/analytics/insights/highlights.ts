import type { OverviewReport } from '@/components/analytics/overview-section';
import { MIN_FINDING } from '@/components/analytics/kit/rules';
import type { TrendReport } from '@/lib/analytics/insights';
import type { ReplyMeasure } from '@/lib/analytics/reply-time-config';

export type Highlight =
  | { key: 'faster' | 'slower' | 'up' | 'down'; share: number }
  | { key: 'unanswered'; count: number }
  | { key: 'busiestDay'; day: string; count: number }
  | { key: 'channelLead'; channel: string; share: number };

/** A change worth a sentence: 10% or more. */
const MIN_CHANGE = 0.1;

/** What the period's figures say in at most three plain sentences. Small samples say nothing. First replies are compared in `measure`. */
export function buildHighlights({ overview, trend, compare, measure }: { overview: OverviewReport; trend: TrendReport; compare: boolean; measure: ReplyMeasure }): Highlight[] {
  const { current: now, previous: before } = overview;
  const out: Highlight[] = [];
  const change = (a: number | null, b: number | null) => (a == null || !b ? 0 : (a - b) / b);
  if (compare) {
    const replies = ({ firstResponse: r }: typeof now) => (measure === 'open' ? { median: r.openMedianSeconds, count: r.openCount } : { median: r.medianSeconds, count: r.count });
    const reply = change(replies(now).median, replies(before).median);
    if (Math.min(replies(now).count, replies(before).count) >= MIN_FINDING && Math.abs(reply) >= MIN_CHANGE)
      out.push({ key: reply < 0 ? 'faster' : 'slower', share: Math.abs(reply) });
    const started = change(now.started.total, before.started.total);
    if (Math.min(now.started.total, before.started.total) >= MIN_FINDING && Math.abs(started) >= MIN_CHANGE)
      out.push({ key: started > 0 ? 'up' : 'down', share: Math.abs(started) });
  }
  if (now.firstResponse.unanswered > 0) out.push({ key: 'unanswered', count: now.firstResponse.unanswered });
  const total = trend.totals.newC;
  if (total >= MIN_FINDING) {
    if (trend.bucket === 'day' && trend.points.length > 1) {
      const top = trend.points.reduce((a, b) => (b.newC > a.newC ? b : a));
      out.push({ key: 'busiestDay', day: top.key, count: top.newC });
    }
    const channels = trend.channels.filter((c) => c.newC > 0).sort((a, b) => b.newC - a.newC);
    if (channels.length > 1) out.push({ key: 'channelLead', channel: channels[0].key, share: channels[0].newC / total });
  }
  return out.slice(0, 3);
}
