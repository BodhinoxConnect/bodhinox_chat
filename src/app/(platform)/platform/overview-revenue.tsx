'use client';

// Overview additions: Bodhinox's own subscription revenue (GET /api/platform/revenue, roles with 'billing') and the
// line saying the demo workspace is not counted. Never a workspace's sales to its own customers.

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { buttonVariants } from '@/components/ui/button';
import type { PlatformRevenue } from '@/types/platform';
import { usePlatformData } from '../_components/platform-api';
import { usePlatformCan } from '../_components/platform-role';
import { ConsoleError, ConsoleSection, StatCard, StatsSkeleton } from '../_components/console-ui';

/** One line under the Overview's counts. */
export function DemoNotCounted() {
  const t = useTranslations('Platform.overviewInsights');
  return <p className="text-footnote text-muted-foreground -mt-1" data-testid="overview-demo-note">{t('demoNotCounted')}</p>;
}

/** Monthly recurring revenue and the last 30 days' moves; nothing for a role without 'billing'. */
export function RevenueSection() {
  return usePlatformCan('billing') ? <Revenue /> : null;
}

function Revenue() {
  const t = useTranslations('Platform.overviewInsights.revenue');
  const format = useFormatter();
  const { data, error, retry } = usePlatformData<{ revenue: PlatformRevenue }>('/api/platform/revenue');
  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <StatsSkeleton count={4} />;
  const r = data.revenue;
  const amounts = Object.entries(r.mrrMinor).filter(([, minor]) => minor > 0)
    .map(([currency, minor]) => format.number(minor / 100, { style: 'currency', currency, maximumFractionDigits: 0 }));

  return (
    <ConsoleSection title={t('title')} description={t('hint')} testId="overview-revenue">
      <div className="flex flex-col gap-3">
        <div className="rounded-control bg-card-2 flex min-w-0 flex-col gap-1 p-4 sm:p-5">
          <span className="text-footnote text-muted-foreground font-medium">{t('mrr')}</span>
          {r.pricesSet ? (
            <>
              <span className="text-foreground text-[34px] leading-10 font-semibold tracking-tight tabular-nums" data-testid="revenue-mrr">
                {amounts.length ? amounts.join(' · ') : format.number(0, { style: 'currency', currency: 'INR', maximumFractionDigits: 0 })}
              </span>
              <span className="text-footnote text-muted-foreground">{t('fromPaid', { count: r.paidSubscriptions })}</span>
              {r.unpriced > 0 && (
                <span className="text-footnote text-amber-800 dark:text-amber-200">
                  {t('unpriced', { count: r.unpriced })} <Link href="/platform/plans" className="underline">{t('openPlans')}</Link>
                </span>
              )}
            </>
          ) : (
            <span className="flex flex-wrap items-center justify-between gap-3 pt-1" data-testid="revenue-set-prices">
              <span className="text-callout text-foreground">{t('setPrices')}</span>
              <Link href="/platform/plans" className={buttonVariants({ variant: 'secondary', className: 'min-h-11 sm:min-h-9' })}>{t('openPlans')}</Link>
            </span>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard tile size="sm" label={t('newPaid')} value={r.newPaid30d} />
          <StatCard tile size="sm" label={t('upgrades')} value={r.upgrades30d} />
          <StatCard tile size="sm" label={t('downgrades')} value={r.downgrades30d} />
          <StatCard tile size="sm" label={t('cancellations')} value={r.cancellations30d} />
        </div>
      </div>
    </ConsoleSection>
  );
}
