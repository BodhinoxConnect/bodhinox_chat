'use client';

/**
 * Analytics > Overview: four headline figures (the picked one is the chart), what
 * changed against the period before, what needs attention now, the channels (pick
 * one to filter every tab) and the busiest times. "More metrics" adds messages and
 * today's tiles. Pipeline and activity are live; sales, Khaga AI and AI insights
 * follow for members who can see them.
 */

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronRight, Clock, Inbox, Lock, Workflow, UserRound } from 'lucide-react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { useAreaAccess } from '@/hooks/use-area';
import { useFeature } from '@/hooks/use-feature';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import type { AttentionCounts, GroupRow, TrendReport } from '@/lib/analytics/insights';
import type { AiStats } from '@/lib/analytics/queries';
import type { AiCostEstimate } from '@/lib/analytics/ai-cost';
import { AiSection } from '@/components/analytics/ai-section';
import { AiInsightsPanel } from '@/components/analytics/ai-insights';
import { CommerceCard } from '@/components/analytics/commerce-card';
import { Block, PageGrid } from '@/components/analytics/kit/block';
import { MetricStrip } from '@/components/analytics/kit/metric-strip';
import { GRID_MIN_DAYS, MIN_FINDING } from '@/components/analytics/kit/rules';
import { ShareBar } from '@/components/analytics/kit/share-bar';
import { WeekHourGrid } from '@/components/analytics/kit/week-hour-grid';
import type { OverviewReport } from '@/components/analytics/overview-section';
import { WebchatTile } from '@/components/analytics/webchat/webchat-tile';
import { DataTable, useDuration, useReport } from '@/components/analytics/shared';
import { cn } from '@/lib/utils';
import { BucketSheet } from './bucket-sheet';
import { CHART_COLORS, Heatmap, XYChart, type ChannelKey } from './charts';
import { useAnalyticsFilters } from './context';
import { useAxisDuration, useBucketLabels, useDayLabel, useDelta, useHourLabel, usePercent } from './format';
import { buildHighlights, type Highlight } from './highlights';
import { OutlookBlock } from './outlook-block';
import { Empty, MiniToggle } from './parts';
import { LiveHead, MoreMetrics, PipelineAndActivity } from './workspace-widgets';

export interface TrendsResponse {
  range: { startDay: string; endDay: string; days: number; timezone: string };
  previousRange: { startDay: string; endDay: string };
  trend: TrendReport;
  previousMessages: { msgs: number; failed: number };
  previousTrend?: { points: { key: string; newC: number; resolved: number }[] };
}

/** Loads the overview and trend reports and publishes the shown range and number list to the header. */
export function useConversationReports() {
  const { query, setShown, setNumbers } = useAnalyticsFilters();
  const overview = useReport<OverviewReport>('overview', query, true, true);
  const trends = useReport<TrendsResponse>('trends', query, true, true);
  const data = overview.data;
  useEffect(() => {
    if (data) {
      setShown({ range: data.range, previousRange: data.previousRange });
      if (data.numbers.length) setNumbers(data.numbers);
    }
  }, [data, setShown, setNumbers]);
  return { overview, trends };
}

/** The headline figure the main chart shows, and where it lives in a trend point. */
const HERO = { new: 'newC', resolved: 'resolved', firstResponse: 'frtMedian', resolution: 'resMedian' } as const satisfies Record<string, keyof GroupRow>;
type Hero = keyof typeof HERO;

const LINK = 'rounded-md text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50';

export function OverviewTab() {
  const t = useTranslations('Analytics.insights.overview');
  const te = useTranslations('Analytics.insights.empty');
  const tb = useTranslations('Analytics.kit.chart');
  const failedLabel = useTranslations('Analytics.insights.conversations')('cols.failed');
  const tc = useTranslations('Analytics.channel');
  const tm = useTranslations('Analytics.insights.replyMeasure');
  const format = useFormatter();
  const duration = useDuration();
  const axisDuration = useAxisDuration();
  const delta = useDelta();
  const hourLabel = useHourLabel();
  const dayLabel = useDayLabel();
  const labels = useBucketLabels();
  const { accountRole } = useAuth();
  const { channel, setChannel, query, range, rangeQuery, compare, measure } = useAnalyticsFilters();
  const { overview, trends } = useConversationReports();
  const attention = useReport<{ attention: AttentionCounts; failureReport?: boolean; callReport?: boolean; webchatReport?: boolean; messageLog?: boolean }>('attention', query, true, true);
  const canSeeAi = accountRole ? hasMinRole(accountRole, 'agent') : false;
  const mayInsights = useFeature('ai.insights');
  const ai = useReport<{ stats: AiStats; cost: AiCostEstimate | null }>('ai', rangeQuery, canSeeAi, true);
  const [hero, setHero] = useState<Hero>('new');
  const [grid, setGrid] = useState<'new' | 'reply'>('new');
  const [picked, setPicked] = useState<number | null>(null);

  const o = overview.data, tr = trends.data;
  const n = (v: number | null) => format.number(v ?? 0);
  const points = useMemo(() => tr?.trend.points ?? [], [tr]);
  const change = (now: number | null | undefined, before: number | null | undefined, lowerIsBetter = false) => (compare ? delta(now, before, lowerIsBetter) : null);
  const open = measure === 'open';
  const reply = (r: OverviewReport['current']) => (open ? r.firstResponse.openMedianSeconds : r.firstResponse.medianSeconds);
  /** Where a headline figure lives in a trend point, and its name, in the first reply measure this member sees. */
  const field = (key: Hero) => (key === 'firstResponse' && open ? 'frtOpenMedian' : HERO[key]);
  const named = (key: Hero, name: string) => (key === 'firstResponse' && open ? tm('named', { name }) : name);
  const spark = (key: Hero) => points.map((p) => p[field(key)]);
  const stats = [
    { key: 'new', label: t('stats.new'), value: o ? n(o.current.started.total) : '–', delta: o && change(o.current.started.total, o.previous.started.total), spark: spark('new') },
    { key: 'resolved', label: t('stats.resolved'), value: o ? n(o.current.resolution.resolved) : '–', delta: o && change(o.current.resolution.resolved, o.previous.resolution.resolved), spark: spark('resolved') },
    { key: 'firstResponse', label: named('firstResponse', t('stats.firstResponse')), value: o ? duration(reply(o.current)) : '–', delta: o && change(reply(o.current), reply(o.previous), true), spark: spark('firstResponse') },
    { key: 'resolution', label: t('stats.resolution'), value: o ? duration(o.current.resolution.medianSeconds) : '–', delta: o && change(o.current.resolution.medianSeconds, o.previous.resolution.medianSeconds, true), spark: spark('resolution') },
  ];
  // Messages wait behind "More metrics" so the headline stays at four.
  const messages = [
    { key: 'sent', label: t('stats.messages'), value: tr ? n(tr.trend.totals.msgs) : '–', delta: tr && change(tr.trend.totals.msgs, tr.previousMessages.msgs), href: '/analytics/campaigns' },
    { key: 'failed', label: failedLabel, value: tr ? n(tr.trend.totals.failed) : '–', delta: tr && change(tr.trend.totals.failed, tr.previousMessages.failed, true), href: '/inbox?filter=failed' },
  ];

  const bucket = tr?.trend.bucket ?? 'day';
  const timed = hero === 'firstResponse' || hero === 'resolution';
  const heroTitle = named(hero, t(`hero.${hero}`)), heroName = named(hero, t(`stats.${hero}`));
  const heroValues = points.map((p) => p[field(hero)]);
  const earlier = compare && !timed ? tr?.previousTrend?.points.map((p) => (p.key ? p[hero === 'new' ? 'newC' : 'resolved'] : null)) : undefined;
  const earlierMedian = compare && timed && o ? (hero === 'firstResponse' ? reply(o.previous) : o.previous.resolution.medianSeconds) : null;
  const show = timed ? duration : n;
  const total = tr?.trend.totals.newC ?? 0;
  // A period with no conversations and no messages: the chart says so instead of drawing a flat line.
  const quiet = !!tr && total === 0 && tr.trend.totals.msgs === 0;
  const empty = <Empty title={te('title')} text={te('text')} />;
  const trendState = { loading: trends.loading, refreshing: trends.refreshing, error: trends.error, onRetry: trends.retry };

  const highlights = o && tr ? buildHighlights({ overview: o, trend: tr.trend, compare, measure }) : [];
  const split = (tr?.trend.channels ?? []).map((c) => ({ key: c.key, name: tc(c.key as ChannelKey), color: CHART_COLORS[c.key as ChannelKey], value: c.newC, fixed: c.key === 'webchat' || c.key === 'messenger' }));
  const hours = tr?.trend.hours ?? [];
  const busiest = hours.length ? hours.indexOf(Math.max(...hours)) : 0;
  const week = tr && tr.range.days >= GRID_MIN_DAYS ? tr.trend.weekHours : undefined;
  const peak = week?.newC.flat().reduce((best, v, i, all) => (v > all[best] ? i : best), 0) ?? 0;
  const gridTitle = !week || grid === 'reply' || total < MIN_FINDING ? t('gridTitle') : t('gridFinding', { day: dayLabel(Math.floor(peak / 24), true), hour: hourLabel(peak % 24) });

  return (
    <div className="space-y-7" data-support-area="analytics.overview">
      <div className="space-y-2">
        <MetricStrip items={stats} label={t('metricPicker')} selected={hero} onSelect={(key) => setHero(key as Hero)}
          loading={overview.loading} refreshing={overview.refreshing} error={overview.error} onRetry={overview.retry} />
        <MoreMetrics extra={<MetricStrip items={messages} loading={trends.loading} refreshing={trends.refreshing} />} />
      </div>
      <PageGrid>
        {highlights.length > 0 && (
          <Block title={t('highlights.title')} flush refreshing={overview.refreshing}>
            <ul className="divide-y divide-separator">{highlights.map((h) => <HighlightLine key={h.key} highlight={h} />)}</ul>
          </Block>
        )}
        <Block picture title={heroTitle} sub={t('trendSub', { bucket: labels.word(bucket).toLowerCase() })} height="h-[250px]" {...trendState}
          tools={<Link href="/analytics/conversations" className={LINK}>{t('seeDetails')}</Link>}
          table={!quiet && points.length > 0 && (
            <DataTable caption={heroTitle} columns={[labels.word(bucket), heroName, ...(earlier ? [tb('before')] : [])]}
              rows={points.map((p, i) => [labels.long(p.key, bucket), show(heroValues[i]), ...(earlier ? [n(earlier[i])] : [])])} />
          )}>
          {quiet ? empty : tr && (
            <XYChart label={heroTitle} height={250} labels={points.map((p) => labels.short(p.key, bucket))} long={points.map((p) => labels.long(p.key, bucket))}
              series={[{ key: 'value', name: heroName, color: CHART_COLORS.primary, area: true, values: heroValues }]}
              previous={earlier && { value: earlier }} durations={timed} format={show} axisFormat={timed ? axisDuration : undefined}
              reference={earlierMedian == null ? null : { value: earlierMedian, label: t('previousMedian', { value: duration(earlierMedian) }) }}
              onPick={setPicked} />
          )}
        </Block>
        <OutlookBlock />
        <Block span={5} title={t('attentionTitle')} sub={t('attentionSub')} height="h-40"
          loading={attention.loading} refreshing={attention.refreshing} error={attention.error} onRetry={attention.retry}
          tools={<ReportLinks failures={attention.data?.failureReport === true} calls={attention.data?.callReport === true}
            log={attention.data?.messageLog === true} />}>
          {attention.data && <AttentionList counts={attention.data.attention} />}
        </Block>
        <Block picture span={7} title={t('splitTitle')} sub={t('splitSub')} height="h-40" {...trendState}>
          {tr && split.every((s) => !s.value) ? empty : (
            <ShareBar label={t('splitTitle')} parts={split} format={n} picked={channel} onPick={(key) => setChannel(channel === key ? '' : (key as 'whatsapp' | 'instagram'))} />
          )}
        </Block>
        <Block picture title={gridTitle} sub={week ? undefined : total ? t('busiestSub', { hour: hourLabel(busiest) }) : t('busiestNone')} height="h-[272px]" {...trendState}
          tools={week && total > 0 && <MiniToggle label={t('gridMode')} value={grid} onChange={setGrid} options={[['new', t('gridNew')], ['reply', t('gridReply')]]} />}>
          {week && !total ? empty : week ? (
            <WeekHourGrid key={grid} label={grid === 'new' ? t('gridNew') : t('gridReply')} values={grid === 'new' ? week.newC : week.frtMedian} counts={grid === 'new' ? undefined : week.frtCount}
              format={grid === 'new' ? n : duration} dayLabel={dayLabel} hourLabel={hourLabel} />
          ) : (
            <Heatmap values={hours.length ? hours : Array(24).fill(0)} hourLabel={hourLabel}
              describe={(h, v) => t('busiestCell', { from: hourLabel(h), to: hourLabel(h + 1), count: v })} />
          )}
        </Block>
        {attention.data?.webchatReport === true && <WebchatTile query={rangeQuery} />}
      </PageGrid>
      <section className="space-y-3">
        <LiveHead />
        <PipelineAndActivity />
      </section>
      {canSeeAi && channel !== 'instagram' && <CommerceCard query={rangeQuery} />}
      {canSeeAi && <AiSection stats={ai.data?.stats ?? null} cost={ai.data?.cost ?? null} loading={ai.loading} refreshing={ai.refreshing} error={ai.error} onRetry={ai.retry} />}
      {canSeeAi && mayInsights && <AiInsightsPanel range={range} />}
      <BucketSheet row={picked == null ? null : points[picked] ?? null} label={picked != null && points[picked] ? labels.long(points[picked].key, bucket) : ''} bucket={bucket}
        before={compare && picked != null && tr?.previousTrend?.points[picked]?.key ? tr.previousTrend.points[picked] : null} onClose={() => setPicked(null)} />
    </div>
  );
}

function HighlightLine({ highlight: h }: { highlight: Highlight }) {
  const t = useTranslations('Analytics.insights.overview.highlights');
  const tc = useTranslations('Analytics.channel');
  const format = useFormatter();
  const percent = usePercent();
  let text: ReactNode;
  if (h.key === 'unanswered') text = t(h.key, { count: h.count });
  else if (h.key === 'busiestDay') text = t(h.key, { count: h.count, day: format.dateTime(new Date(`${h.day}T00:00:00Z`), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }) });
  else if (h.key === 'channelLead') text = t(h.key, { channel: tc(h.channel as 'whatsapp' | 'instagram'), percent: percent(h.share, 1) });
  else text = t(h.key, { percent: percent(h.share, 1) });
  return (
    <li>
      <Link href="/analytics/conversations" className="flex min-h-11 items-center gap-3 px-4 py-2.5 text-sm text-foreground transition-colors duration-150 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset sm:px-5">
        <span className="min-w-0 flex-1">{text}</span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground rtl:rotate-180" aria-hidden />
      </Link>
    </li>
  );
}

const ATTENTION = [
  { key: 'unowned', icon: UserRound, href: '/inbox?filter=unassigned' },
  { key: 'unread', icon: Inbox, href: '/inbox?filter=unread' },
  { key: 'closingSoon', icon: Clock, href: '/inbox?filter=expiring-soon' },
  { key: 'needsTemplate', icon: Lock, href: '/inbox?filter=waiting' },
  { key: 'failedToday', icon: AlertTriangle, href: '/inbox?filter=failed' },
  { key: 'switchedOff', icon: Workflow, href: '/automation' },
] as const;

function AttentionList({ counts }: { counts: AttentionCounts }) {
  const t = useTranslations('Analytics.insights.attention');
  const format = useFormatter();
  const { isOpen } = useAreaAccess();
  const items = ATTENTION.filter((a) => counts[a.key] > 0 && isOpen(a.href));
  if (!items.length) return <p className="py-5 text-center text-sm text-muted-foreground">{t('allClear')}</p>;
  return (
    <ul className="-mx-1.5 -my-1 grid grid-cols-1 gap-0.5">
      {items.map((a) => {
        const count = counts[a.key];
        const shown = count > 999 ? '999+' : format.number(count);
        const Icon = a.icon;
        return (
          <li key={a.key}>
            <Link href={a.href} className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-start text-muted-foreground transition-colors duration-150 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50">
              <span className="inline-flex size-[34px] shrink-0 items-center justify-center rounded-[10px] bg-muted text-foreground">
                <Icon className="size-4" aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <strong className={cn('block text-sm font-semibold', a.key === 'failedToday' ? 'text-destructive' : 'text-foreground')}>{t(`${a.key}.title`, { count, shown })}</strong>
                <small className="line-clamp-2 text-xs">{a.key === 'switchedOff' && counts.switchedOffNames.length ? counts.switchedOffNames.join(', ') : t(`${a.key}.sub`)}</small>
              </span>
              <ChevronRight className="size-4 shrink-0 rtl:rotate-180" aria-hidden />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** The "Failed messages" report link, shown only when the attention report says the report is on. */
function FailureReportLink() {
  const t = useTranslations('Analytics.insights.attention');
  return (
    <Link href="/analytics/failures" className="rounded-md text-xs font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">
      {t('failureReportLink')}
    </Link>
  );
}

/** The "Calls" page link (v2.0-f), shown only when the attention report says WhatsApp calling is on. */
function CallReportLink() {
  const t = useTranslations('Analytics.insights.attention');
  return (
    <Link href="/analytics/calls" className="rounded-md text-xs font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">
      {t('callReportLink')}
    </Link>
  );
}

/** The "Message log" link (v1.3-n), shown only when the attention report says the log is on. */
function MessageLogLink() {
  const t = useTranslations('Analytics.insights.attention');
  return (
    <Link href="/analytics/message-log" className="rounded-md text-xs font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">
      {t('messageLogLink')}
    </Link>
  );
}

/** The attention card's report links: none, one, or several side by side. */
function ReportLinks({ failures, calls, log }: { failures: boolean; calls: boolean; log: boolean }) {
  if (log) return <div className="flex flex-wrap gap-3">{failures && <FailureReportLink />}{calls && <CallReportLink />}<MessageLogLink /></div>;
  if (failures && calls) return <div className="flex gap-3"><FailureReportLink /><CallReportLink /></div>;
  if (failures) return <FailureReportLink />;
  if (calls) return <CallReportLink />;
  return null;
}
