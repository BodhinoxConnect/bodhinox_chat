'use client';

/**
 * Store reports: new and returning buyers, where sales come from, and what the ads earned back.
 * The same questions as the custom charts, asked with fixed ids. A block the member or plan may not see is left out.
 */

import { useLocale, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { useExplore } from '@/components/analytics/builder/use-explore';
import { useExploreWords, useVizFormat } from '@/components/analytics/builder/words';
import { BarList, XYChart } from '@/components/analytics/insights/charts';
import { usePercent } from '@/components/analytics/insights/format';
import { Empty } from '@/components/analytics/insights/parts';
import { Block, PageGrid } from '@/components/analytics/kit/block';
import { MetricStrip } from '@/components/analytics/kit/metric-strip';
import { ShareBar } from '@/components/analytics/kit/share-bar';
import type { ExploreAnswer, ExploreQuery } from '@/lib/analytics/explore/types';
import { formatMoney } from '@/lib/format/money';

const ask = (id: string, patch: Pick<ExploreQuery, 'measures' | 'group'> & Partial<ExploreQuery>): ExploreQuery =>
  ({ id, split: null, channel: null, where: [], outlook: false, ...patch });

const QUERIES: ExploreQuery[] = [
  ask('growth-buyers', { measures: ['sales.revenue'], group: 'time', split: 'buyer' }),
  ask('growth-buyer-totals', { measures: ['sales.revenue', 'sales.orders'], group: 'buyer' }),
  ask('growth-sources', { measures: ['sales.revenue', 'sales.orders'], group: 'marketing' }),
  ask('growth-ads', { measures: ['ads.spend', 'ads.revenue', 'ads.return'], group: 'adCampaign' }),
  ask('growth-ads-lead', { measures: ['ads.costPerLead'], group: 'adCampaign' }),
];

const BUYERS = ['returning', 'new', 'none'];
const BUYER_COLORS: Record<string, string> = { returning: 'var(--primary)', new: 'var(--chart-2)', none: 'var(--muted-foreground)' };
const SOURCE_COLORS: Record<string, string> = { referral: 'var(--viz-1)', ad: 'var(--viz-2)', campaign: 'var(--viz-3)', none: 'var(--muted-foreground)' };
/** Fewer orders than this say too little for a finding. */
const MIN_ORDERS = 20;

const visible = (a?: ExploreAnswer) => !a || a.status === 'ok' || a.status === 'error';

export function GrowthBlocks() {
  const t = useTranslations('Commerce.insights.growth');
  const tNone = useTranslations('Analytics.insights.overview.sales');
  const locale = useLocale();
  const words = useExploreWords();
  const percent = usePercent();
  const { answers, range, refreshing, error, retry } = useExplore(QUERIES);
  const trend = answers['growth-buyers'];
  const totals = answers['growth-buyer-totals'];
  const sources = answers['growth-sources'];
  const ads = answers['growth-ads'];
  const lead = answers['growth-ads-lead'];
  const currency = totals?.currency ?? trend?.currency ?? sources?.currency ?? null;
  const salesFormat = useVizFormat(currency);
  const adsFormat = useVizFormat(ads?.currency ?? null);

  const state = (...list: (ExploreAnswer | undefined)[]) => {
    // After a failed request the answers kept are those of the period before: never show them as the new one's.
    const failed = error || list.some((a) => a?.status === 'error');
    return { loading: !failed && list.some((a) => !a), refreshing, error: failed, onRetry: retry };
  };
  const money = (v: number | null) => salesFormat(v, 'money');
  const nothing = <Empty title={tNone('none')} />;
  const only = (a: ExploreAnswer | undefined, code: string | null) =>
    a?.otherCurrencies && code ? ` ${t('otherCurrencies', { currency: code })}` : '';

  // Revenue and orders per kind of buyer over the whole period.
  const buyers = BUYERS.flatMap((key) => {
    const row = totals?.rows.find((r) => r.key === key);
    return row ? [{ key, revenue: row.values[0] ?? 0, orders: row.values[1] ?? 0 }] : [];
  });
  const revenue = totals?.totals[0] ?? 0;
  const back = buyers.find((b) => b.key === 'returning')?.revenue ?? 0;
  const finding = (totals?.totals[1] ?? 0) >= MIN_ORDERS && back > 0 && revenue > 0
    ? t('buyers.finding', { share: percent(back, revenue) }) : t('buyers.title');
  const points = (trend?.rows ?? []).map((row) => words.value('time', row, range ? { days: range.range.days } : null));
  const series = BUYERS.flatMap((key) => {
    const i = trend?.columns.findIndex((c) => c.part === key) ?? -1;
    return i < 0 ? [] : [{ key, name: words.part('buyer', key), color: BUYER_COLORS[key], values: trend!.rows.map((r) => r.values[i]) }];
  });

  const sold = (sources?.rows ?? []).filter((r) => (r.values[0] ?? 0) > 0 || (r.values[1] ?? 0) > 0);

  const spend = ads?.totals[0] ?? 0;
  // Nothing earned in the ad account's currency while other currencies were left out: unknown, not zero.
  const unknown = !!ads?.otherCurrencies && !ads.totals[1];
  const campaigns = (ads?.rows ?? [])
    .flatMap((r) => ((r.values[0] ?? 0) > 0 && r.values[2] != null ? [{ key: r.key, name: r.name ?? t('earned.unnamed'), spend: r.values[0]!, ratio: r.values[2] }] : []))
    .sort((a, b) => b.ratio - a.ratio);

  const showBuyers = visible(trend) && visible(totals);
  const showSources = visible(sources);
  const showAds = visible(ads);
  if (!showBuyers && !showSources && !showAds) return null;

  return (
    <PageGrid>
      {showBuyers && (
        <Block picture title={finding} sub={`${t('buyers.sub')}${only(totals, currency)}`} height="h-64" {...state(trend, totals)}>
          {!series.length || !buyers.length ? nothing : (
            <div className="space-y-4">
              <XYChart label={t('buyers.title')} type="bars" stacked height={220} labels={points.map((p) => p.label)} long={points.map((p) => p.long)}
                series={series} format={money} axisFormat={currency ? (v) => formatMoney(v, currency, { locale, compact: true }) : undefined} />
              <ShareBar label={t('buyers.title')} format={money} parts={buyers.map((b) => ({
                key: b.key, name: t('withOrders', { name: words.part('buyer', b.key), count: b.orders }), value: b.revenue, color: BUYER_COLORS[b.key],
              }))} />
            </div>
          )}
        </Block>
      )}
      {showSources && (
        <Block picture span={showAds ? 5 : 12} title={t('sources.title')} sub={only(sources, currency).trim() || undefined} height="h-40" {...state(sources)}>
          {!sold.length ? nothing : (
            <div className="space-y-3">
              <ShareBar label={t('sources.title')} format={money} parts={sold.map((r) => ({
                key: r.key, name: t('withOrders', { name: words.part('marketing', r.key), count: r.values[1] ?? 0 }),
                value: r.values[0] ?? 0, color: SOURCE_COLORS[r.key] ?? 'var(--muted-foreground)',
              }))} />
              <p className="text-xs text-muted-foreground">{t('sources.credit')}</p>
            </div>
          )}
        </Block>
      )}
      {showAds && (
        <Block span={showSources ? 7 : 12} title={t('earned.title')} sub={`${t('earned.sub')}${only(ads, ads?.currency ?? null)}`} height="h-40" {...state(ads, lead)}>
          {!spend ? (
            <div className="space-y-2 text-sm">
              <p className="text-muted-foreground">{t('earned.none')}</p>
              <AreaLink hide href="/ads" className="inline-flex items-center rounded-md text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">{t('earned.open')}</AreaLink>
            </div>
          ) : (
            <div className="space-y-4">
              <MetricStrip bare label={t('earned.title')} className={showSources ? 'lg:[&>div]:grid-cols-2' : undefined} items={[
                { key: 'spend', label: words.measure('ads.spend'), value: adsFormat(ads?.totals[0] ?? null, 'money') },
                { key: 'revenue', label: words.measure('ads.revenue'), value: adsFormat(unknown ? null : ads?.totals[1] ?? null, 'money') },
                { key: 'return', label: words.measure('ads.return'), value: adsFormat(unknown ? null : ads?.totals[2] ?? null, 'ratio') },
                { key: 'lead', label: words.measure('ads.costPerLead'), value: adsFormat(lead?.totals[0] ?? null, 'money') },
              ]} />
              {campaigns.length > 0 && (
                <BarList label={t('earned.campaigns')} limit={8} rows={campaigns.map((c) => ({
                  key: c.key, name: c.name, value: c.ratio,
                  text: t('earned.row', { ratio: adsFormat(c.ratio, 'ratio'), spend: adsFormat(c.spend, 'money') }),
                }))} />
              )}
            </div>
          )}
        </Block>
      )}
    </PageGrid>
  );
}
