'use client';

// "From ad to customer": for each ad, the chats it started in Bodhinox, how
// many your team or a bot answered, the deals opened afterwards and the deals
// won, with cost per chat and per won deal, and cost per qualified lead while
// the rows carry it (backlog 314). Without deal figures in the rows (a member
// without the area Deals) their columns and lines are left out. From Bodhinox's own records
// (GET /api/meta-ads/quality), beside the ad's stored spend.

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { ChatQualityRow } from '@/lib/meta-ads/reports';
import { cn } from '@/lib/utils';
import { formatMoneyValue, formatPercent, ratio, type AdsRange } from './ads-shared';
import { LoadingRows, MetricHeader } from './ads-ui';

export function AdsQuality({ range, adAccountId }: { range: AdsRange; adAccountId: string | null }) {
  const t = useTranslations('Ads.quality');
  const tAds = useTranslations('Ads');
  const [rows, setRows] = useState<ChatQualityRow[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    setRows(null);
    try {
      const params = new URLSearchParams({ from: range.from, to: range.to });
      if (adAccountId) params.set('adAccountId', adAccountId);
      const res = await authFetch(`/api/meta-ads/quality?${params.toString()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setRows(((await res.json()) as { rows: ChatQualityRow[] }).rows);
    } catch {
      setFailed(true);
    }
  }, [range.from, range.to, adAccountId]);

  useEffect(() => { void load(); }, [load]);

  const shown = (rows ?? []).filter((r) => r.chats > 0 || r.spend > 0).slice(0, 15);
  const withDeals = shown.some((r) => r.deals !== undefined);
  const withQualified = shown.some((r) => r.qualified !== undefined);
  const pct = (part: number, whole: number) => formatPercent(whole > 0 ? (part / whole) * 100 : null);

  return (
    <section aria-labelledby="ads-quality-title" className="space-y-3" data-testid="ads-quality">
      <div>
        <h2 id="ads-quality-title" className="text-xl font-semibold tracking-tight text-foreground">{t('title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t('blurb')}</p>
      </div>
      {/* The loading rows are a card of their own, so they take the panel's place. */}
      {!rows && !failed ? <LoadingRows rows={3} /> : (
      <div className="rounded-group border border-separator bg-grouped-surface p-5">
        {failed && (
          <div className="flex items-center gap-2 text-sm text-destructive">
            {tAds('loadFailed')}
            <Button type="button" variant="outline" size="sm" onClick={() => void load()}>{tAds('retry')}</Button>
          </div>
        )}
        {rows && shown.length === 0 && <p className="text-sm text-muted-foreground">{t('empty')}</p>}
        {/* A phone reads each ad as two lines; the table needs a wider page. */}
        {shown.length > 0 && (
          <ul className="divide-separator -my-2.5 divide-y sm:hidden">
            {shown.map((r) => (
              <li key={r.adId} className="flex items-start justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium wrap-break-word text-foreground">{r.name ?? r.adId}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {[[t('chats'), r.chats], [t('replied'), r.replied], [t('deals'), r.deals], [t('won'), r.won]].filter(([, n]) => n !== undefined).map(([label, n]) => `${label} ${n!.toLocaleString()}`).join(' · ')}
                  </p>
                  {r.chats > 0 && <p className="text-xs text-muted-foreground tabular-nums">{t('costPerChat')} {formatMoneyValue(ratio(r.spend || null, r.chats), r.currency)}</p>}
                  {!!r.qualified && <p className="text-xs text-muted-foreground tabular-nums">{t('costPerQualified')} {formatMoneyValue(ratio(r.spend || null, r.qualified), r.currency)} · {t('people', { count: r.qualified })}</p>}
                  {!!r.won && <p className="text-xs text-muted-foreground tabular-nums">{t('costPerWon')} {formatMoneyValue(ratio(r.spend || null, r.won), r.currency)}</p>}
                </div>
                <span className="shrink-0 text-sm font-semibold tabular-nums">{r.spend ? formatMoneyValue(r.spend, r.currency) : '-'}</span>
              </li>
            ))}
          </ul>
        )}
        {shown.length > 0 && (
          // Wider with the extra column, so the keyboard can scroll it too.
          <div className={cn('overflow-x-auto max-sm:hidden', withQualified && 'outline-none focus-visible:ring-2 focus-visible:ring-ring')}
            {...(withQualified && { tabIndex: 0, role: 'group', 'aria-labelledby': 'ads-quality-title' })}>
            <table className={cn('w-full text-sm', withQualified ? 'min-w-[900px]' : 'min-w-[720px]')}>
              <thead className="text-start text-xs text-muted-foreground">
                <tr>
                  <th className="py-1.5 pe-3 text-start font-medium">{t('ad')}</th>
                  <th className="py-1.5 pe-3 text-end font-medium">{t('spend')}</th>
                  <th className="py-1.5 pe-3 text-end font-medium"><MetricHeader label={t('chats')} help={t('help.chats')} /></th>
                  <th className="py-1.5 pe-3 text-end font-medium"><MetricHeader label={t('replied')} help={t('help.replied')} /></th>
                  {withDeals && <th className="py-1.5 pe-3 text-end font-medium"><MetricHeader label={t('deals')} help={t('help.deals')} /></th>}
                  {withDeals && <th className="py-1.5 pe-3 text-end font-medium">{t('won')}</th>}
                  <th className="py-1.5 pe-3 text-end font-medium">{t('costPerChat')}</th>
                  {withQualified && <th className="py-1.5 pe-3 text-end font-medium">{t('costPerQualified')}</th>}
                  {withDeals && <th className="py-1.5 text-end font-medium">{t('costPerWon')}</th>}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.adId} className="border-t border-separator">
                    <td className="max-w-[16rem] py-2 pe-3"><span className="block truncate text-[15px] font-medium text-foreground">{r.name ?? r.adId}</span></td>
                    <td className="py-2 pe-3 text-end tabular-nums">{r.spend ? formatMoneyValue(r.spend, r.currency) : '-'}</td>
                    <td className="py-2 pe-3 text-end tabular-nums">{r.chats.toLocaleString()}</td>
                    <td className="py-2 pe-3 text-end tabular-nums">{r.replied.toLocaleString()} <span className="text-xs text-muted-foreground">{pct(r.replied, r.chats)}</span></td>
                    {withDeals && <td className="py-2 pe-3 text-end tabular-nums">{r.deals?.toLocaleString()}</td>}
                    {withDeals && <td className="py-2 pe-3 text-end font-semibold tabular-nums">{r.won?.toLocaleString()}</td>}
                    <td className="py-2 pe-3 text-end tabular-nums">{formatMoneyValue(ratio(r.spend || null, r.chats), r.currency)}</td>
                    {withQualified && <td className="py-2 pe-3 text-end tabular-nums">{formatMoneyValue(ratio(r.spend || null, r.qualified), r.currency)} <span className="text-xs text-muted-foreground">{t('people', { count: r.qualified ?? 0 })}</span></td>}
                    {withDeals && <td className="py-2 text-end tabular-nums">{formatMoneyValue(ratio(r.spend || null, r.won), r.currency)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {withQualified && <p className="mt-4 text-sm text-muted-foreground">{t('qualifiedNote')}</p>}
      </div>
      )}
    </section>
  );
}
