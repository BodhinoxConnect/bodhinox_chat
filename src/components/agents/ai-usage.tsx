'use client';
import { authFetch } from "@/lib/auth/client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { BarChart3, BookOpen, Bot, Download, KeyRound, Sparkles } from 'lucide-react';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import { AppIcon } from '@/components/ai/kit/app-icon';
import { GROUP_SURFACE, Meter, ROW_HAIRLINE, SectionHead, SplitBar } from '@/components/ai/kit/page-kit';
import type { TileTone } from '@/components/settings/settings-sections';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Skeleton } from '@/components/dashboard/skeleton';
import { RunOut } from '@/components/ai/run-out';
import { AiMemberLimits } from './ai-member-limits';
import { BarChart } from '@/components/tremor/bar-chart';
import { formatCompactNumber } from '@/lib/currency';
import { cn } from '@/lib/utils';
import { format, parseISO } from 'date-fns';
import type { UsageFeature, UsageSummary } from '@/lib/ai/usage-summary';

const FEATURES: { key: UsageFeature; icon: typeof Bot; tone: TileTone }[] = [
  { key: 'replies', icon: Bot, tone: 'blue' },
  { key: 'helpers', icon: Sparkles, tone: 'purple' },
  { key: 'knowledge', icon: BookOpen, tone: 'teal' },
];

/** Share of a limit, rounded down, for the meter (0 when unlimited). */
export function sharePct(used: number, limit: number | null): number {
  if (limit === null || limit <= 0) return 0;
  return Math.floor((used / limit) * 100);
}

/**
 * This month's AI usage for workspace admins: credits used of the plan (plus
 * packs), tokens used of the cap, by feature, by day and by model, which key
 * the AI runs on, a CSV download, and the limits per team member (ai-member-limits.tsx). Credits and tokens only, never money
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
      <SectionHead
        title={t('title')}
        body={data ? t('period', { date: formatter.dateTime(new Date(data.period.resets_at), { day: 'numeric', month: 'short' }) }) : t('description')}
        action={
          <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={downloading || !data} onClick={() => void downloadCsv()}>
            <Download aria-hidden />{t('download')}
          </Button>
        }
      />

      {failed ? (
        <InlineError message={t('loadFailed')} onRetry={() => void fetchUsage()} />
      ) : loading || !data ? (
        <Skeleton className="h-[260px] w-full" />
      ) : (
        <>
          <GroupedList footer={t(`keyHint.${data.key}`)}>
            <div className="flex min-h-11 items-center gap-3 px-4 py-2.5 text-body">
              <AppIcon icon={KeyRound} tone="gray" />
              <span className="min-w-0 flex-1">{t(`key.${data.key}`)}</span>
            </div>
          </GroupedList>

          <div className="grid gap-3 sm:grid-cols-2">
            <section className={cn(GROUP_SURFACE, 'flex flex-col gap-2 p-4')} aria-labelledby="ai-usage-credits">
              <h3 id="ai-usage-credits" className="text-subhead font-medium text-muted-foreground">{t('credits')}</h3>
              <p className="tabular-nums">
                <strong className="text-[1.75rem] leading-9 font-bold tracking-tight">{number(data.credits.used)}</strong>{' '}
                <span className="text-body text-muted-foreground">
                  {data.credits.limit === null ? t('unlimited') : t('ofLimit', { limit: number(data.credits.limit) })}
                </span>
              </p>
              {data.credits.limit !== null && <Meter pct={sharePct(data.credits.used, data.credits.limit)} label={t('credits')} />}
              <RunOut at={data.credits.runs_out_at} text={(date) => t('creditsRunOut', { date })} />
              {data.credits.plan !== null && (
                <p className="text-footnote text-muted-foreground">
                  {data.credits.packs > 0
                    ? t('creditsPlanPacks', { plan: number(data.credits.plan), packs: number(data.credits.packs) })
                    : t('creditsPlan', { plan: number(data.credits.plan) })}
                </p>
              )}
            </section>
            <section className={cn(GROUP_SURFACE, 'flex flex-col gap-2 p-4')} aria-labelledby="ai-usage-tokens">
              <h3 id="ai-usage-tokens" className="text-subhead font-medium text-muted-foreground">{t('tokens')}</h3>
              <p className="tabular-nums">
                <strong className="text-[1.75rem] leading-9 font-bold tracking-tight">{formatCompactNumber(data.tokens.used)}</strong>{' '}
                <span className="text-body text-muted-foreground">
                  {data.tokens.limit === null ? t('unlimited') : t('ofLimit', { limit: formatCompactNumber(data.tokens.limit) })}
                </span>
              </p>
              {data.tokens.limit !== null && <Meter pct={sharePct(data.tokens.used, data.tokens.limit)} label={t('tokens')} />}
              <RunOut at={data.tokens.runs_out_at} text={(date) => t('tokensRunOut', { date })} />
            </section>
          </div>

          {!hasUsage ? (
            <EmptyState icon={BarChart3} title={t('empty')} body={t('emptyHint')} />
          ) : (
            <>
              <GroupedList header={t('byFeature')} footer={t('byFeatureHint')}>
                {/* A split of the tokens used, not a used-of-limit meter: knowledge does not count toward the limits. */}
                <SplitBar
                  className="space-y-0 p-4 [&>ul]:hidden"
                  parts={FEATURES.map(({ key, tone }) => ({ key, label: t(`features.${key}`), value: data.by_feature[key].tokens, color: `var(--tile-${tone})` }))}
                />
                {FEATURES.map(({ key, icon, tone }) => (
                  <div key={key} className={cn(ROW_HAIRLINE, 'flex min-h-11 items-center gap-3 px-4 py-2.5 not-first:before:start-14')}>
                    <AppIcon icon={icon} tone={tone} />
                    <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
                      <span className="text-body">{t(`features.${key}`)}</span>
                      <span className="ms-auto text-subhead text-muted-foreground tabular-nums">{t('callsTokens', { count: data.by_feature[key].calls, tokens: formatCompactNumber(data.by_feature[key].tokens) })}</span>
                    </div>
                  </div>
                ))}
              </GroupedList>

              <section aria-labelledby="ai-usage-daily">
                <h3 id="ai-usage-daily" className="mb-1.5 px-4 text-footnote font-medium text-muted-foreground">{t('byDay')}</h3>
                <div className={cn(GROUP_SURFACE, 'p-4')}>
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
                </div>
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
          <AiMemberLimits />
        </>
      )}
    </div>
  );
}
