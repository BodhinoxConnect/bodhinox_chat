'use client';

/**
 * Analytics > Failed messages (v1.1-g, behind FAILURE_REPORT_ENABLED): how many outgoing messages
 * failed in the range, in chats and in campaigns, when, why (grouped by the failure catalogue), the Meta
 * limits on their own, and every reason with plain advice and whether trying again can help. Counts
 * and Meta codes only: Meta's own error text is never shown. Reached from the Overview and by URL.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download, ExternalLink } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { DataTable, useReport } from '@/components/analytics/shared';
import { authFetch } from '@/lib/auth/client';
import type { FailureReasonRow, FailureReport } from '@/lib/analytics/failures';
import { FAILURE_ACTION_URLS } from '@/lib/whatsapp/failure-reasons';
import { Block, PageGrid } from '../kit/block';
import { MetricStrip, type Metric } from '../kit/metric-strip';
import { BarList, CHART_COLORS, Legend, XYChart } from './charts';
import { useAnalyticsFilters } from './context';
import { saveBlob } from './csv';
import { useBucketLabels, usePercent } from './format';
import { Empty, SortableTable, type Column } from './parts';

interface FailuresResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string; bucket?: 'day' | 'week' };
  failures: FailureReport;
}

/** The existing Failed inbox filter (the Overview's "failed today" row uses the same link). */
export const FAILED_CHATS_HREF = '/inbox?filter=failed';
const WHATSAPP_MANAGER_URL = FAILURE_ACTION_URLS.open_whatsapp_manager as string;

export function FailuresTab() {
  const { query, setShown } = useAnalyticsFilters();
  const report = useReport<FailuresResponse>('failures', query, true, true);
  const [csvError, setCsvError] = useState(false);
  const shownRange = report.data?.range;
  useEffect(() => {
    if (shownRange) setShown({ range: shownRange, previousRange: null });
  }, [shownRange, setShown]);

  const download = async () => {
    setCsvError(false);
    try {
      const res = await authFetch(`/api/analytics/failures/export?${query}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('export');
      saveBlob(await res.blob(), 'failed-messages.csv');
    } catch {
      setCsvError(true);
    }
  };

  // The only 400 this page can cause is a range over the report's 92 days (the shared header allows
  // up to 366): say so once instead of three load errors whose Retry can never work.
  if (report.status === 400) return <RangeTooLong />;
  return (
    <FailuresView report={report.data?.failures ?? null} bucket={report.data?.range?.bucket} loading={report.loading}
      refreshing={report.refreshing} error={report.error} onRetry={report.retry} onDownload={download} csvError={csvError} />
  );
}

export function RangeTooLong() {
  const t = useTranslations('Analytics.failures');
  return (
    <div className="space-y-4" data-support-area="analytics.failures">
      <Block title={t('allTitle')}>
        <Empty title={t('rangeTooLong')} />
      </Block>
    </div>
  );
}

/** The page body for a loaded (or loading) report. */
export function FailuresView({ report: f, bucket = 'day', loading, refreshing = false, error, onRetry, onDownload, csvError }: {
  report: FailureReport | null;
  bucket?: 'day' | 'week';
  loading: boolean;
  refreshing?: boolean;
  error: boolean;
  onRetry: () => void;
  onDownload: () => void;
  csvError?: boolean;
}) {
  const t = useTranslations('Analytics.failures');
  const format = useFormatter();
  const n = (v: number) => format.number(v);
  const state = { loading, refreshing, error, onRetry };

  const stats: Metric[] = [
    { key: 'total', label: t('stats.total'), value: f ? n(f.total) : '–' },
    { key: 'chat', label: t('stats.chat'), value: f ? n(f.chat) : '–' },
    { key: 'campaign', label: t('stats.campaign'), value: f ? n(f.campaign) : '–' },
  ];

  return (
    <div className="space-y-7" data-support-area="analytics.failures">
      <MetricStrip items={stats} loading={loading} refreshing={refreshing} />
      <PageGrid>
        <Trend report={f} bucket={bucket} {...state} />
        <Block picture span={6} title={t('groupsTitle')} sub={t('groupsSub')} height="h-40" {...state}
          tools={
            <>
              <Link href={FAILED_CHATS_HREF} className={buttonVariants({ size: 'sm', variant: 'outline' })}>{t('openFailed')}</Link>
              <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={onDownload} disabled={!f}><Download aria-hidden />{t('csv')}</Button>
              {csvError && <p role="alert" className="w-full text-xs text-destructive">{t('csvFailed')}</p>}
            </>
          }>
          {f && <GroupBars report={f} />}
        </Block>
        <MetaLimitsCard rows={f?.metaLimits ?? []} loading={loading} refreshing={refreshing} error={error} onRetry={onRetry} />
        <Block title={t('allTitle')} sub={t('allSub')} flush {...state}>
          {f && f.reasons.length ? <ReasonsTable rows={f.reasons} /> : <Empty title={t('allEmpty')} />}
        </Block>
      </PageGrid>
      <p className="text-xs text-muted-foreground">{t('footnote')}</p>
    </div>
  );
}

/** Failed messages per day or week: chats and campaigns stacked, two reds that the legend names. */
function Trend({ report: f, bucket, ...state }: {
  report: FailureReport | null; bucket: 'day' | 'week'; loading: boolean; refreshing: boolean; error: boolean; onRetry: () => void;
}) {
  const t = useTranslations('Analytics.failures');
  const format = useFormatter();
  const labels = useBucketLabels();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const n = (v: number) => format.number(v);
  const points = f?.series ?? [];
  const drawn = points.some((p) => p.chat + p.campaign > 0);
  // Failures without a series behind them: no chart, rather than one that says nothing failed.
  if (f && f.total > 0 && !drawn) return null;
  const series = [
    { key: 'chat', name: t('stats.chat'), color: CHART_COLORS.bad, values: points.map((p) => p.chat) },
    { key: 'campaign', name: t('stats.campaign'), color: 'color-mix(in srgb, var(--destructive) 55%, var(--grouped-surface))', values: points.map((p) => p.campaign) },
  ];
  return (
    <Block picture title={t('trendTitle')} height="h-[220px]" {...state}
      tools={drawn && <Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}
      table={drawn ? (
        <DataTable caption={t('trendTitle')} columns={[labels.word(bucket), t('stats.chat'), t('stats.campaign'), t('stats.total')]}
          rows={points.map((p) => [labels.long(p.key, bucket), n(p.chat), n(p.campaign), n(p.chat + p.campaign)])} />
      ) : undefined}>
      {drawn ? (
        <XYChart type="bars" stacked label={t('trendTitle')} labels={points.map((p) => labels.short(p.key, bucket))}
          long={points.map((p) => labels.long(p.key, bucket))} series={series.filter((s) => !hidden.has(s.key))} format={(v) => n(v ?? 0)} />
      ) : <Empty title={t('allEmpty')} />}
    </Block>
  );
}

function GroupBars({ report: f }: { report: FailureReport }) {
  const t = useTranslations('Analytics.failures');
  const tg = useTranslations('FailureReasons.groups');
  const format = useFormatter();
  const percent = usePercent();
  if (!f.groups.length) return <Empty title={t('groupsEmpty')} text={t('groupsEmptyHint')} />;
  return (
    <BarList wideNames label={t('groupsTitle')} max={Math.max(1, f.total)} rows={f.groups.map((g) => ({
      key: g.group, name: tg(g.group), value: g.total, color: g.group === 'meta_limit' ? CHART_COLORS.bad : undefined,
      text: format.number(g.total), share: percent(g.total, f.total),
    }))} />
  );
}

/** Meta's own limits, a section of their own (always shown, with its own empty text). */
export function MetaLimitsCard({ rows, loading, refreshing, error, onRetry }: {
  rows: FailureReasonRow[]; loading: boolean; refreshing?: boolean; error: boolean; onRetry: () => void;
}) {
  const t = useTranslations('Analytics.failures');
  const tr = useTranslations('FailureReasons.reasons');
  const format = useFormatter();
  const showRetried = rows.some((r) => r.autoRetried !== null);
  return (
    <Block span={6} title={t('limitsTitle')} sub={t('limitsSub')} height="h-40" flush={rows.length > 0}
      loading={loading} refreshing={refreshing} error={error} onRetry={onRetry}
      tools={
        <a href={WHATSAPP_MANAGER_URL} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
          <ExternalLink aria-hidden />{t('openWhatsAppManager')}
        </a>
      }>
      {rows.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <caption className="sr-only">{t('limitsTitle')}</caption>
            <thead>
              <tr className="bg-muted text-xs text-muted-foreground">
                <th scope="col" className="px-3.5 py-2 text-start font-semibold">{t('cols.reason')}</th>
                <th scope="col" className="px-3.5 py-2 text-end font-semibold">{t('cols.total')}</th>
                {showRetried && <th scope="col" className="px-3.5 py-2 text-end font-semibold">{t('cols.autoRetried')}</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.code ?? ''}-${r.reason}`} className="border-t border-border">
                  <td className="px-3.5 py-2.5">
                    <strong className="block font-semibold">{tr(`${r.reason}.title`)}</strong>
                    <small className="block text-xs text-muted-foreground">{tr(`${r.reason}.advice`)}</small>
                  </td>
                  <td className="px-3.5 py-2.5 text-end whitespace-nowrap tabular-nums">{format.number(r.total)}</td>
                  {showRetried && <td className="px-3.5 py-2.5 text-end whitespace-nowrap tabular-nums">{r.autoRetried === null ? '–' : format.number(r.autoRetried)}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <p className="py-5 text-center text-sm text-muted-foreground">{t('limitsEmpty')}</p>}
    </Block>
  );
}

function ReasonsTable({ rows }: { rows: FailureReasonRow[] }) {
  const t = useTranslations('Analytics.failures');
  const tr = useTranslations('FailureReasons.reasons');
  const tg = useTranslations('FailureReasons.groups');
  const tt = useTranslations('FailureReasons.retry');
  const ta = useTranslations('FailureReasons.actions');
  const format = useFormatter();
  const n = (v: number) => format.number(v);
  const columns: Column<FailureReasonRow>[] = [
    {
      key: 'reason', label: t('cols.reason'), sort: (r) => tr(`${r.reason}.title`).toLowerCase(),
      cell: (r) => {
        const url = r.action ? FAILURE_ACTION_URLS[r.action] : undefined;
        return (
          <span className="flex min-w-0 flex-col">
            <strong className="font-semibold">{tr(`${r.reason}.title`)}</strong>
            <small className="text-xs text-muted-foreground">{tr(`${r.reason}.advice`)}</small>
            {url && r.action && (
              <a href={url} target="_blank" rel="noopener noreferrer" className="mt-0.5 inline-flex items-center gap-1 self-start rounded text-xs font-semibold text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
                <ExternalLink className="size-3" aria-hidden />{ta(r.action)}
              </a>
            )}
          </span>
        );
      },
    },
    { key: 'code', label: t('cols.code'), sort: (r) => r.code ?? -1, cell: (r) => <small className="text-xs text-muted-foreground tabular-nums">{r.code === null ? t('noCode') : r.code}</small> },
    { key: 'group', label: t('cols.group'), sort: (r) => tg(r.group), cell: (r) => tg(r.group) },
    { key: 'retry', label: t('cols.retry'), sort: (r) => tt(r.retry), cell: (r) => tt(r.retry) },
    { key: 'chat', label: t('cols.chat'), numeric: true, sort: (r) => r.chat, cell: (r) => n(r.chat) },
    { key: 'campaign', label: t('cols.campaign'), numeric: true, sort: (r) => r.campaign, cell: (r) => n(r.campaign) },
    { key: 'total', label: t('cols.total'), numeric: true, sort: (r) => r.total, cell: (r) => n(r.total) },
  ];
  return <SortableTable caption={t('allTitle')} columns={columns} rows={rows} rowKey={(r) => `${r.code ?? ''}-${r.reason}`} initial={{ key: 'total', dir: -1 }} />;
}
