'use client';

import { CheckCircle2, Clock, MessageSquare, Timer } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import type { ConversationStats } from '@/lib/analytics/queries';
import { MetricCard } from '@/components/dashboard/metric-card';
import { SkeletonCard } from '@/components/dashboard/skeleton';
import { Button } from '@/components/ui/button';
import { useDuration } from './shared';

export interface OverviewReport {
  range: { startDay: string; endDay: string; days: number };
  previousRange: { startDay: string; endDay: string };
  current: ConversationStats;
  previous: ConversationStats;
  numbers: { id: string; label: string | null; isDefault: boolean }[];
}

/** Percent change, or null when there is no baseline. */
export function percentChange(current: number | null, previous: number | null): number | null {
  if (current == null || previous == null || previous === 0) return null;
  return Math.round(((current - previous) / previous) * 100);
}

/**
 * The four headline tiles. Skeletons only while loading; a failed report shows
 * its error with a retry when `onRetry` is given, and nothing otherwise.
 */
export function OverviewTiles({
  data,
  loading,
  error = false,
  onRetry,
}: {
  data: OverviewReport | null;
  loading: boolean;
  error?: boolean;
  onRetry?: () => void;
}) {
  const t = useTranslations('Analytics.overview');
  const tAnalytics = useTranslations('Analytics');
  const duration = useDuration();
  const format = useFormatter();
  if (loading)
    return (
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => <SkeletonCard key={i} />)}
      </div>
    );
  if (!data) {
    if (!error || !onRetry) return null;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
        {tAnalytics('page.overviewFailed')}
        <Button size="sm" variant="outline" onClick={onRetry}>
          {tAnalytics('retry')}
        </Button>
      </div>
    );
  }
  const { current, previous } = data;
  // For durations a drop is an improvement, so the tone follows -change.
  const delta = (now: number | null, before: number | null, lowerIsBetter = false) => {
    const change = percentChange(now, before);
    if (change == null) return { sign: 0, label: t('noBaseline') };
    return {
      sign: lowerIsBetter ? -change : change,
      label: change === 0 ? t('noChange') : t('change', { change: `${change > 0 ? '+' : ''}${change}` }),
    };
  };
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <MetricCard
        title={t('started')}
        value={format.number(current.started.total)}
        icon={MessageSquare}
        delta={delta(current.started.total, previous.started.total)}
      />
      <MetricCard
        title={t('firstResponse')}
        value={duration(current.firstResponse.medianSeconds)}
        icon={Clock}
        delta={delta(current.firstResponse.medianSeconds, previous.firstResponse.medianSeconds, true)}
      />
      <MetricCard
        title={t('resolutionTime')}
        value={duration(current.resolution.medianSeconds)}
        icon={Timer}
        delta={delta(current.resolution.medianSeconds, previous.resolution.medianSeconds, true)}
      />
      <MetricCard
        title={t('resolved')}
        value={format.number(current.resolution.resolved)}
        icon={CheckCircle2}
        delta={delta(current.resolution.resolved, previous.resolution.resolved)}
      />
    </div>
  );
}
