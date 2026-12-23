'use client';

/**
 * Analytics > Calls (v2.0-f, behind WHATSAPP_CALLING_ENABLED): WhatsApp calls in the range, how many
 * were answered, missed and returned, talk time and time to answer, over time, by hour and weekday, by
 * teammate and by number. Counts and durations only: never a phone number or a contact. Reached from
 * the Overview and by URL (the Analytics section has no room for a sixth tab).
 */

import { useEffect, useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { useDuration, useReport } from '@/components/analytics/shared';
import type { CallAgentRow, CallNumberRow, CallReport } from '@/lib/analytics/calls';
import { BarList, CHART_COLORS, Heatmap, Legend, XYChart } from './charts';
import { useAnalyticsFilters } from './context';
import { useBucketLabels, useDelta, useHourLabel } from './format';
import { Empty, Grid, InsightCard, Loadable, MiniToggle, SortableTable, StatRow, type Column, type Stat } from './parts';

type RangeShown = { preset?: string; startDay: string; endDay: string; days: number; timezone: string; bucket?: 'day' | 'week' };

type NumberOption = { id: string; label: string | null; isDefault: boolean };

interface CallsResponse {
  range: RangeShown;
  previousRange: RangeShown;
  calls: CallReport;
  /** True on a plan without advanced_reports: the teammate breakdown is left out. */
  agentsLocked: boolean;
  /** The workspace's numbers, for the header's number filter. */
  numbers: NumberOption[];
}

type Which = 'incoming' | 'missed';

/** What a loaded report publishes to the shared filters: the ranges shown, and the number list (so the filter works when the page is opened directly). */
export function publishCallsResponse(data: CallsResponse | null | undefined,
  setShown: (shown: { range: RangeShown; previousRange: RangeShown }) => void, setNumbers: (numbers: NumberOption[]) => void) {
  if (!data) return;
  setShown({ range: data.range, previousRange: data.previousRange });
  if (data.numbers?.length) setNumbers(data.numbers);
}

export function CallsTab() {
  const { rangeQuery, number, numbers, setShown, setNumbers } = useAnalyticsFilters();
  // Calls are WhatsApp only: the range and the number, whatever channel another tab picked.
  const query = number ? `${rangeQuery}${rangeQuery ? '&' : ''}number=${encodeURIComponent(number)}` : rangeQuery;
  const report = useReport<CallsResponse>('calls', query);
  const data = report.data;
  useEffect(() => {
    publishCallsResponse(data, setShown, setNumbers);
  }, [data, setShown, setNumbers]);
  return (
    <CallsView report={data?.calls ?? null} bucket={data?.range?.bucket ?? 'day'} loading={report.loading}
      error={report.error} onRetry={report.retry} agentsLocked={data?.agentsLocked ?? false} numberList={numbers} />
  );
}

/** The page body for a loaded (or loading) report. */
export function CallsView({ report: c, bucket, loading, error, onRetry, initialShow = 'incoming', agentsLocked = false, numberList = [] }: {
  report: CallReport | null;
  bucket: 'day' | 'week';
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  /** The hour and weekday cards' starting choice (Incoming or Missed). */
  initialShow?: Which;
  /** Hide the 'By teammate' card (a plan without advanced_reports). */
  agentsLocked?: boolean;
  /** The workspace's numbers in the header filter's order, so unnamed numbers get the same fallback name. */
  numberList?: NumberOption[];
}) {
  const t = useTranslations('Analytics.calls');
  const format = useFormatter();
  const duration = useDuration();
  const delta = useDelta();
  const labels = useBucketLabels();
  const hourLabel = useHourLabel();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [which, setWhich] = useState<Which>(initialShow);
  const n = (v: number) => format.number(v);
  const pct = (v: number | null) => (v == null ? '–' : format.number(v, { style: 'percent', maximumFractionDigits: 0 }));
  const tot = c?.totals, prev = c?.previous;
  const none = !tot || tot.incoming + tot.outgoing === 0;

  const stats: Stat[] = [
    { label: t('stats.incoming'), value: tot ? n(tot.incoming) : '–', delta: tot && prev ? delta(tot.incoming, prev.incoming) : null },
    { label: t('stats.answered'), value: tot ? n(tot.answered) : '–', delta: tot && prev ? delta(tot.answered, prev.answered) : null },
    { label: t('stats.missed'), value: tot ? n(tot.missed) : '–', delta: tot && prev ? delta(tot.missed, prev.missed, true) : null },
    { label: t('stats.answerRate'), value: tot ? pct(tot.answerRate) : '–' },
    { label: t('stats.outgoing'), value: tot ? n(tot.outgoing) : '–', delta: tot && prev ? delta(tot.outgoing, prev.outgoing) : null },
    { label: t('stats.talkTime'), value: tot ? duration(tot.talkSeconds) : '–' },
    {
      label: t('stats.ringTime'), value: tot ? duration(tot.ringAvgSeconds) : '–',
      delta: tot && tot.ringMedianSeconds != null ? { text: t('stats.ringMedian', { value: duration(tot.ringMedianSeconds) }), tone: 'neutral' } : null,
    },
    {
      label: t('stats.returned'), value: tot ? n(tot.missedReturned) : '–',
      delta: tot ? { text: t('stats.returnedOf', { count: tot.missed, shown: n(tot.missed) }), tone: 'neutral' } : null,
    },
  ];

  const series = useMemo(() => c ? [
    { key: 'incoming', name: t('series.incoming'), color: CHART_COLORS.primary, area: true, values: c.series.map((p) => p.incoming) },
    { key: 'answered', name: t('series.answered'), color: CHART_COLORS.whatsapp, values: c.series.map((p) => p.answered) },
    { key: 'missed', name: t('series.missed'), color: CHART_COLORS.bad, values: c.series.map((p) => p.missed) },
    { key: 'outgoing', name: t('series.outgoing'), color: CHART_COLORS.secondary, dash: true, values: c.series.map((p) => p.outgoing) },
  ] : [], [c, t]);

  const toggle = (
    <MiniToggle label={t('toggle.label')} value={which} onChange={setWhich}
      options={[['incoming', t('toggle.incoming')], ['missed', t('toggle.missed')]]} />
  );
  const hours = c ? c.byHour[which] : [];
  const weekdays = c ? c.byWeekday[which] : [];
  // 1 January 2024 was a Monday: weekday names in the reader's locale, Monday first.
  const weekdayName = (i: number) => format.dateTime(new Date(Date.UTC(2024, 0, 1 + i)), { weekday: 'long', timeZone: 'UTC' });
  const weekdayTop = Math.max(1, ...weekdays);

  return (
    <div className="space-y-4" data-support-area="analytics.calls">
      <StatRow stats={stats} loading={loading} />
      <Grid>
        <InsightCard picture title={t('trendTitle')} sub={t('trendSub')}
          tools={series.length > 0 && !none && <Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}>
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-[220px]">
            {c && (none ? <Empty title={t('empty')} text={t('emptyHint')} /> : (
              <XYChart label={t('trendTitle')} labels={c.series.map((p) => labels.short(p.key, bucket))}
                long={c.series.map((p) => labels.long(p.key, bucket))} series={series.filter((s) => !hidden.has(s.key))}
                format={(v) => n(v ?? 0)} />
            ))}
          </Loadable>
        </InsightCard>
        <InsightCard picture span={6} title={t('hourTitle')} sub={which === 'missed' ? t('hourSubMissed') : t('hourSub')} tools={toggle}>
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
            {c && (hours.some((v) => v > 0) ? (
              <Heatmap values={hours} hourLabel={hourLabel}
                describe={(h, v) => t('hourCell', { hour: hourLabel(h), count: v })} />
            ) : <Empty title={t('empty')} />)}
          </Loadable>
        </InsightCard>
        <InsightCard picture span={6} title={t('weekdayTitle')}>
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
            {c && (weekdays.some((v) => v > 0) ? (
              <BarList label={t('weekdayTitle')} max={weekdayTop} rows={weekdays.map((v, i) => ({
                key: String(i), name: weekdayName(i), value: v, text: n(v), color: which === 'missed' ? CHART_COLORS.bad : undefined,
              }))} />
            ) : <Empty title={t('empty')} />)}
          </Loadable>
        </InsightCard>
        {!agentsLocked && (
          <InsightCard span={6} title={t('agentsTitle')}>
            <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
              {c && (c.agents.length ? <AgentsTable rows={c.agents} /> : <Empty title={t('agentsEmpty')} />)}
            </Loadable>
          </InsightCard>
        )}
        <InsightCard span={agentsLocked ? 12 : 6} title={t('numbersTitle')}>
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
            {c && (c.numbers.length ? <NumbersTable rows={c.numbers} numberList={numberList} /> : <Empty title={t('numbersEmpty')} />)}
          </Loadable>
        </InsightCard>
      </Grid>
      <p className="text-xs text-muted-foreground">{t('footnote')}</p>
    </div>
  );
}

function AgentsTable({ rows }: { rows: CallAgentRow[] }) {
  const t = useTranslations('Analytics.calls');
  const format = useFormatter();
  const duration = useDuration();
  const name = (r: CallAgentRow) => (r.userId === null ? t('unattributed') : r.name ?? t('unattributed'));
  const columns: Column<CallAgentRow>[] = [
    { key: 'name', label: t('cols.teammate'), sort: (r) => name(r).toLowerCase(), cell: (r) => name(r) },
    { key: 'answered', label: t('cols.answered'), numeric: true, sort: (r) => r.answered, cell: (r) => format.number(r.answered) },
    { key: 'talk', label: t('cols.talkTime'), numeric: true, sort: (r) => r.talkSeconds, cell: (r) => duration(r.talkSeconds) },
    { key: 'avg', label: t('cols.avgTalk'), numeric: true, sort: (r) => r.avgTalkSeconds ?? -1, cell: (r) => duration(r.avgTalkSeconds) },
  ];
  return <SortableTable caption={t('agentsTitle')} columns={columns} rows={rows} rowKey={(r) => r.userId ?? 'none'} initial={{ key: 'answered', dir: -1 }} />;
}

function NumbersTable({ rows, numberList }: { rows: CallNumberRow[]; numberList: NumberOption[] }) {
  const t = useTranslations('Analytics.calls');
  const tn = useTranslations('Analytics.numbers');
  const format = useFormatter();
  const duration = useDuration();
  // Same fallback as the header's number filter: the position in the workspace's number list.
  const labelled = rows.map((r, i) => {
    const at = numberList.findIndex((x) => x.id === r.id);
    return { ...r, name: r.label || tn('fallback', { n: (at >= 0 ? at : i) + 1 }) };
  });
  type Row = (typeof labelled)[number];
  const n = (v: number) => format.number(v);
  const columns: Column<Row>[] = [
    { key: 'name', label: t('cols.number'), sort: (r) => r.name.toLowerCase(), cell: (r) => r.name },
    { key: 'incoming', label: t('cols.incoming'), numeric: true, sort: (r) => r.incoming, cell: (r) => n(r.incoming) },
    { key: 'answered', label: t('cols.answered'), numeric: true, sort: (r) => r.answered, cell: (r) => n(r.answered) },
    { key: 'missed', label: t('cols.missed'), numeric: true, sort: (r) => r.missed, cell: (r) => n(r.missed) },
    {
      key: 'rate', label: t('cols.answerRate'), numeric: true, sort: (r) => r.answerRate ?? -1,
      cell: (r) => (r.answerRate == null ? '–' : format.number(r.answerRate, { style: 'percent', maximumFractionDigits: 0 })),
    },
    { key: 'outgoing', label: t('cols.outgoing'), numeric: true, sort: (r) => r.outgoing, cell: (r) => n(r.outgoing) },
    { key: 'talk', label: t('cols.talkTime'), numeric: true, sort: (r) => r.talkSeconds, cell: (r) => duration(r.talkSeconds) },
  ];
  return <SortableTable caption={t('numbersTitle')} columns={columns} rows={labelled} rowKey={(r) => r.id} initial={{ key: 'incoming', dir: -1 }} />;
}
