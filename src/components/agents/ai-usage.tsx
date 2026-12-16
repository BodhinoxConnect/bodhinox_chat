'use client';
import { authFetch } from "@/lib/auth/client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { BarChart3, BookOpen, Bot, Download, KeyRound, Sparkles } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Skeleton } from '@/components/dashboard/skeleton';
import { RunOut } from '@/components/ai/run-out';
import { BarChart } from '@/components/tremor/bar-chart';
import { formatCompactNumber } from '@/lib/currency';
import { cn } from '@/lib/utils';
import { format, parseISO } from 'date-fns';
import type { UsageFeature, UsageSummary } from '@/lib/ai/usage-summary';

const FEATURES: { key: UsageFeature; icon: typeof Bot }[] = [
  { key: 'replies', icon: Bot },
  { key: 'helpers', icon: Sparkles },
  { key: 'knowledge', icon: BookOpen },
];

/** Share of a limit, rounded down, for the meter (0 when unlimited). */
export function sharePct(used: number, limit: number | null): number {
  if (limit === null || limit <= 0) return 0;
  return Math.floor((used / limit) * 100);
}

/** The bar under a "used of limit" number; nothing when the limit is unlimited. */
function Meter({ used, limit, label }: { used: number; limit: number | null; label: string }) {
  if (limit === null) return null;
  const pct = sharePct(used, limit);
  return (
    <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={Math.min(100, pct)} aria-label={label}>
      <i className={cn('block h-full rounded-full transition-[width] duration-300', pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary')}
        style={{ width: `${Math.min(100, pct)}%` }} />
    </div>
  );
}

/**
 * This month's AI usage for workspace admins: credits used of the plan (plus
 * packs), tokens used of the cap, by feature, by day and by model, which key
 * the AI runs on, and a CSV download. Credits and tokens only, never money
 * (GET /api/ai/usage). Admin-only, mirroring the `ai_usage_log` SELECT policy;
 * renders nothing for other roles.
 */
export function AiUsageCard() {
  const t = useTranslations('AiUsage');
  const formatter = useFormatter();
  const { accountId, accountRole, profileLoading } = useAuth();
  const canView = accountRole ? canEditSettings(accountRole) : false;

  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<UsageSummary | null>(null);
  // The request failed: what happened, then Retry (never a skeleton forever).
  const [failed, setFailed] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const loadedRef = useRef<string | null>(null);

  const fetchUsage = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    try {
      const res = await authFetch('/api/ai/usage', { cache: 'no-store' });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        setFailed(true);
        setData(null);
        return;
      }
      setData(json as UsageSummary);
    } catch {
      setFailed(true);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!canView || !accountId) return;
    // Refetch on account switch.
    if (loadedRef.current === accountId) return;
    loadedRef.current = accountId;
    void fetchUsage();
  }, [canView, accountId, fetchUsage]);

  const downloadCsv = useCallback(async () => {
    setDownloading(true);
    try {
      const res = await authFetch('/api/ai/usage?format=csv', { cache: 'no-store' });
      if (!res.ok) throw new Error('download failed');
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'ai-usage.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      setFailed(true);
    } finally {
      setDownloading(false);
    }
  }, []);

  if (profileLoading || !canView) return null;

  const tokensLabel = t('chartTokens');
  const knowledgeLabel = t('chartKnowledge');
  const chartData = data?.daily.map((d) => ({
    day: format(parseISO(d.date), 'MMM d'),
    [tokensLabel]: d.tokens,
    [knowledgeLabel]: d.knowledge_tokens,
  })) ?? [];
  const hasUsage = !!data && (data.daily.some((d) => d.calls > 0) || data.credits.used > 0 || data.tokens.used > 0);
  const number = (n: number) => formatter.number(n);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-[17px] font-semibold"><BarChart3 className="h-4 w-4 text-primary" aria-hidden /> {t('title')}</h2>
          <p className="text-[13px] text-muted-foreground">
            {data ? t('period', { date: formatter.dateTime(new Date(data.period.resets_at), { day: 'numeric', month: 'short' }) }) : t('description')}
          </p>
        </div>
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={downloading || !data} onClick={() => void downloadCsv()}>
          <Download aria-hidden />{t('download')}
        </Button>
      </div>

      {failed ? (
        <InlineError message={t('loadFailed')} onRetry={() => void fetchUsage()} />
      ) : loading || !data ? (
        <Skeleton className="h-[260px] w-full" />
      ) : (
        <>
          <GroupedList footer={t(`keyHint.${data.key}`)}>
            <GroupedListRow leading={<KeyRound className="size-4 text-muted-foreground" aria-hidden />} title={t(`key.${data.key}`)} />
          </GroupedList>

          <div className="grid gap-3 sm:grid-cols-2">
            <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4" aria-labelledby="ai-usage-credits">
              <h3 id="ai-usage-credits" className="text-[13px] font-medium text-muted-foreground">{t('credits')}</h3>
              <p className="tabular-nums">
                <strong className="text-[26px] font-bold tracking-tight">{number(data.credits.used)}</strong>{' '}
                <span className="text-sm text-muted-foreground">
                  {data.credits.limit === null ? t('unlimited') : t('ofLimit', { limit: number(data.credits.limit) })}
                </span>
              </p>
              <Meter used={data.credits.used} limit={data.credits.limit} label={t('credits')} />
              <RunOut at={data.credits.runs_out_at} text={(date) => t('creditsRunOut', { date })} />
              {data.credits.plan !== null && (
                <p className="text-xs text-muted-foreground">
                  {data.credits.packs > 0
                    ? t('creditsPlanPacks', { plan: number(data.credits.plan), packs: number(data.credits.packs) })
                    : t('creditsPlan', { plan: number(data.credits.plan) })}
                </p>
              )}
            </section>
            <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4" aria-labelledby="ai-usage-tokens">
              <h3 id="ai-usage-tokens" className="text-[13px] font-medium text-muted-foreground">{t('tokens')}</h3>
              <p className="tabular-nums">
                <strong className="text-[26px] font-bold tracking-tight">{formatCompactNumber(data.tokens.used)}</strong>{' '}
                <span className="text-sm text-muted-foreground">
                  {data.tokens.limit === null ? t('unlimited') : t('ofLimit', { limit: formatCompactNumber(data.tokens.limit) })}
                </span>
              </p>
              <Meter used={data.tokens.used} limit={data.tokens.limit} label={t('tokens')} />
              <RunOut at={data.tokens.runs_out_at} text={(date) => t('tokensRunOut', { date })} />
              <p className="text-xs text-muted-foreground">{t('tokensHint')}</p>
            </section>
          </div>

          {!hasUsage ? (
            <EmptyState icon={BarChart3} title={t('empty')} body={t('emptyHint')} />
          ) : (
            <>
              <GroupedList header={t('byFeature')} footer={t('byFeatureHint')}>
                {FEATURES.map(({ key, icon: Icon }) => (
                  <GroupedListRow key={key} leading={<Icon className="size-4 text-muted-foreground" aria-hidden />}
                    title={t(`features.${key}`)}
                    trailing={<span className="tabular-nums">{t('callsTokens', { count: data.by_feature[key].calls, tokens: formatCompactNumber(data.by_feature[key].tokens) })}</span>} />
                ))}
              </GroupedList>

              <section aria-labelledby="ai-usage-daily">
                <h3 id="ai-usage-daily" className="mb-2 px-4 text-footnote font-medium text-muted-foreground">{t('byDay')}</h3>
                <BarChart
                  data={chartData}
                  index="day"
                  categories={[tokensLabel, knowledgeLabel]}
                  colors={['blue', 'emerald']}
                  type="stacked"
                  valueFormatter={(v) => formatCompactNumber(v)}
                  yAxisWidth={48}
                  className="h-[200px]"
                />
              </section>

              {data.by_model.length > 0 && (
                <GroupedList header={t('byModel')}>
                  {data.by_model.map((m) => (
                    <GroupedListRow key={`${m.provider}:${m.model}`} title={m.model} subtitle={m.provider}
                      trailing={<span className="tabular-nums">{t('callsTokens', { count: m.calls, tokens: formatCompactNumber(m.tokens) })}</span>} />
                  ))}
                </GroupedList>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
