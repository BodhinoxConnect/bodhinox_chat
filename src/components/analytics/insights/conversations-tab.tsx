'use client';

/**
 * Analytics > Conversations: how fast customers get a reply and how chats end.
 * Reply times (or new and resolved chats) over time, how replies and resolutions
 * spread, the days and hours when replies are slow, how chats started, channels,
 * labels, and a sortable breakdown by hour, day or week with CSV export. The live
 * queue follows.
 */

import { useState } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Block, PageGrid } from '@/components/analytics/kit/block';
import { MetricStrip } from '@/components/analytics/kit/metric-strip';
import { GRID_MIN_DAYS, MIN_FINDING } from '@/components/analytics/kit/rules';
import { ShareBar } from '@/components/analytics/kit/share-bar';
import { WeekHourGrid } from '@/components/analytics/kit/week-hour-grid';
import type { OverviewReport } from '@/components/analytics/overview-section';
import { useDuration } from '@/components/analytics/shared';
import { Button } from '@/components/ui/button';
import type { GroupRow } from '@/lib/analytics/insights';
import { BucketSheet } from './bucket-sheet';
import { BarList, CHART_COLORS, Legend, XYChart, type ChannelKey, type Series, ColorKey } from './charts';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { useAxisDuration, useBucketLabels, useDayLabel, useDelta, useHourLabel, usePercent } from './format';
import { useConversationReports } from './overview-tab';
import { Empty, MiniToggle, SortableTable, type Column } from './parts';
import { PointSheet, type ChartPoint } from './point-sheet';
import { ReplyMeasureControl } from './reply-measure';
import { LiveOperations } from './workspace-widgets';

const LABEL_COLORS: Record<string, string> = {
  gray: '#8e8e93', red: '#ff453a', orange: '#ff9f0a', amber: '#f5a524', green: '#30d158', teal: '#40c8e0',
  blue: '#0a84ff', violet: '#bf5af2', pink: '#ff375f',
};
/** Current states; each opens the Inbox filtered to it. */
const STATES = ['bot', 'requesting', 'assigned', 'resolved'] as const;
/** Who started the chat, strongest shade first. */
const SOURCES = [['inbound', 100], ['business', 70], ['campaignReply', 45], ['ad', 25]] as const;

export function ConversationsTab() {
  const t = useTranslations('Analytics.insights.conversations');
  const ts = useTranslations('Analytics.overview');
  const ta = useTranslations('Analytics');
  const te = useTranslations('Analytics.insights.empty');
  const to = useTranslations('Analytics.insights.overview');
  const tc = useTranslations('Analytics.channel');
  const format = useFormatter();
  const duration = useDuration();
  const axisDuration = useAxisDuration();
  const percent = usePercent();
  const delta = useDelta();
  const labels = useBucketLabels();
  const tm = useTranslations('Analytics.insights.replyMeasure');
  const { channel, compare, measure, measuring } = useAnalyticsFilters();
  const open = measure === 'open';
  const named = (name: string) => (open ? tm('named', { name }) : name);
  const dayLabel = useDayLabel();
  const hourLabel = useHourLabel();
  const { overview, trends } = useConversationReports();
  const [mode, setMode] = useState<'times' | 'counts'>('times');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<number | null>(null);
  const [point, setPoint] = useState<(ChartPoint & { expected?: number }) | null>(null);
  const o = overview.data, tr = trends.data;
  const n = (v: number | null) => format.number(v ?? 0);
  const change = (now: number | null, before: number | null, lowerIsBetter = false) => (compare ? delta(now, before, lowerIsBetter) : null);
  const bucket = tr?.trend.bucket ?? 'day';
  const points = tr?.trend.points ?? [];
  const totals = tr?.trend.totals;
  const started = totals?.newC ?? 0, closed = totals?.closed ?? 0, replies = totals?.frtCount ?? 0;
  const sla = tr?.trend.sla;
  // No conversations started in the period: the charts and the table show one plain empty state each.
  const quiet = !!tr && started === 0;
  const empty = <Empty title={te('title')} text={te('text')} />;
  const trendState = { loading: trends.loading, refreshing: trends.refreshing, error: trends.error, onRetry: trends.retry };

  const first = (r: OverviewReport['current'] | undefined) => {
    const f = r?.firstResponse;
    return { median: (open ? f?.openMedianSeconds : f?.medianSeconds) ?? null, p90: (open ? f?.openP90Seconds : f?.p90Seconds) ?? null };
  };
  const now = first(o?.current), before = first(o?.previous);

  const stats = [
    { key: 'first', label: named(t('stats.firstResponse')), value: o ? duration(now.median) : '–', delta: o && change(now.median, before.median, true) },
    { key: 'slowest', label: named(t('stats.slowest')), value: o ? duration(now.p90) : '–', delta: o && change(now.p90, before.p90, true) },
    { key: 'target', label: t('stats.withinTarget'), value: sla?.minutes && replies >= MIN_FINDING ? percent(sla.within, replies) : '–', note: sla ? (sla.minutes ? t('stats.target', { minutes: sla.minutes }) : t('stats.noTarget')) : undefined },
    { key: 'unanswered', label: t('stats.unanswered'), value: o ? n(o.current.firstResponse.unanswered) : '–' },
    { key: 'resolution', label: t('stats.resolution'), value: o ? duration(o.current.resolution.medianSeconds) : '–', delta: o && change(o.current.resolution.medianSeconds, o.previous.resolution.medianSeconds, true) },
    { key: 'rate', label: t('stats.rate'), value: totals ? percent(closed, started) : '–' },
  ];

  const earlier = compare ? tr?.previousTrend?.points : undefined;
  const lines: Series[] = mode === 'times' ? [
    { key: 'median', name: t('median'), color: CHART_COLORS.primary, area: true, values: points.map((p) => (open ? p.frtOpenMedian : p.frtMedian)) },
    { key: 'p90', name: t('stats.slowest'), color: CHART_COLORS.secondary, values: points.map((p) => (open ? p.frtOpenP90 : p.frtP90)) },
  ] : [
    { key: 'newC', name: t('cols.new'), color: CHART_COLORS.primary, area: true, values: points.map((p) => p.newC) },
    { key: 'resolved', name: t('cols.resolved'), color: CHART_COLORS.secondary, values: points.map((p) => p.resolved) },
  ];
  const shownLines = lines.filter((s) => !hidden.has(s.key));
  const earlierMedian = compare && mode === 'times' && !hidden.has('median') ? before.median : null;
  const week = tr && tr.range.days >= GRID_MIN_DAYS ? tr.trend.weekHours : undefined;
  const perChannel = (tr?.trend.channels ?? []).filter((c) => !channel || c.key === channel);
  const labelRows = (tr?.trend.labels ?? []).filter((l) => l.newC > 0).sort((a, b) => b.newC - a.newC).map((l) => ({
    key: l.id, name: l.id === 'none' ? t('noLabel') : l.name, value: l.newC, text: n(l.newC), share: percent(l.newC, started),
    color: l.id === 'none' ? CHART_COLORS.secondary : LABEL_COLORS[l.color ?? ''] ?? CHART_COLORS.primary,
    onClick: () => setPoint({ metric: 'new', group: 'label', key: l.id, title: l.id === 'none' ? t('noLabel') : l.name, expected: l.newC }),
  }));

  type Row = GroupRow & { label: string; index: number };
  const rows: Row[] = points.map((p, index) => ({ ...p, index, label: labels.long(p.key, bucket) }));
  const word = labels.word(bucket);
  const breakdown = t('breakdownTitle', { bucket: word.toLowerCase() });
  const columns: Column<Row>[] = [
    { key: 'index', label: word, sort: (r) => r.index, cell: (r) => (
      <button type="button" onClick={(e) => { e.stopPropagation(); setPicked(r.index); }}
        className="rounded text-start outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">{r.label}</button>
    ) },
    { key: 'newC', label: t('cols.new'), numeric: true, sort: (r) => r.newC, cell: (r) => n(r.newC) },
    { key: 'resolved', label: t('cols.resolved'), numeric: true, sort: (r) => r.resolved, cell: (r) => n(r.resolved) },
    { key: 'frt', label: t('cols.firstResponse'), numeric: true, sort: (r) => r.frtMedian ?? -1, cell: (r) => duration(r.frtMedian) },
    ...(measuring ? [{ key: 'frtOpen', label: tm('column'), numeric: true, sort: (r: Row) => r.frtOpenMedian ?? -1, cell: (r: Row) => duration(r.frtOpenMedian) }] : []),
    { key: 'res', label: t('cols.resolution'), numeric: true, sort: (r) => r.resMedian ?? -1, cell: (r) => duration(r.resMedian) },
    { key: 'failed', label: t('cols.failed'), numeric: true, sort: (r) => r.failed, cell: (r) => n(r.failed) },
  ];
  // A channel's bars open its new chats, or its resolved ones when it has no new chat.
  const openChannel = (index: number) => {
    const c = perChannel[index];
    const metric = c?.newC ? 'new' : 'resolved';
    const expected = metric === 'new' ? c?.newC : c?.resolved;
    if (expected) setPoint({ metric, group: 'channel', key: c.key, title: `${tc(c.key as ChannelKey)} · ${t(`cols.${metric}`)}`, expected });
  };
  const exportRows = () => downloadCsv(`${t('fileName')} ${o?.range.startDay ?? ''} ${o?.range.endDay ?? ''}`,
    [word, t('cols.new'), t('cols.resolved'), t('cols.firstResponseSeconds'), ...(measuring ? [tm('seconds')] : []), t('cols.resolutionSeconds'), t('cols.failed')],
    rows.map((r) => [r.label, r.newC, r.resolved, r.frtMedian ?? '', ...(measuring ? [r.frtOpenMedian ?? ''] : []), r.resMedian ?? '', r.failed]));

  return (
    <div className="space-y-7" data-support-area="analytics.conversations">
      <ReplyMeasureControl />
      <MetricStrip items={stats} loading={overview.loading} refreshing={overview.refreshing} error={overview.error} onRetry={overview.retry} />
      <PageGrid>
        <Block picture title={mode === 'times' ? named(t('responseTitle')) : to('trendTitle')} sub={mode === 'times' ? t('responseSub') : to('trendSub', { bucket: word.toLowerCase() })} height="h-[220px]" {...trendState}
          tools={!quiet && (
            <>
              <Legend series={lines} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />
              <MiniToggle label={t('heroMode')} value={mode} onChange={(next) => { setMode(next); setHidden(new Set()); }} options={[['times', t('heroTimes')], ['counts', t('heroCounts')]]} />
            </>
          )}>
          {quiet ? empty : tr && (
            <XYChart label={mode === 'times' ? named(t('responseTitle')) : to('trendTitle')} labels={points.map((p) => labels.short(p.key, bucket))} long={points.map((p) => labels.long(p.key, bucket))}
              series={shownLines} durations={mode === 'times'} format={mode === 'times' ? duration : n} axisFormat={mode === 'times' ? axisDuration : undefined}
              previous={mode === 'counts' && earlier ? { newC: earlier.map((p) => (p.key ? p.newC : null)), resolved: earlier.map((p) => (p.key ? p.resolved : null)) } : undefined}
              reference={earlierMedian == null ? null : { value: earlierMedian, label: to('previousMedian', { value: duration(earlierMedian) }) }}
              onPick={setPicked} />
          )}
        </Block>
        <Block picture span={6} title={replies >= MIN_FINDING ? t('frtFinding', { value: duration(totals?.frtMedian) }) : t('frtTitle')} sub={t('frtSub')} height="h-[200px]" {...trendState}>
          {tr && !replies ? empty : tr && (
            <XYChart type="bars" height={200} label={t('frtTitle')} format={n}
              labels={[t('frt.under1m'), t('frt.1to5m'), t('frt.5to15m'), t('frt.15to60m'), t('frt.1to4h'), t('frt.over4h')]}
              series={[{ key: 'n', name: t('conversations'), color: CHART_COLORS.primary, values: tr.trend.firstReplySpread }]} />
          )}
        </Block>
        <Block picture span={6} title={t('spreadTitle')} sub={t('spreadSub')} height="h-[200px]" {...trendState}>
          {quiet ? empty : tr && (
            <XYChart type="bars" height={200} label={t('spreadTitle')} format={n}
              labels={[t('spread.under1h'), t('spread.1to4h'), t('spread.4to12h'), t('spread.12to24h'), t('spread.overDay')]}
              series={[{ key: 'n', name: t('conversations'), color: CHART_COLORS.primary, values: tr.trend.resolutionSpread }]} />
          )}
        </Block>
        <Block picture title={t('slowTitle')} sub={t('slowSub')} height="h-[272px]" {...trendState}>
          {tr && !week ? <p className="py-3 text-sm text-muted-foreground">{t('slowNeedsDays')}</p> : !replies ? empty : week && (
            <WeekHourGrid label={t('slowTitle')} values={week.frtMedian} counts={week.frtCount} format={duration} dayLabel={dayLabel} hourLabel={hourLabel} />
          )}
        </Block>
        <Block picture span={6} title={t('startedTitle')} sub={t('openSub')} height="h-40" loading={overview.loading} refreshing={overview.refreshing} error={overview.error} onRetry={overview.retry}>
          {o && !o.current.started.total ? empty : o && (
            <ShareBar label={t('startedTitle')} format={n} parts={SOURCES.map(([key, strength]) => ({
              key, name: ts(`source.${key}`), value: o.current.started[key], color: `color-mix(in srgb, var(--primary) ${strength}%, var(--grouped-surface))`,
            }))} />
          )}
        </Block>
        <Block picture span={6} title={t('openTitle')} sub={t('openSub')} height="h-40" {...trendState}>
          {quiet ? empty : (
            <ShareBar label={t('openTitle')} format={n} parts={[
              { key: 'closed', name: t('closed'), value: closed, color: CHART_COLORS.primary },
              { key: 'open', name: t('open'), value: Math.max(0, started - closed), color: CHART_COLORS.secondary },
            ]} />
          )}
        </Block>
        <Block picture span={6} title={t('channelTitle')} sub={t('channelSub')} height="h-[200px]" {...trendState}
          tools={!quiet && <ColorKey items={[[t('cols.new'), CHART_COLORS.primary], [t('cols.resolved'), CHART_COLORS.secondary]]} />}>
          {quiet ? empty : tr && (
            <XYChart type="bars" height={200} label={t('channelTitle')} labels={perChannel.map((c) => tc(c.key as ChannelKey))} format={n} onPick={openChannel}
              series={[
                { key: 'new', name: t('cols.new'), color: CHART_COLORS.primary, values: perChannel.map((c) => c.newC) },
                { key: 'resolved', name: t('cols.resolved'), color: CHART_COLORS.secondary, values: perChannel.map((c) => c.resolved) },
              ]} />
          )}
        </Block>
        <Block picture span={6} title={t('labelTitle')} sub={t('labelSub')} height="h-[200px]" {...trendState}>
          {quiet || !labelRows.length ? empty : <BarList label={t('labelTitle')} rows={labelRows} limit={6} />}
        </Block>
        <Block title={t('stateTitle')} sub={t('stateSub')} height="h-32" loading={overview.loading} refreshing={overview.refreshing} error={overview.error} onRetry={overview.retry}>
          {o && (
            <BarList label={t('stateTitle')} rows={STATES.map((key) => ({
              key, name: ts(`state.${key}`), value: o.current.byLifecycle[key], text: n(o.current.byLifecycle[key]),
              href: `/inbox?filter=lifecycle-${key}`, action: ta('openRecords', { name: ts(`state.${key}`) }),
            }))} />
          )}
        </Block>
        <Block title={breakdown} sub={t('breakdownSub')} flush={!quiet && !trends.loading && !trends.error} {...trendState}
          tools={<Button size="sm" variant="outline" onClick={exportRows} disabled={!rows.length}><Download aria-hidden />{t('exportCsv')}</Button>}>
          {quiet ? empty : (
            <SortableTable caption={breakdown} columns={columns} rows={rows} rowKey={(r) => r.key} onRow={(r) => setPicked(r.index)}
              initial={{ key: 'index', dir: 1 }} limit={all ? undefined : 10} />
          )}
          {!quiet && rows.length > 10 && (
            <div className="flex justify-center border-t border-separator p-2">
              <Button size="sm" variant="ghost" onClick={() => setAll((v) => !v)} aria-expanded={all}>
                {all ? t('showFewer') : t('showAll', { count: rows.length })}
              </Button>
            </div>
          )}
        </Block>
      </PageGrid>
      <LiveOperations />
      <BucketSheet row={picked == null ? null : points[picked] ?? null} label={picked == null ? '' : rows[picked]?.label ?? ''} bucket={bucket}
        before={picked != null && earlier?.[picked]?.key ? earlier[picked] : null} onClose={() => setPicked(null)} />
      <PointSheet point={point} onClose={() => setPoint(null)} />
    </div>
  );
}
