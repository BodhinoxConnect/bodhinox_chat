'use client';

/**
 * The Overview's website chat card (v1.2-w8): visits, chats and leads in the Overview's range, and the
 * way to the full report. Rendered only when the attention report says webchatReport: true.
 */

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';

import { useReport } from '@/components/analytics/shared';
import { InsightCard, Loadable } from '@/components/analytics/insights/parts';
import type { WebchatTotals } from '@/lib/webchat/report';

export function WebchatTile({ query }: { query: string }) {
  const t = useTranslations('Analytics.webchat.tile');
  const format = useFormatter();
  const report = useReport<{ webchat: { totals: WebchatTotals } }>('webchat', `${query}${query ? '&' : ''}summary=1`);
  const totals = report.data?.webchat.totals;
  return (
    <InsightCard title={t('title')} tools={
      <Link href="/analytics/webchat" className="rounded text-xs font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50">{t('link')}</Link>
    }>
      <Loadable loading={report.loading} error={report.error} onRetry={report.retry} height="h-12">
        {totals && (
          <dl className="grid grid-cols-3 gap-3">
            {([['visits', totals.sessions], ['chats', totals.chats], ['leads', totals.leads]] as const).map(([key, value]) => (
              <div key={key} className="flex min-w-0 flex-col-reverse">
                <dt className="truncate text-xs font-medium text-muted-foreground">{t(key)}</dt>
                <dd className="text-xl font-bold tracking-tight tabular-nums">{format.number(value)}</dd>
              </div>
            ))}
          </dl>
        )}
      </Loadable>
    </InsightCard>
  );
}
