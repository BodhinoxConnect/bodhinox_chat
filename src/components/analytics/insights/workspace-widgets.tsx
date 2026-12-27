'use client';

/**
 * The workspace cards that used to be on Home, now in Analytics. Overview: today's
 * figures (behind "More metrics"), the open pipeline and recent activity.
 * Conversations: messages in and out per day and the live queue. They
 * cover the whole workspace, and where a period applies they use the 7, 30 or 90
 * days up to today that are closest to the range picked in the header.
 */

import { useEffect, useState, type ReactNode } from 'react';
import { DollarSign, MessageSquare, Send, UserPlus } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { ActivityFeed } from '@/components/dashboard/activity-feed';
import { BusinessCards } from '@/components/dashboard/business-cards';
import { MetricCard } from '@/components/dashboard/metric-card';
import { OperationsPanel } from '@/components/dashboard/operations-panel';
import { PipelineDonut } from '@/components/dashboard/pipeline-donut';
import { SkeletonCard } from '@/components/dashboard/skeleton';
import { SectionHead } from '@/components/ai/kit/page-kit';
import { Block } from '@/components/analytics/kit/block';
import type { RangeValue } from '@/components/analytics/range-picker';
import { InlineError } from '@/components/ui/inline-error';
import { useAreaAccess } from '@/hooks/use-area';
import { useAuth } from '@/hooks/use-auth';
import { formatCurrency } from '@/lib/currency';
import { fetchDashboardCharts, loadActivity, loadMetrics, loadPipelineDonut } from '@/lib/dashboard/queries';
import { createClient } from '@/lib/data/client';
import { CHART_COLORS, Legend, XYChart } from './charts';
import { useAnalyticsFilters } from './context';
import { useBucketLabels } from './format';
import { Empty } from './parts';

export type WidgetDays = 7 | 30 | 90;

const PRESET_DAYS: Partial<Record<RangeValue['preset'], WidgetDays>> = { today: 7, '7d': 7, this_week: 7, last_week: 7, '90d': 90 };

/** The widgets' period closest to the picked range (they load 7, 30 or 90 days). */
export function widgetDays({ preset, from, to }: RangeValue): WidgetDays {
  if (preset !== 'custom') return PRESET_DAYS[preset] ?? 30;
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (!Number.isFinite(days)) return 30;
  return days <= 18 ? 7 : days <= 60 ? 30 : 90;
}

/** One widget's data: undefined while loading (and until the workspace is known, a null key); a failed load offers Retry. */
function useWidget<T>(key: string | null, load: () => Promise<T>) {
  const [state, setState] = useState<{ key: string; data?: T; failed?: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!key) return;
    let live = true;
    load()
      .then((data) => live && setState({ key, data }))
      .catch((error) => {
        console.error(`[analytics] ${key} failed:`, error);
        if (live) setState({ key, failed: true });
      });
    return () => { live = false; };
    // `key` names everything `load` depends on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);
  const current = key && state?.key === key ? state : null;
  return {
    data: current?.data,
    failed: !!current?.failed,
    retry: () => { setState(null); setAttempt((n) => n + 1); },
  };
}

function WidgetError({ onRetry }: { onRetry: () => void }) {
  return (
    <section className="border-border bg-card flex h-full min-h-24 items-center justify-center rounded-xl border">
      <InlineError onRetry={onRetry} />
    </section>
  );
}

function deltaLabel(delta: number, suffix: string, noChange: string): string {
  return delta === 0 ? noChange : `${delta > 0 ? '+' : ''}${delta.toLocaleString()} ${suffix}`;
}

/** "More metrics": the page's extra headline tiles (`extra`), today's activity tiles, then revenue, bookings, ad spend and AI handled. */
export function MoreMetrics({ extra }: { extra?: ReactNode } = {}) {
  const tMore = useTranslations('Ads.overview');
  const [open, setOpen] = useState(false);
  const { defaultCurrency } = useAuth();
  return (
    <div className="space-y-3">
      {open && (
        <>
          {extra}
          <TodayTiles />
          <BusinessCards currency={defaultCurrency} />
        </>
      )}
      <div className="flex justify-center">
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
          className="rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11">
          {open ? tMore('fewerMetrics') : tMore('moreMetrics')}
        </button>
      </div>
    </div>
  );
}

/** Four tiles, or three without the area Deals: then the last one fills the second row while there are two columns. */
export function TodayTiles() {
  const t = useTranslations('Dashboard.page');
  const { defaultCurrency, accountId } = useAuth();
  const seesDeals = useAreaAccess().isOpen('/pipelines');
  const { data, failed, retry } = useWidget(accountId && `today:${accountId}`, () => loadMetrics(createClient(), fetchDashboardCharts(7)));
  // The answer decides; until it is here, the member's access does.
  const four = data ? data.openDealsValue !== null : seesDeals;
  if (failed) return <div data-support-area="analytics.today"><WidgetError onRetry={retry} /></div>;
  const change = (now: { current: number; previous: number }) => {
    const delta = now.current - now.previous;
    return { sign: delta, label: deltaLabel(delta, t('vsYesterday'), t('noChange', { suffix: t('vsYesterday') })) };
  };
  return (
    <div className={four ? 'grid grid-cols-2 gap-3 lg:grid-cols-4' : 'grid grid-cols-2 gap-3 max-lg:[&>:last-child]:col-span-2 lg:grid-cols-3'}
      aria-busy={!data || undefined} data-support-area="analytics.today">
      {!data ? Array.from({ length: four ? 4 : 3 }).map((_, i) => <SkeletonCard key={i} />) : (
        <>
          <MetricCard
            title={t('activeConversations')}
            value={data.activeConversations.current.toLocaleString()}
            icon={MessageSquare}
            delta={{
              sign: data.activeConversations.previous,
              label: deltaLabel(data.activeConversations.previous, t('newTodayVsYesterday'), t('noChange', { suffix: t('newTodayVsYesterday') })),
            }}
          />
          <MetricCard title={t('newContactsToday')} value={data.newContactsToday.current.toLocaleString()} icon={UserPlus} delta={change(data.newContactsToday)} />
          {data.openDealsValue !== null && (
            <MetricCard title={t('openDealsValue')} value={formatCurrency(data.openDealsValue, defaultCurrency)} icon={DollarSign} subtitle={t('openDeals', { count: data.openDealsCount ?? 0 })} />
          )}
          <MetricCard title={t('messagesSentToday')} value={data.messagesSentToday.current.toLocaleString()} icon={Send} delta={change(data.messagesSentToday)} />
        </>
      )}
    </div>
  );
}

/** The open pipeline (only with the area Deals) beside the workspace's most recent activity. */
export function PipelineAndActivity() {
  const { defaultCurrency, accountId } = useAuth();
  const seesDeals = useAreaAccess().isOpen('/pipelines');
  const pipeline = useWidget(accountId && seesDeals ? `pipeline:${accountId}` : null, () => loadPipelineDonut(createClient(), fetchDashboardCharts(7)));
  // Up to 50, the feed's largest page size, so changing the size needs no request.
  const activity = useWidget(accountId && `activity:${accountId}`, () => loadActivity(createClient(), 50));
  return (
    <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
      {seesDeals && <div className="min-w-0 lg:col-span-5" data-support-area="analytics.pipeline">
        {pipeline.failed ? <WidgetError onRetry={pipeline.retry} /> : <PipelineDonut data={pipeline.data ?? null} loading={!pipeline.data} currency={defaultCurrency} />}
      </div>}
      <div className={seesDeals ? 'min-w-0 lg:col-span-7' : 'min-w-0 lg:col-span-12'} data-support-area="analytics.activity">
        {activity.failed ? <WidgetError onRetry={activity.retry} /> : <ActivityFeed items={activity.data ?? null} loading={!activity.data} />}
      </div>
    </div>
  );
}

/** The title over figures that show the workspace as it is now, whatever period is picked. */
export function LiveHead() {
  const t = useTranslations('Analytics.kit');
  return <SectionHead title={t('liveTitle')} body={t('liveSub')} className="px-1" />;
}

/** Messages in and out per day, then the live queue. */
export function LiveOperations() {
  const t = useTranslations('Dashboard.conversationsChart');
  const tPeriod = useTranslations('Dashboard.operations');
  const format = useFormatter();
  const labels = useBucketLabels();
  const { range } = useAnalyticsFilters();
  const { accountId } = useAuth();
  const days = widgetDays(range);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const { data, failed, retry } = useWidget(accountId && `charts:${accountId}:${days}`, () => fetchDashboardCharts(days));
  const points = data?.series ?? [];
  const series = [
    { key: 'incoming', name: t('incoming'), color: CHART_COLORS.primary, area: true, values: points.map((p) => p.incoming) },
    { key: 'outgoing', name: t('outgoing'), color: CHART_COLORS.secondary, values: points.map((p) => p.outgoing) },
  ];
  return (
    <div className="space-y-7">
      <div data-support-area="analytics.message-volume">
        <Block title={t('title')} sub={tPeriod('period', { count: days })} height="h-[220px]" loading={!data && !failed} error={failed} onRetry={retry}
          tools={<Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}>
          {points.every((p) => !p.incoming && !p.outgoing) ? <Empty title={t('noActivity')} /> : (
            <XYChart label={t('title')} labels={points.map((p) => labels.short(p.day, 'day'))} long={points.map((p) => labels.long(p.day, 'day'))}
              series={series.filter((s) => !hidden.has(s.key))} format={(v) => format.number(v ?? 0)} />
          )}
        </Block>
      </div>
      <OperationsPanel days={days} />
    </div>
  );
}
