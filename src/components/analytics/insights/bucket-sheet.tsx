'use client';

/** One hour, day or week of a trend chart in numbers, beside the same point of the period before, then the chats behind it. */

import { useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { useAreaAccess } from '@/hooks/use-area';
import { useDuration } from '@/components/analytics/shared';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { GroupRow, TrendReport } from '@/lib/analytics/insights';
import { useAnalyticsFilters } from './context';
import { MiniToggle } from './parts';
import { PointChats } from './point-sheet';

export function BucketSheet({ row, label, bucket, before, onClose }: {
  /** Null closes the sheet. */
  row: GroupRow | null;
  label: string;
  bucket: TrendReport['bucket'];
  before?: { newC: number; resolved: number } | null;
  onClose: () => void;
}) {
  const { isOpen } = useAreaAccess();
  const t = useTranslations('Analytics.kit.sheet');
  const tc = useTranslations('Analytics.insights.conversations');
  const to = useTranslations('Analytics.insights.overview');
  const title = useTranslations('Analytics.insights.tabs.conversations')('title');
  const format = useFormatter();
  const duration = useDuration();
  const tp = useTranslations('Analytics.point');
  const tm = useTranslations('Analytics.insights.replyMeasure');
  const open = useAnalyticsFilters().measure === 'open';
  const named = (name: string) => (open ? tm('named', { name }) : name);
  const [picked, setPicked] = useState<'new' | 'resolved' | 'failed'>('new');
  // Only the figures this point has any chats for.
  const metrics = row ? ([['new', row.newC], ['resolved', row.resolved], ['failed', row.failed]] as const).filter(([, v]) => v > 0) : [];
  const [metric, count] = metrics.find(([m]) => m === picked) ?? metrics[0] ?? [];
  const n = (v: number) => format.number(v);
  const lines = (rows: [string, string][]) => (
    <dl className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface">
      {rows.map(([name, value]) => (
        <div key={name} className="flex items-baseline justify-between gap-4 px-4 py-2.5 text-sm">
          <dt className="text-muted-foreground">{name}</dt>
          <dd className="font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
  return (
    <Sheet open={!!row} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="md">
        {row && (
          <>
            <SheetHeader className="pe-12">
              <SheetTitle>{label}</SheetTitle>
              <SheetDescription>{title}</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 pb-4">
              {lines([
                [tc('cols.new'), n(row.newC)],
                [tc('cols.resolved'), n(row.resolved)],
                [named(to('stats.firstResponse')), duration(open ? row.frtOpenMedian : row.frtMedian)],
                [named(tc('stats.slowest')), duration(open ? row.frtOpenP90 : row.frtP90)],
                [to('stats.resolution'), duration(row.resMedian)],
                [to('stats.messages'), n(row.msgs)],
                [tc('cols.failed'), n(row.failed)],
              ])}
              {before && (
                <section className="space-y-2">
                  <h3 className="px-1 text-[13px] font-medium text-muted-foreground">{t('before')}</h3>
                  {lines([[tc('cols.new'), n(before.newC)], [tc('cols.resolved'), n(before.resolved)]])}
                </section>
              )}
              {metric && (
                <section className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="px-1 text-[13px] font-medium text-muted-foreground">{tp('chats')}</h3>
                    <MiniToggle label={tp('chats')} value={metric} onChange={setPicked} options={metrics.map(([m]) => [m, m === 'failed' ? tp('failed') : tc(`cols.${m}`)])} />
                  </div>
                  {/* An hour key is one time slot of the period, not the hour of day. Failed counts messages and first reply counts waits, not chats, so no expected rows. */}
                  <PointChats point={{ metric, group: bucket === 'hour' ? 'time' : bucket, key: row.key, title: label }}
                    expected={metric === 'new' || metric === 'resolved' ? count : undefined} />
                </section>
              )}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" render={<Link href="/analytics/conversations" />} nativeButton={false}>{t('openConversations')}</Button>
                {row.failed > 0 && isOpen('/inbox') && <Button variant="outline" render={<Link href="/inbox?filter=failed" />} nativeButton={false}>{t('openFailed')}</Button>}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
