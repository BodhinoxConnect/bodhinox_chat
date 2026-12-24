'use client';

/**
 * Commerce revenue on the analytics page (design §3 Revenue, PRD :204-208):
 * gross and net merchandise revenue, tax, shipping, collected, refunds and
 * average order value for the selected range, from order snapshots and
 * customer_refunds (external refunds included). Loads
 * /api/analytics/commerce (agent and above; the page mounts it only then).
 */
import { useState } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import type { CommerceCurrencyStats, CommerceDay, CommerceStats } from '@/lib/analytics/commerce';
import { formatMoney } from '@/lib/format/money';
import { Block } from './kit/block';
import { MetricStrip } from './kit/metric-strip';
import { CHART_COLORS, XYChart } from './insights/charts';
import { useBucketLabels } from './insights/format';
import { Empty, MiniToggle } from './insights/parts';
import { DataTable, useReport } from './shared';

export interface CommerceCardProps {
  /** The page's range query string (reportQuery(rangeParams(range))). */
  query: string;
}

/** True when the range has no orders, payments or refunds at all. */
export function commerceEmpty(stats: CommerceStats | null): boolean {
  return !!stats && stats.currencies.every((c) => c.paidOrders === 0 && c.collectedMinor === 0 && c.refundsMinor === 0);
}

/** Every day from start to end (YYYY-MM-DD), so a day without money is a zero and not a gap. */
function eachDay(start: string, end: string): string[] {
  const out: string[] = [];
  for (let at = Date.parse(`${start}T00:00:00Z`); at <= Date.parse(`${end}T00:00:00Z`); at += 86_400_000) out.push(new Date(at).toISOString().slice(0, 10));
  return out;
}

export function CommerceCard({ query }: CommerceCardProps) {
  const t = useTranslations('Analytics.commerce');
  const ts = useTranslations('Analytics.insights.overview.sales');
  const tk = useTranslations('Analytics.kit');
  const report = useReport<{ range: { startDay: string; endDay: string }; stats: CommerceStats }>('commerce', query, true, true);
  const [currency, setCurrency] = useState('');
  const stats = report.data?.stats ?? null;
  const shown = stats?.currencies.find((c) => c.currency === currency) ?? stats?.currencies[0];
  return (
    <Block title={ts('title')} sub={t('description')} flush={!!shown && !commerceEmpty(stats)} height="h-72"
      loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}
      tools={shown && stats && stats.currencies.length > 1 && (
        <MiniToggle label={tk('currency')} value={shown.currency} onChange={setCurrency} options={stats.currencies.map((c) => [c.currency, c.currency])} />
      )}>
      {commerceEmpty(stats) || !shown || !report.data ? <Empty title={ts('none')} />
        : <CurrencySales key={shown.currency} stats={shown} days={eachDay(report.data.range.startDay, report.data.range.endDay)} daily={report.data.stats.daily} />}
    </Block>
  );
}

function CurrencySales({ stats, days, daily }: { stats: CommerceCurrencyStats; days: string[]; daily: CommerceDay[] }) {
  const t = useTranslations('Analytics.commerce');
  const ts = useTranslations('Analytics.insights.overview.sales');
  const ta = useTranslations('Analytics');
  const locale = useLocale();
  const format = useFormatter();
  const labels = useBucketLabels();
  const money = (minor: number | null) => formatMoney(minor ?? 0, stats.currency, { locale });
  const byDay = new Map(daily.filter((d) => d.currency === stats.currency).map((d) => [d.day, d.collectedMinor]));
  const collected = days.map((day) => byDay.get(day) ?? 0);
  return (
    <>
      <MetricStrip bare className="rounded-none border-0" label={stats.currency} items={[
        { key: 'net', label: t('netMerchandise'), value: money(stats.netMerchandiseMinor), note: t('grossSubtitle', { gross: money(stats.grossMerchandiseMinor), discounts: money(stats.discountsMinor) }) },
        { key: 'average', label: t('averageOrderValue'), value: stats.averageOrderValueMinor === null ? '–' : money(stats.averageOrderValueMinor), note: t('paidOrders', { count: stats.paidOrders }) },
        { key: 'collected', label: t('collected'), value: money(stats.collectedMinor), note: t('collectedSubtitle', { gateway: money(stats.gatewayCollectedMinor), offline: money(stats.offlineCollectedMinor) }) },
        { key: 'kept', label: t('netCollected'), value: money(stats.netCollectedMinor), note: t('refundsSubtitle', { refunds: money(stats.refundsMinor), external: money(stats.externalRefundsMinor) }) },
      ]} />
      <div className="space-y-3 border-t border-separator p-4 sm:p-5">
        <h3 className="text-sm font-semibold">{ts('trendTitle')}</h3>
        <XYChart label={ts('trendTitle')} labels={days.map((d) => labels.short(d, 'day'))} long={days.map((d) => labels.long(d, 'day'))} format={money}
          axisFormat={(v) => formatMoney(Math.round(v), stats.currency, { locale, compact: true })}
          series={[{ key: 'collected', name: ts('collected'), color: CHART_COLORS.primary, area: true, values: collected }]} />
        <details className="text-sm">
          <summary className="w-fit cursor-pointer rounded-md text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">{ta('showTable')}</summary>
          <DataTable caption={ts('trendTitle')} columns={[labels.word('day'), ts('collected')]} rows={days.map((d, i) => [labels.long(d, 'day'), money(collected[i])])} />
        </details>
      </div>
      <dl className="grid gap-x-6 gap-y-1.5 border-t border-separator px-4 py-3 text-[13px] text-muted-foreground min-[480px]:grid-cols-2 sm:px-5 lg:grid-cols-4">
        {([[t('tax'), money(stats.taxMinor)], [t('shipping'), money(stats.shippingMinor)], [t('merchandiseRefunds'), money(stats.merchandiseRefundsMinor)], [t('orders'), format.number(stats.paidOrders)]] as const).map(([name, value]) => (
          <div key={name} className="flex justify-between gap-2"><dt>{name}</dt><dd className="text-foreground tabular-nums">{value}</dd></div>
        ))}
      </dl>
    </>
  );
}
