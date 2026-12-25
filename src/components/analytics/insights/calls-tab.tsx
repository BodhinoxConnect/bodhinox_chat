'use client';

/**
 * Analytics > Calls (v2.0-f, behind WHATSAPP_CALLING_ENABLED): WhatsApp calls in the range, how many
 * were answered, missed and returned, talk time and time to answer, over time, by day and hour, by
 * teammate and by number. Counts and durations only: never a phone number or a contact. Reached from
 * the Overview and by URL (the Analytics section has no room for a sixth tab).
 */

import { useEffect, useMemo, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';

import { DataTable, useDuration, useReport } from '@/components/analytics/shared';
import type { CallAgentRow, CallNumberRow, CallReport } from '@/lib/analytics/calls';
import { Block, PageGrid } from '../kit/block';
import { MetricStrip, type Metric } from '../kit/metric-strip';
import { GRID_MIN_DAYS } from '../kit/rules';
import { WeekHourGrid } from '../kit/week-hour-grid';
import { BarList, CHART_COLORS, Heatmap, Legend, XYChart } from './charts';
import { useAnalyticsFilters } from './context';
import { useBucketLabels, useDelta, useHourLabel } from './format';
import { Empty, MiniToggle, SortableTable, type Column } from './parts';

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
  const { rangeQuery, number, setNumber, numbers, compare, setShown, setNumbers } = useAnalyticsFilters();
  // Calls are WhatsApp only: the range and the number, whatever channel another tab picked.
  const query = number ? `${rangeQuery}${rangeQuery ? '&' : ''}number=${encodeURIComponent(number)}` : rangeQuery;
  const report = useReport<CallsResponse>('calls', query, true, true);
  const data = report.data;
  useEffect(() => {
    publishCallsResponse(data, setShown, setNumbers);
  }, [data, setShown, setNumbers]);
  return (
    <CallsView report={data?.calls ?? null} bucket={data?.range?.bucket ?? 'day'} days={data?.range?.days} loading={report.loading}
      refreshing={report.refreshing} error={report.error} onRetry={report.retry} agentsLocked={data?.agentsLocked ?? false}
      compare={compare} numberList={numbers} picked={number} onPickNumber={numbers.length > 1 ? setNumber : undefined} />
  );
}

/** The page body for a loaded (or loading) report. */
export function CallsView({ report: c, bucket, days = 0, loading, refreshing = false, error, onRetry, compare = true, initialShow = 'incoming',
  agentsLocked = false, numberList = [], picked = '', onPickNumber }: {
  report: CallReport | null;
  bucket: 'day' | 'week';
  /** Days in the period: from two weeks up, weekdays and hours are one grid. */
  days?: number;
  loading: boolean;
  refreshing?: boolean;
  error: boolean;
  onRetry: () => void;
  /** Show the change against the period before. */
  compare?: boolean;
  /** The grid's (or the hour and weekday cards') starting choice (Incoming or Missed). */
  initialShow?: Which;
  /** Hide the 'By teammate' card (a plan without advanced_reports). */
  agentsLocked?: boolean;
  /** The workspace's numbers in the header filter's order, so unnamed numbers get the same fallback name. */
  numberList?: NumberOption[];
  /** The number the header filters by, and how a row of 'By number' changes it. */
  picked?: string;
  onPickNumber?: (id: string) => void;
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
  const change = (key: 'incoming' | 'answered' | 'missed' | 'outgoing') =>
    compare && tot && prev ? delta(tot[key], prev[key], key === 'missed') : null;

  const stats: Metric[] = [
    { key: 'incoming', label: t('stats.incoming'), value: tot ? n(tot.incoming) : '–', delta: change('incoming') },
    { key: 'answered', label: t('stats.answered'), value: tot ? n(tot.answered) : '–', delta: change('answered') },
    { key: 'missed', label: t('stats.missed'), value: tot ? n(tot.missed) : '–', delta: change('missed') },
    { key: 'answerRate', label: t('stats.answerRate'), value: tot ? pct(tot.answerRate) : '–' },
    { key: 'outgoing', label: t('stats.outgoing'), value: tot ? n(tot.outgoing) : '–', delta: change('outgoing') },
    { key: 'talkTime', label: t('stats.talkTime'), value: tot ? duration(tot.talkSeconds) : '–' },
    {
      key: 'ringTime', label: t('stats.ringTime'), value: tot ? duration(tot.ringAvgSeconds) : '–',
      note: tot && tot.ringMedianSeconds != null ? t('stats.ringMedian', { value: duration(tot.ringMedianSeconds) }) : undefined,
    },
    {
      key: 'returned', label: t('stats.returned'), value: tot ? n(tot.missedReturned) : '–',
      note: tot ? t('stats.returnedOf', { count: tot.missed, shown: n(tot.missed) }) : undefined,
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
  const grid = days >= GRID_MIN_DAYS ? c?.byWeekHour?.[which] : undefined;
  // 1 January 2024 was a Monday: weekday names in the reader's locale, Monday first.
  // Short unless asked: the grid's heads have room for three letters only.
  const weekdayName = (i: number, long = false) => format.dateTime(new Date(Date.UTC(2024, 0, 1 + i)), { weekday: long ? 'long' : 'short', timeZone: 'UTC' });
  const weekdayTop = Math.max(1, ...weekdays);
  const state = { loading, refreshing, error, onRetry };
  const word = labels.word(bucket);

  return (
    <div className="space-y-7" data-support-area="analytics.calls">
      <MetricStrip items={stats} loading={loading} refreshing={refreshing} />
      <PageGrid>
        <Block picture title={t('trendTitle')} sub={t('trendSub')} height="h-[220px]" {...state}
          tools={series.length > 0 && !none && <Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}
          table={c && !none ? (
            <DataTable caption={t('trendTitle')} columns={[word, ...series.map((s) => s.name)]}
              rows={c.series.map((p) => [labels.long(p.key, bucket), n(p.incoming), n(p.answered), n(p.missed), n(p.outgoing)])} />
          ) : undefined}>
          {c && (none ? <Empty title={t('empty')} text={t('emptyHint')} /> : (
            <XYChart label={t('trendTitle')} labels={c.series.map((p) => labels.short(p.key, bucket))}
              long={c.series.map((p) => labels.long(p.key, bucket))} series={series.filter((s) => !hidden.has(s.key))}
              format={(v) => n(v ?? 0)} />
          ))}
        </Block>
        {/* While the first figures load the period is unknown: hold the grid's place, the usual case. */}
        {grid || loading ? (
          <Block picture title={t('gridTitle')} sub={which === 'missed' ? t('gridSubMissed') : t('gridSub')} tools={toggle} height="h-64" {...state}>
            {grid?.some((day) => day.some((v) => v > 0)) ? (
              <WeekHourGrid label={t('gridTitle')} values={grid} format={n} hourLabel={hourLabel} dayLabel={weekdayName}
                describe={(day, hour, count) => t('gridCell', { day, hour, count })} />
            ) : <Empty title={t('empty')} />}
          </Block>
        ) : (
          <>
            <Block picture span={6} title={t('hourTitle')} sub={which === 'missed' ? t('hourSubMissed') : t('hourSub')} tools={toggle} height="h-40" {...state}>
              {c && (hours.some((v) => v > 0) ? (
                <Heatmap values={hours} hourLabel={hourLabel}
                  describe={(h, v) => t('hourCell', { hour: hourLabel(h), count: v })} />
              ) : <Empty title={t('empty')} />)}
            </Block>
            <Block picture span={6} title={t('weekdayTitle')} height="h-40" {...state}>
              {c && (weekdays.some((v) => v > 0) ? (
                <BarList label={t('weekdayTitle')} max={weekdayTop} rows={weekdays.map((v, i) => ({
                  key: String(i), name: weekdayName(i, true), value: v, text: n(v), color: which === 'missed' ? CHART_COLORS.bad : undefined,
                }))} />
              ) : <Empty title={t('empty')} />)}
            </Block>
          </>
        )}
        {!agentsLocked && (
          <Block title={t('agentsTitle')} height="h-40" flush {...state}>
            {c && (c.agents.length ? <AgentsTable rows={c.agents} /> : <Empty title={t('agentsEmpty')} />)}
          </Block>
        )}
        <Block title={t('numbersTitle')} height="h-40" flush {...state}>
          {c && (c.numbers.length ? <NumbersTable rows={c.numbers} numberList={numberList} picked={picked} onPick={onPickNumber} />
            : <Empty title={t('numbersEmpty')} />)}
        </Block>
      </PageGrid>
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

function NumbersTable({ rows, numberList, picked, onPick }: {
  rows: CallNumberRow[]; numberList: NumberOption[]; picked: string; onPick?: (id: string) => void;
}) {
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
    {
      key: 'name', label: t('cols.number'), sort: (r) => r.name.toLowerCase(),
      // Pressing the filtered number again shows all of them.
      cell: (r) => (onPick ? (
        <button type="button" aria-label={t('onlyNumber', { number: r.name })} aria-pressed={picked === r.id} onClick={() => onPick(picked === r.id ? '' : r.id)}
          className="rounded-md text-start font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          {r.name}
        </button>
      ) : r.name),
    },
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
