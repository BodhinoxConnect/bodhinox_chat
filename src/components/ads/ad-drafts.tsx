'use client';

// "Ads created in Bodhinox": the latest ads made from the Create ad dialog
// with their progress (campaign -> ad set -> creative -> ad). It refreshes
// while one is still being made. An 'unknown' one (Meta's answer was unclear)
// can be re-checked (a read at Meta) or discarded; a failed one discarded.
// A created one can be duplicated (a paused copy) or get an A/B variant (a
// second ad in its ad set). Edit and A/B need an image ad: they carry one image.

import { useCallback, useEffect, useState } from 'react';
import { Copy, ExternalLink, FlaskConical, Loader2, Megaphone, Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { AdDraftDto } from '@/lib/meta-ads/create';
import { formatMoneyValue, runTimesText, startsNewAd } from './ads-shared';
import { AdsList, AdsRow, LoadingRows, type RowAction } from './ads-ui';
import { AdVariantDialog } from './ad-variant-dialog';
import { isCurrencyCode } from '@/lib/commerce/money';
import { formatMoney } from '@/lib/format/money';

const POLL_MS = 5_000;
const MAX_POLLS = 60;

export function AdDrafts({ canManage, refreshKey, onToCheck, onTryAgain }: {
  canManage: boolean; refreshKey: number;
  /** How many failed or need a check. */
  onToCheck?: (count: number) => void;
  /** Opens Add ad filled in with a failed ad's choices. */
  onTryAgain?: (draft: AdDraftDto) => void;
}) {
  const t = useTranslations('Ads.drafts');
  const tAds = useTranslations('Ads');
  const { formatWith } = useWorkspaceTime();
  const locale = useLocale();
  const [drafts, setDrafts] = useState<AdDraftDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [variantOf, setVariantOf] = useState<{ draft: AdDraftDto; replace: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/meta-ads/drafts', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setDrafts(((await res.json()) as { drafts: AdDraftDto[] }).drafts);
      setFailed(false);
    } catch {
      setFailed(true);
      // Keep what is shown; the next refresh tries again.
    }
  }, []);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const running = drafts?.some((d) => d.status === 'queued') ?? false;
  useEffect(() => {
    if (!running) return;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > MAX_POLLS) clearInterval(timer);
      else void load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running, load]);

  const act = async (draft: AdDraftDto, action: 'recheck' | 'discard' | 'duplicate') => {
    setBusy(draft.id);
    try {
      const res = await authFetch('/api/meta-ads/drafts', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, id: draft.id }),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error);
      const next = ((await res.json()) as { draft: AdDraftDto }).draft;
      if (action === 'duplicate') {
        setDrafts((list) => [next, ...(list ?? [])]);
        toast.success(t('duplicated'));
        return;
      }
      setDrafts((list) => list?.map((d) => (d.id === next.id ? next : d)) ?? null);
      if (action === 'recheck') toast.message(next.status === 'unknown' ? t('stillUnknown') : t('found'));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      const known = code === 'over_budget_cap' && draft.totalBudget !== null ? 'over_total_cap' : code;
      toast.error(['limit_needed', 'currency_not_supported', 'end_date_passed', 'no_scheduled_time', 'over_total_cap', 'pixel_not_available'].includes(known) ? tAds(`create.errors.${known}`) : t('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  const toCheck = drafts?.filter((d) => d.status === 'unknown' || d.status === 'failed').length ?? 0;
  useEffect(() => { onToCheck?.(toCheck); }, [toCheck, onToCheck]);

  if (!drafts) return failed ? <InlineError message={tAds('loadFailed')} onRetry={() => void load()} /> : <LoadingRows rows={3} />;
  if (drafts.length === 0) return <EmptyState icon={Megaphone} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />;
  const budget = (d: AdDraftDto) => {
    const minor = d.totalBudget ?? d.dailyBudget ?? 0;
    const amount = d.currency && isCurrencyCode(d.currency) ? formatMoney(minor, d.currency, { locale: 'en' }) : formatMoneyValue(minor / 100, null);
    return d.totalBudget === null ? t('perDay', { amount }) : tAds('manage.total', { amount });
  };

  const menu = (d: AdDraftDto): RowAction[] => {
    if (d.status !== 'created') return [];
    const actions: RowAction[] = [];
    if (canManage) {
      if (d.adsetId && d.adId && d.format === 'image') {
        actions.push({ label: t('edit'), icon: <Pencil className="size-3.5" />, onSelect: () => setVariantOf({ draft: d, replace: true }) });
      }
      actions.push({ label: t('duplicate'), icon: <Copy className="size-3.5" />, disabled: busy === d.id, onSelect: () => void act(d, 'duplicate') });
      if (d.adsetId && d.format === 'image') {
        actions.push({ label: t('variant'), icon: <FlaskConical className="size-3.5" />, onSelect: () => setVariantOf({ draft: d, replace: false }) });
      }
    }
    if (d.adId) {
      actions.push({
        label: t('openInAdsManager'), icon: <ExternalLink className="size-3.5" />, onSelect: () => {},
        href: `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${encodeURIComponent(d.adAccountId)}&selected_ad_ids=${encodeURIComponent(d.adId)}`,
      });
    }
    return actions;
  };
  // Meta's own numbers stay; our codes are shown in words.
  const failedWhy = ({ lastErrorCode: code, totalBudget }: AdDraftDto) =>
    code && /^[\d:]+$/.test(code) ? t('failedWhy', { code })
      : code === 'over_budget_cap' && totalBudget === null ? tAds('create.errors.over_budget_cap')
      : t.has(`failedReasons.${code}`) ? t(`failedReasons.${code}`) : t('failedReasons.other');
  // A created or removed ad has nothing wrong with it: its status is plain text, not a chip.
  const quiet = (d: AdDraftDto) =>
    d.status === 'created' ? (d.publish ? t('createdLive') : t('createdPaused'))
      : d.status === 'discarded' ? t('status.discarded')
      : null;

  return (
    <div data-support-area="ads.campaigns.drafts" className="space-y-2">
      <AdsList title={t('title')} data-testid="ad-drafts">
        {drafts.map((d) => (
          <AdsRow
            key={d.id}
            leading={d.imageUrl
              // Meta's image URL from the upload.
              // eslint-disable-next-line @next/next/no-img-element
              ? <img src={d.imageUrl} alt="" className="size-10 shrink-0 rounded-md border border-border object-cover" referrerPolicy="no-referrer" />
              : <span className="size-10 shrink-0 rounded-md bg-muted" aria-hidden />}
            name={d.name}
            badge={(d.variantOf || !quiet(d)) && (
              <>
                {d.variantOf && <span className="rounded-full bg-violet-500/10 px-2 py-0.5 text-xs font-medium text-violet-700 dark:text-violet-300">{t('variantBadge')}</span>}
                {!quiet(d) && (
                  <span className={cn('rounded-full px-2 py-0.5 text-xs font-medium',
                    d.status === 'failed' ? 'bg-destructive/10 text-destructive'
                      : d.status === 'unknown' ? 'bg-amber-500/10 text-amber-700 dark:text-amber-300'
                      : 'bg-muted text-muted-foreground')}>
                    {d.status === 'queued' && <Loader2 className="me-1 inline size-3 animate-spin" />}
                    {d.status === 'queued' ? t('making', { step: t(`steps.${d.step}`) })
                      : d.status === 'failed' ? t('status.failed')
                      : t(`status.${d.status}`)}
                  </span>
                )}
              </>
            )}
            detail={[d.status === 'failed' && failedWhy(d), t(`kinds.${d.sales ? 'website_sales' : d.kind}`), budget(d), d.runTimes && runTimesText(locale, d.runTimes), quiet(d), formatWith(d.createdAt, { dateStyle: 'medium', timeStyle: 'short' })].filter(Boolean).join(' · ')}
            action={canManage && (d.status === 'unknown' || d.status === 'failed') ? (
              <>
                {d.status === 'failed' && onTryAgain && startsNewAd(d) && (
                  <Button type="button" size="sm" variant="outline" onClick={() => onTryAgain(d)}>{t('tryAgain')}</Button>
                )}
                {d.status === 'unknown' && (
                  <Button type="button" size="sm" variant="outline" disabled={busy === d.id} onClick={() => void act(d, 'recheck')}>{t('recheck')}</Button>
                )}
                <Button type="button" size="sm" variant="ghost" disabled={busy === d.id} onClick={() => void act(d, 'discard')}>{t('discard')}</Button>
              </>
            ) : undefined}
            actions={menu(d)}
            actionsLabel={tAds('actionsFor', { name: d.name })}
          />
        ))}
      </AdsList>
      {drafts.some((d) => d.status === 'unknown') && <p className="text-xs text-muted-foreground">{t('unknownHelp')}</p>}
      {variantOf && (
        <AdVariantDialog source={variantOf.draft} replace={variantOf.replace} onClose={() => setVariantOf(null)}
          onCreated={(draft) => { setDrafts((list) => [draft, ...(list ?? [])]); setVariantOf(null); }} />
      )}
    </div>
  );
}
