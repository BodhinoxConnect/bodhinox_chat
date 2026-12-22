'use client';

/**
 * Analytics > Failed messages (v1.1-g, behind FAILURE_REPORT_ENABLED): how many outgoing messages
 * failed in the range, in chats and in campaigns, why (grouped by the failure catalogue), the Meta
 * limits on their own, and every reason with plain advice and whether trying again can help. Counts
 * and Meta codes only: Meta's own error text is never shown. Reached from the Overview and by URL.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Download, ExternalLink } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { useReport } from '@/components/analytics/shared';
import { authFetch } from '@/lib/auth/client';
import type { FailureReasonRow, FailureReport } from '@/lib/analytics/failures';
import { FAILURE_ACTION_URLS } from '@/lib/whatsapp/failure-reasons';
import { BarList, CHART_COLORS } from './charts';
import { useAnalyticsFilters } from './context';
import { saveBlob } from './csv';
import { Empty, Grid, InsightCard, Loadable, SortableTable, StatRow, type Column } from './parts';

interface FailuresResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string };
  failures: FailureReport;
}

/** The existing Failed inbox filter (the Overview's "failed today" row uses the same link). */
export const FAILED_CHATS_HREF = '/inbox?filter=failed';
const WHATSAPP_MANAGER_URL = FAILURE_ACTION_URLS.open_whatsapp_manager as string;

export function FailuresTab() {
  const { query, setShown } = useAnalyticsFilters();
  const report = useReport<FailuresResponse>('failures', query);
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
    <FailuresView report={report.data?.failures ?? null} loading={report.loading} error={report.error}
      onRetry={report.retry} onDownload={download} csvError={csvError} />
  );
}

export function RangeTooLong() {
  const t = useTranslations('Analytics.failures');
  return (
    <div className="space-y-4" data-support-area="analytics.failures">
      <InsightCard title={t('allTitle')}>
        <Empty title={t('rangeTooLong')} />
      </InsightCard>
    </div>
  );
}

/** The page body for a loaded (or loading) report. */
export function FailuresView({ report: f, loading, error, onRetry, onDownload, csvError }: {
  report: FailureReport | null;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onDownload: () => void;
  csvError?: boolean;
}) {
  const t = useTranslations('Analytics.failures');
  const format = useFormatter();
  const n = (v: number) => format.number(v);

  const stats = [
    { label: t('stats.total'), value: f ? n(f.total) : '–' },
    { label: t('stats.chat'), value: f ? n(f.chat) : '–' },
    { label: t('stats.campaign'), value: f ? n(f.campaign) : '–' },
  ];

  return (
    <div className="space-y-4" data-support-area="analytics.failures">
      <StatRow stats={stats} loading={loading} />
      <Grid>
        <InsightCard picture span={6} title={t('groupsTitle')} sub={t('groupsSub')}
          tools={
            <div className="flex flex-wrap items-center gap-2">
              <Link href={FAILED_CHATS_HREF} className={buttonVariants({ size: 'sm', variant: 'outline' })}>{t('openFailed')}</Link>
              <Button size="sm" variant="outline" onClick={onDownload} disabled={!f}><Download aria-hidden />{t('csv')}</Button>
            </div>
          }>
          {csvError && <p role="alert" className="mb-2 text-xs text-destructive">{t('csvFailed')}</p>}
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
            {f && <GroupBars report={f} />}
          </Loadable>
        </InsightCard>
        <MetaLimitsCard rows={f?.metaLimits ?? []} loading={loading} error={error} onRetry={onRetry} />
        <InsightCard title={t('allTitle')} sub={t('allSub')}>
          <Loadable loading={loading} error={error} onRetry={onRetry}>
            {f && f.reasons.length ? <ReasonsTable rows={f.reasons} /> : <Empty title={t('allEmpty')} />}
          </Loadable>
        </InsightCard>
      </Grid>
      <p className="text-xs text-muted-foreground">{t('footnote')}</p>
    </div>
  );
}

function GroupBars({ report: f }: { report: FailureReport }) {
  const t = useTranslations('Analytics.failures');
  const tg = useTranslations('FailureReasons.groups');
  const format = useFormatter();
  if (!f.groups.length) return <Empty title={t('groupsEmpty')} text={t('groupsEmptyHint')} />;
  return (
    <BarList label={t('groupsTitle')} max={Math.max(1, f.total)} rows={f.groups.map((g) => ({
      key: g.group, name: tg(g.group), value: g.total, color: g.group === 'meta_limit' ? CHART_COLORS.bad : undefined,
      text: `${format.number(g.total)} · ${format.number(g.total / Math.max(1, f.total), { style: 'percent', maximumFractionDigits: 0 })}`,
    }))} />
  );
}

/** Meta's own limits, a section of their own (always shown, with its own empty text). */
export function MetaLimitsCard({ rows, loading, error, onRetry }: {
  rows: FailureReasonRow[]; loading: boolean; error: boolean; onRetry: () => void;
}) {
  const t = useTranslations('Analytics.failures');
  const tr = useTranslations('FailureReasons.reasons');
  const format = useFormatter();
  const showRetried = rows.some((r) => r.autoRetried !== null);
  return (
    <InsightCard span={6} title={t('limitsTitle')} sub={t('limitsSub')}
      tools={
        <a href={WHATSAPP_MANAGER_URL} target="_blank" rel="noopener noreferrer" className={buttonVariants({ size: 'sm', variant: 'outline' })}>
          <ExternalLink aria-hidden />{t('openWhatsAppManager')}
        </a>
      }>
      <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
        {rows.length ? (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <caption className="sr-only">{t('limitsTitle')}</caption>
              <thead>
                <tr className="bg-muted text-left text-xs text-muted-foreground">
                  <th scope="col" className="px-3.5 py-2 font-semibold">{t('cols.reason')}</th>
                  <th scope="col" className="px-3.5 py-2 text-right font-semibold">{t('cols.total')}</th>
                  {showRetried && <th scope="col" className="px-3.5 py-2 text-right font-semibold">{t('cols.autoRetried')}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={`${r.code ?? ''}-${r.reason}`} className="border-t border-border">
                    <td className="px-3.5 py-2.5">
                      <strong className="block font-semibold">{tr(`${r.reason}.title`)}</strong>
                      <small className="block text-xs text-muted-foreground">{tr(`${r.reason}.advice`)}</small>
                    </td>
                    <td className="px-3.5 py-2.5 text-right whitespace-nowrap tabular-nums">{format.number(r.total)}</td>
                    {showRetried && <td className="px-3.5 py-2.5 text-right whitespace-nowrap tabular-nums">{r.autoRetried === null ? '–' : format.number(r.autoRetried)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="py-5 text-center text-sm text-muted-foreground">{t('limitsEmpty')}</p>}
      </Loadable>
    </InsightCard>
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
              <a href={url} target="_blank" rel="noopener noreferrer" className="mt-0.5 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline">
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
