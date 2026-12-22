'use client';

/** One hour, day or week of a trend chart in numbers, beside the same point of the period before. No request of its own. */

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { useDuration } from '@/components/analytics/shared';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { GroupRow } from '@/lib/analytics/insights';

export function BucketSheet({ row, label, before, onClose }: {
  /** Null closes the sheet. */
  row: GroupRow | null;
  label: string;
  before?: { newC: number; resolved: number } | null;
  onClose: () => void;
}) {
  const t = useTranslations('Analytics.kit.sheet');
  const tc = useTranslations('Analytics.insights.conversations');
  const to = useTranslations('Analytics.insights.overview');
  const title = useTranslations('Analytics.insights.tabs.conversations')('title');
  const format = useFormatter();
  const duration = useDuration();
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
                [to('stats.firstResponse'), duration(row.frtMedian)],
                [tc('stats.slowest'), duration(row.frtP90)],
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
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" render={<Link href="/analytics/conversations" />} nativeButton={false}>{t('openConversations')}</Button>
                {row.failed > 0 && <Button variant="outline" render={<Link href="/inbox?filter=failed" />} nativeButton={false}>{t('openFailed')}</Button>}
              </div>
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
