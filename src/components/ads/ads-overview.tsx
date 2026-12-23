'use client';

// Ads > Results: KPI tiles for the selected range and ad account, the
// daily trend (switchable metric), the split by platform and the top
// campaigns. Reads GET /api/meta-ads/overview (stored rows only). The tiles also
// show above the ads list (AdsPerformance).

import { SlidingPill } from '@/components/ui/sliding-pill';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { LoadingRows } from '@/components/ads/ads-ui';
import { AdsBreakdowns } from '@/components/ads/ads-breakdowns';
import { AdsQuality } from '@/components/ads/ads-quality';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { AdsOverview as Overview } from '@/lib/meta-ads/overview';
import {
  cpm, ctr, formatMoneyValue, formatNumber, formatPercent, PLATFORM_COLOR, PLATFORM_ORDER, ratio, type AdsRange, type PlatformKey,
} from './ads-shared';

type TrendMetric = 'spend' | 'conversationsStarted' | 'leads' | 'linkClicks' | 'impressions';
const HEADLINE_TILES = ['spend', 'conversations', 'leads', 'roas'];
const TREND: TrendMetric[] = ['spend', 'conversationsStarted', 'leads', 'linkClicks', 'impressions'];

/** The change against the previous period, or null when there is nothing to compare with. */
export function changeOf(current: number | null, previous: number | null, higherIsBetter = true): { pct: number; good: boolean } | null {
  if (current === null || previous === null || previous === 0) return null;
  const pct = ((current - previous) / previous) * 100;
  if (!Number.isFinite(pct) || Math.abs(pct) < 0.5) return null;
  return { pct, good: higherIsBetter ? pct > 0 : pct < 0 };
}

/** Spend rising or falling is neither good nor bad on its own. */
const neutral = (change: { pct: number } | null) => (change ? { pct: change.pct, good: null } : null);

/** The numbers of the range and ad account. An answer to an earlier choice is dropped. */
function useOverview(range: AdsRange, adAccountId: string | null) {
  const [data, setData] = useState<Overview | null>(null);
  const [failed, setFailed] = useState(false);
  // Kept here, so the extra numbers stay open while other dates load.
  const [more, setMore] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = ++latest.current;
    setFailed(false);
    setData(null);
    try {
      const params = new URLSearchParams({ from: range.from, to: range.to, adAccountId: adAccountId ?? 'all' });
      const res = await authFetch(`/api/meta-ads/overview?${params.toString()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const next = (await res.json()) as Overview;
      if (mine === latest.current) setData(next);
    } catch {
      if (mine === latest.current) setFailed(true);
    }
  }, [range.from, range.to, adAccountId]);
  useEffect(() => { void load(); }, [load]);
  return { data, failed, load, more, setMore };
}

/** One currency: show it; several (accounts billing differently): the spend tile lists each. */
function moneyOf(data: Overview) {
  const currency = data.spendByCurrency.length === 1 ? data.spendByCurrency[0].currency : null;
  const mixed = data.spendByCurrency.length > 1;
  return { currency, mixed, money: (v: number | null) => (mixed ? '-' : formatMoneyValue(v, currency)) };
}

/** Four headline numbers; the rest open with "More metrics". On Results and above the ads list. */
function OverviewTiles({ data, to, several = false, more, setMore }: { data: Overview; /** The last day of the range. */ to: string;
  /** A fixed range over more than one ad account: people cannot be added up. */ several?: boolean; more: boolean; setMore: (more: boolean) => void }) {
  const t = useTranslations('Ads.overview');
  const { totals } = data;
  const { currency, mixed, money } = moneyOf(data);
  // Return on ad spend: revenue in the spend's own currency / spend (none across currencies).
  const sameCurrency = !mixed && currency ? data.revenueByCurrency.find((r) => r.currency === currency) : undefined;
  const roas = sameCurrency && totals.spend > 0 ? sameCurrency.revenue / totals.spend : null;
  // Numbers that stop before the range does would look like a fall.
  const behind = !data.insightsSyncedAt || data.insightsSyncedAt.slice(0, 10) < to;
  const prev = behind ? null : data.previous?.totals ?? null;
  const tiles: { key: string; label: string; value: string; hint?: string; change?: { pct: number; good: boolean | null } | null }[] = [
    { key: 'spend', label: t('spend'), value: mixed ? data.spendByCurrency.map((c) => formatMoneyValue(c.spend, c.currency, true)).join(' · ') : formatMoneyValue(totals.spend, currency, true),
      change: mixed || !prev ? null : neutral(changeOf(totals.spend, prev.spend)) },
    { key: 'reach', label: t('reach'), value: formatNumber(data.reach), hint: data.reach === null ? t(several ? 'reachOneAccount' : 'reachHint') : data.frequency !== null ? t('frequency', { value: data.frequency.toFixed(2) }) : undefined },
    { key: 'impressions', label: t('impressions'), value: formatNumber(totals.impressions), change: prev && changeOf(totals.impressions, prev.impressions) },
    { key: 'ctr', label: t('ctr'), value: formatPercent(ctr(totals.clicks, totals.impressions)), hint: t('clicks', { count: totals.clicks }), change: prev && changeOf(ctr(totals.clicks, totals.impressions), ctr(prev.clicks, prev.impressions)) },
    { key: 'conversations', label: t('conversations'), value: formatNumber(totals.conversationsStarted), hint: t('inBodhinox', { count: data.conversationsInBodhinox }), change: prev && changeOf(totals.conversationsStarted, prev.conversationsStarted) },
    { key: 'leads', label: t('leads'), value: formatNumber(totals.leads), change: prev && changeOf(totals.leads, prev.leads) },
    { key: 'linkClicks', label: t('linkClicks'), value: formatNumber(totals.linkClicks), hint: t('cpm', { value: money(cpm(totals.spend, totals.impressions)) }), change: prev && changeOf(totals.linkClicks, prev.linkClicks) },
    {
      key: 'revenue', label: t('revenue'),
      value: data.revenueByCurrency.length ? data.revenueByCurrency.map((r) => formatMoneyValue(r.revenue, r.currency, true)).join(' · ') : '-',
      hint: t('sales', { count: data.revenueByCurrency.reduce((sum, r) => sum + r.sales, 0) }),
    },
    { key: 'roas', label: t('roas'), value: roas === null ? '-' : t('roasValue', { value: roas.toFixed(2) }), hint: t('roasHint') },
  ];

  // One panel; each cell draws its own top and start line, tucked under the panel's edge.
  return (
    <div className="border-separator bg-grouped-surface overflow-hidden rounded-group border">
    <dl className="grid grid-cols-2 max-[359px]:grid-cols-1 lg:grid-cols-4">
      {tiles.filter((tile) => more || HEADLINE_TILES.includes(tile.key)).map((tile) => (
        <div key={tile.key} className="border-separator -ms-px -mt-px min-w-0 border-s border-t px-4 py-4 sm:px-5">
          <dt className="truncate text-[13px] font-medium text-muted-foreground">{tile.label}</dt>
          <dd className="mt-1 text-xl leading-8 font-semibold tracking-tight [overflow-wrap:anywhere] tabular-nums text-foreground sm:text-[28px]">{tile.value}</dd>
          {tile.change && (
            <dd className={cn('mt-0.5 text-xs font-medium', tile.change.good === null ? 'text-muted-foreground' : tile.change.good ? 'text-emerald-700 dark:text-emerald-300' : 'text-destructive')} data-testid="ads-tile-change">
              {t(tile.change.pct > 0 ? 'changeUp' : 'changeDown', { value: Math.abs(tile.change.pct).toFixed(0) })}
            </dd>
          )}
          {tile.hint && <dd className="mt-0.5 text-xs text-muted-foreground">{tile.hint}</dd>}
        </div>
      ))}
    </dl>
    <button type="button" aria-expanded={more} onClick={() => setMore(!more)}
      className="border-separator flex min-h-11 w-full cursor-pointer items-center justify-center gap-1 border-t text-[13px] font-medium text-primary outline-none transition-colors duration-150 hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
      {more ? t('fewerMetrics') : t('moreMetrics')}
      <ChevronDown aria-hidden className={cn('size-3.5 transition-transform duration-200', more && 'rotate-180')} />
    </button>
    </div>
  );
}

/** The numbers above the ads list: the same tiles as Results. */
export function AdsPerformance({ range, adAccountId }: { range: AdsRange; adAccountId: string | null }) {
  const t = useTranslations('Ads.overview');
  const { formatWith } = useWorkspaceTime();
  const tAds = useTranslations('Ads');
  const { data, failed, load, more, setMore } = useOverview(range, adAccountId);
  return (
    <section data-support-area="ads.performance" data-testid="ads-performance" aria-labelledby="ads-performance-title" className="space-y-3">
      <h2 id="ads-performance-title" className="sr-only">{t('performance')}</h2>
      {failed ? <InlineError message={tAds('loadFailed')} onRetry={() => void load()} />
        : data ? <>
          {/* One account that ran ads has its reach stored, so without it these are several accounts. */}
          <OverviewTiles data={data} to={range.to} several={!adAccountId && range.preset !== 'custom' && data.totals.impressions > 0} more={more} setMore={setMore} />
          <p className="text-xs text-muted-foreground">{data.insightsSyncedAt ? t('syncedAt', { time: formatWith(data.insightsSyncedAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('neverSynced')}</p>
        </>
        // About the size of the tiles, so the list below stays put.
        : <div role="status" aria-label={t('loading')} className="h-[170px] rounded-group border border-separator bg-grouped-surface motion-safe:animate-pulse max-lg:h-[285px]" />}
    </section>
  );
}

export function AdsOverview({ range, adAccountId, onlyAccount }: { range: AdsRange; adAccountId: string | null; onlyAccount?: string | null }) {
  const t = useTranslations('Ads.overview');
  const { formatWith } = useWorkspaceTime();
  const tAds = useTranslations('Ads');
  const tPlatform = useTranslations('Ads.platforms');
  const { data, failed, load, more, setMore } = useOverview(range, adAccountId);
  const [metric, setMetric] = useState<TrendMetric>('spend');
  // The trend is one tab stop; the arrow keys move between its days.
  const [focusDay, setFocusDay] = useState(0);

  if (failed) {
    return (
      <div className="flex items-center gap-2 text-sm text-destructive">
        {tAds('loadFailed')}
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{tAds('retry')}</Button>
      </div>
    );
  }
  if (!data) return <LoadingRows rows={4} label={t('loading')} />;

  const { totals } = data;
  const { money, mixed } = moneyOf(data);
  const empty = totals.impressions === 0 && totals.spend === 0 && data.conversationsInBodhinox === 0;

  // Amounts in different currencies cannot be added up into one bar.
  const noTrend = mixed && metric === 'spend';
  const values = data.daily.map((d) => d[metric]);
  const peak = Math.max(0, ...values);
  const max = peak || 1;
  const fmt = (v: number) => (metric === 'spend' ? money(v) : v.toLocaleString());
  const total = fmt(values.reduce((a, b) => a + b, 0));
  const platformTotal = data.platforms.reduce((sum, p) => sum + p.impressions, 0);
  const platforms = PLATFORM_ORDER.map((key) => data.platforms.find((p) => p.platform === key)).filter((p): p is Overview['platforms'][number] => !!p);

  const topSpend = Math.max(0, ...data.topCampaigns.map((c) => c.spend));
  const oneCurrency = data.topCampaigns.every((c) => c.currency === data.topCampaigns[0].currency);

  return (
    <div data-support-area="ads.overview" className="space-y-8" data-testid="ads-overview">
      {empty && <p className="rounded-xl border border-dashed border-border bg-card px-4 py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>}

      <OverviewTiles data={data} to={range.to} several={!!onlyAccount && range.preset !== 'custom'} more={more} setMore={setMore} />

      <section aria-labelledby="ads-trend-title" className="space-y-3">
        <h2 id="ads-trend-title" className="text-xl font-semibold tracking-tight text-foreground">{t('trend')}</h2>
        <div className="rounded-group border border-separator bg-grouped-surface p-5">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[13px] text-muted-foreground">{t(`metrics.${metric}`)}</p>
              <p className="text-[28px] font-semibold tracking-tight [overflow-wrap:anywhere] tabular-nums text-foreground">{total}</p>
            </div>
            <div role="tablist" aria-label={t('metric')} className="relative flex flex-wrap gap-0.5 rounded-xl bg-muted p-[3px]">
              <SlidingPill />
              {TREND.map((m) => (
                <button key={m} type="button" role="tab" aria-selected={metric === m} onClick={() => setMetric(m)}
                  className={cn('h-7 rounded-[9px] px-2.5 text-xs font-medium outline-none transition-colors duration-150 focus-visible:ring-3 focus-visible:ring-ring/50',
                    metric === m ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>
                  {t(`metrics.${m}`)}
                </button>
              ))}
            </div>
          </div>
          {noTrend ? <p className="py-6 text-sm text-muted-foreground">{t('trendMixed')}</p> : (
          <figure className="space-y-1.5">
            <p aria-hidden className="min-h-4 text-end text-xs tabular-nums text-muted-foreground">{peak > 0 && fmt(peak) !== '-' && fmt(peak)}</p>
            <div className="relative h-40">
              <div aria-hidden className="pointer-events-none absolute inset-0">
                {['top-0', 'top-1/2', 'bottom-0'].map((at) => <div key={at} className={cn('absolute inset-x-0 border-t border-separator', at)} />)}
              </div>
              <div className="absolute inset-0 flex items-end gap-[2px]" role="img"
                aria-label={t('trendLabel', { metric: t(`metrics.${metric}`), total })}>
                {data.daily.map((d) => (
                  <div key={d.day} className="flex h-full min-w-0 flex-1 flex-col justify-end">
                    <div className="rounded-t-[4px] bg-primary" style={{ height: `${Math.max(d[metric] > 0 ? 3 : 0, (d[metric] / max) * 100)}%` }} />
                  </div>
                ))}
              </div>
              {/* Over the picture, not inside it: an image role cannot hold buttons. */}
              <div className="absolute inset-0 flex gap-[2px]">
                {data.daily.map((d, i) => (
                  <Tooltip key={d.day}>
                    <TooltipTrigger delay={60} closeDelay={0} type="button" aria-label={`${d.day}: ${fmt(d[metric])}`}
                      tabIndex={i === Math.min(focusDay, data.daily.length - 1) ? 0 : -1}
                      onFocus={() => setFocusDay(i)}
                      onKeyDown={(e) => {
                        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                        e.preventDefault();
                        const forward = (e.key === 'ArrowRight') !== (getComputedStyle(e.currentTarget).direction === 'rtl');
                        const next = forward ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
                        (next as HTMLElement | null)?.focus();
                      }}
                      className="min-w-0 flex-1 rounded-sm outline-none hover:bg-foreground/5 focus-visible:ring-3 focus-visible:ring-ring/50" />
                    <TooltipContent>{d.day}: {fmt(d[metric])}</TooltipContent>
                  </Tooltip>
                ))}
              </div>
            </div>
            <figcaption className="flex justify-between text-xs tabular-nums text-muted-foreground">
              {/* Noon, so the day stays the same in the workspace's time zone. */}
              {[data.daily[0], data.daily[data.daily.length - 1]].map((d, i) => d && <span key={i}>{formatWith(`${d.day}T12:00:00Z`, { month: 'short', day: 'numeric' })}</span>)}
            </figcaption>
          </figure>
          )}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
        <section aria-labelledby="ads-platforms-title" className="row-span-2 grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-3">
          <div>
            <h2 id="ads-platforms-title" className="text-xl font-semibold tracking-tight text-foreground">{t('platforms')}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{t('platformsHint')}</p>
          </div>
          <div className="rounded-group border border-separator bg-grouped-surface p-5">
            {platforms.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('noPlatforms')}</p>
            ) : (
              <>
                <div className={cn('flex h-3 gap-0.5 overflow-hidden rounded-full', !platformTotal && 'bg-muted')} aria-hidden>
                  {platforms.filter((p) => p.impressions > 0).map((p) => (
                    <div key={p.platform} className={cn('basis-0', PLATFORM_COLOR[p.platform as PlatformKey])} style={{ flexGrow: p.impressions }} />
                  ))}
                </div>
                {/* A phone reads each platform as two lines; the table needs a wider page. */}
                <ul className="divide-separator mt-2 -mb-2.5 divide-y sm:hidden">
                  {platforms.map((p) => (
                    <li key={p.platform} className="py-2.5 tabular-nums">
                      <div className="flex flex-wrap items-center justify-between gap-x-3">
                        <span className="flex items-center gap-2 text-[15px]">
                          <span className={cn('size-2.5 shrink-0 rounded-full', PLATFORM_COLOR[p.platform as PlatformKey])} aria-hidden />
                          {tPlatform(p.platform)}
                        </span>
                        <span className="text-sm font-medium text-foreground">{money(p.spend)}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {t('impressions')} {formatNumber(p.impressions)} · {t('chatsAndLeads')} {formatNumber(p.conversationsStarted + p.leads)}
                      </p>
                    </li>
                  ))}
                </ul>
                <div className="mt-4 overflow-x-auto max-sm:hidden">
                <table className="w-full text-sm [&_td:not(:first-child)]:ps-3 [&_th:not(:first-child)]:ps-3">
                  <thead className="text-start text-xs text-muted-foreground">
                    <tr>
                      <th className="pb-2 text-start font-medium">{t('platform')}</th>
                      <th className="pb-2 text-end font-medium">{t('spend')}</th>
                      <th className="pb-2 text-end font-medium">{t('impressions')}</th>
                      <th className="pb-2 text-end font-medium">{t('chatsAndLeads')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {platforms.map((p) => (
                      <tr key={p.platform} className="border-t border-separator">
                        <td className="py-3 text-[15px]">
                          <span className="flex items-center gap-2">
                            <span className={cn('size-2.5 shrink-0 rounded-full', PLATFORM_COLOR[p.platform as PlatformKey])} aria-hidden />
                            {tPlatform(p.platform)}
                          </span>
                        </td>
                        <td className="py-3 text-end font-medium tabular-nums text-foreground">{money(p.spend)}</td>
                        <td className="py-3 text-end font-medium tabular-nums text-foreground">{formatNumber(p.impressions)}</td>
                        <td className="py-3 text-end font-medium tabular-nums text-foreground">{formatNumber(p.conversationsStarted + p.leads)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              </>
            )}
          </div>
        </section>

        <section aria-labelledby="ads-top-title" className="row-span-2 grid min-w-0 grid-cols-1 grid-rows-subgrid gap-y-3">
          <h2 id="ads-top-title" className="text-xl font-semibold tracking-tight text-foreground">{t('topCampaigns')}</h2>
          <div className="rounded-group border border-separator bg-grouped-surface px-5 py-2">
            {data.topCampaigns.length === 0 ? (
              <p className="py-3 text-sm text-muted-foreground">{t('noCampaigns')}</p>
            ) : (
              <ol className="divide-separator divide-y">
                {data.topCampaigns.map((c, i) => {
                  const results = c.conversationsStarted + c.leads;
                  return (
                    <li key={c.id} className="flex items-center gap-3 py-3">
                      <span aria-hidden className="w-5 shrink-0 text-[13px] tabular-nums text-muted-foreground">{i + 1}</span>
                      <div className="min-w-0 flex-1">
                        <p title={c.name ?? c.id} className="text-[15px] font-medium text-foreground max-sm:wrap-anywhere sm:truncate">{c.name ?? c.id}</p>
                        {/* On a phone the amount goes under the name, so neither is cut. */}
                        <p className="text-xs text-muted-foreground">
                          <span className="font-semibold text-foreground tabular-nums sm:hidden">{formatMoneyValue(c.spend, c.currency)}</span>
                          {results > 0 && (
                            <>
                              <span className="sm:hidden"> · </span>
                              {t('campaignResults', { results, cost: formatMoneyValue(ratio(c.spend, results), c.currency) })}
                            </>
                          )}
                        </p>
                        {oneCurrency && topSpend > 0 && (
                          <div aria-hidden className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted">
                            <div className="h-full rounded-full bg-primary" style={{ width: `${(c.spend / topSpend) * 100}%` }} />
                          </div>
                        )}
                      </div>
                      <span className="shrink-0 text-sm font-semibold tabular-nums max-sm:hidden">{formatMoneyValue(c.spend, c.currency)}</span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </section>
      </div>

      <AdsQuality range={range} adAccountId={adAccountId} />
      <AdsBreakdowns range={range} adAccountId={adAccountId} onlyAccount={onlyAccount} />

      <p className="text-xs text-muted-foreground">
        {data.insightsSyncedAt ? t('syncedAt', { time: formatWith(data.insightsSyncedAt, { dateStyle: 'medium', timeStyle: 'short' }) }) : t('neverSynced')}
      </p>
    </div>
  );
}
