'use client';

/**
 * Analytics > Website chat (v1.2-w8, behind WEBCHAT_ENABLED): visits, chats started, leads and first
 * reply over time, by country, device, browser, traffic source and page, for every widget or one.
 * Counts only: never a visitor or a contact. Reached from the Overview card and by URL, like Calls.
 */

import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import { NONE, filterTrigger } from '@/components/analytics/range-picker';
import { useDuration, useReport } from '@/components/analytics/shared';
import { BarList, CHART_COLORS, Legend, XYChart } from '@/components/analytics/insights/charts';
import { useAnalyticsFilters, type ShownRange } from '@/components/analytics/insights/context';
import { saveBlob } from '@/components/analytics/insights/csv';
import { useBucketLabels, useDelta } from '@/components/analytics/insights/format';
import { Empty, Grid, InsightCard, Loadable, SortableTable, StatRow, type Column, type Stat } from '@/components/analytics/insights/parts';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import type { WebchatReport, WebchatRow } from '@/lib/webchat/report';

type RangeShown = ShownRange['range'] & { bucket?: 'day' | 'week' };
export interface WidgetOption { id: string; name: string; deleted: boolean }

export interface WebchatResponse {
  range: RangeShown;
  previousRange: RangeShown;
  webchat: WebchatReport;
  widgets: WidgetOption[];
}

/** The ranges the header names: no "compared with" when the report has no previous period. */
export function shownOf(data: Pick<WebchatResponse, 'range' | 'previousRange'> & { webchat: Pick<WebchatReport, 'previous'> }): ShownRange {
  return { range: data.range, previousRange: data.webchat.previous ? data.previousRange : null };
}

export function WebchatTab() {
  const { rangeQuery, setShown } = useAnalyticsFilters();
  const [widget, setWidget] = useState('');
  const query = widget ? `${rangeQuery}${rangeQuery ? '&' : ''}widget=${encodeURIComponent(widget)}` : rangeQuery;
  const report = useReport<WebchatResponse>('webchat', query);
  const [exportError, setExportError] = useState(false);
  // Kept while another widget or range loads, so the picker does not disappear.
  const [widgets, setWidgets] = useState<WidgetOption[]>([]);
  const data = report.data;
  if (data && data.widgets !== widgets) setWidgets(data.widgets);
  useEffect(() => {
    if (data) setShown(shownOf(data));
  }, [data, setShown]);

  const download = async () => {
    setExportError(false);
    try {
      const res = await authFetch(`/api/analytics/webchat/export?${query}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('export');
      saveBlob(await res.blob(), 'website-chat.csv');
    } catch {
      setExportError(true);
    }
  };

  return (
    <WebchatView report={data?.webchat ?? null} range={data?.range ?? null} widgets={widgets} widget={widget} onWidget={setWidget}
      loading={report.loading} error={report.error} onRetry={report.retry} onDownload={download} exportError={exportError} />
  );
}

/** The page body for a loaded (or loading) report. */
export function WebchatView({ report: r, range, widgets, widget, onWidget, loading, error, onRetry, onDownload, exportError = false }: {
  report: WebchatReport | null;
  range: { startDay: string; bucket?: 'day' | 'week' } | null;
  widgets: WidgetOption[];
  /** The chosen widget's id, '' for every widget. */
  widget: string;
  onWidget: (id: string) => void;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  onDownload: () => void;
  exportError?: boolean;
}) {
  const t = useTranslations('Analytics.webchat');
  const locale = useLocale();
  const format = useFormatter();
  const duration = useDuration();
  const delta = useDelta();
  const labels = useBucketLabels();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const n = (v: number) => format.number(v);
  const bucket = range?.bucket ?? 'day';
  const tot = r?.totals, prev = r?.previous;
  const none = tot?.sessions === 0;

  const stats: Stat[] = [
    { label: t('stats.visits'), value: tot ? n(tot.sessions) : '–', delta: tot && prev ? delta(tot.sessions, prev.sessions) : null },
    { label: t('stats.chats'), value: tot ? n(tot.chats) : '–', delta: tot && prev ? delta(tot.chats, prev.chats) : null },
    { label: t('stats.leads'), value: tot ? n(tot.leads) : '–', delta: tot && prev ? delta(tot.leads, prev.leads) : null },
    { label: t('stats.leadRate'), value: tot?.leadRate == null ? '–' : format.number(tot.leadRate, { style: 'percent', maximumFractionDigits: 1 }) },
    {
      label: t('stats.firstReply'), value: tot ? duration(tot.firstReplyMedianSeconds) : '–',
      delta: tot?.firstReplyUnanswered ? { text: t('stats.unanswered', { count: tot.firstReplyUnanswered }), tone: 'neutral' } : null,
    },
  ];

  const series = useMemo(() => r ? [
    { key: 'visits', name: t('series.visits'), color: CHART_COLORS.primary, area: true, values: r.series.map((p) => p.sessions) },
    { key: 'chats', name: t('series.chats'), color: CHART_COLORS.whatsapp, values: r.series.map((p) => p.chats) },
    { key: 'leads', name: t('series.leads'), color: CHART_COLORS.secondary, dash: true, values: r.series.map((p) => p.leads) },
  ] : [], [r, t]);

  const country = (code: string) => {
    if (!code) return t('unknownCountry');
    try {
      return new Intl.DisplayNames(locale, { type: 'region' }).of(code) ?? code;
    } catch {
      return code;
    }
  };
  const source = (row: WebchatReport['sources'][number]) =>
    row.kind === 'direct' ? t('source.direct') : `${t(`source.${row.kind}`)}: ${row.key.replace(/^utm:/, '')}`;
  const bars = (title: string, rows: WebchatRow[], name: (key: string) => string) => (
    <InsightCard span={6} title={title}>
      <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
        <BarList label={title} max={Math.max(1, ...rows.map((x) => x.sessions))}
          rows={rows.map((x) => ({ key: x.key || '-', name: name(x.key), value: x.sessions, text: n(x.sessions) }))} />
      </Loadable>
    </InsightCard>
  );
  const sourceNames = new Map(r?.sources.map((x) => [x.key, source(x)]));
  const widgetName = (id: string) => {
    const option = widgets.find((x) => x.id === id);
    return !option ? t('widget.all') : option.deleted ? t('widget.deleted', { name: option.name }) : option.name;
  };

  return (
    <div className="space-y-4" data-support-area="analytics.webchat">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {widgets.length > 1 && (
          <Select value={widget || NONE} onValueChange={(v) => onWidget(!v || v === NONE ? '' : v)}>
            <SelectTrigger aria-label={t('widget.label')} className={filterTrigger}>
              <SelectValue>{(v: string) => (v === NONE ? t('widget.all') : widgetName(v))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>{t('widget.all')}</SelectItem>
              {widgets.map((x) => <SelectItem key={x.id} value={x.id}>{widgetName(x.id)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <Button size="sm" variant="outline" onClick={onDownload} disabled={!r}><Download aria-hidden />{t('export')}</Button>
      </div>
      {exportError && <p role="alert" className="text-right text-xs text-destructive">{t('exportFailed')}</p>}
      <StatRow stats={stats} loading={loading} />
      {r && range && range.startDay < r.completeFromDay && <p className="text-xs text-muted-foreground">{t('retentionNote')}</p>}
      <Grid>
        <InsightCard title={t('cards.trend')}
          tools={series.length > 0 && !none && <Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}>
          <Loadable loading={loading} error={error} onRetry={onRetry} height="h-[220px]">
            {r && (none ? <Empty title={t('empty')} text={t('emptyHint')} /> : (
              <XYChart label={t('cards.trend')} labels={r.series.map((p) => labels.short(p.key, bucket))}
                long={r.series.map((p) => labels.long(p.key, bucket))} series={series.filter((s) => !hidden.has(s.key))}
                format={(v) => n(v ?? 0)} />
            ))}
          </Loadable>
        </InsightCard>
        {!none && !error && (
          <>
            {bars(t('cards.source'), r?.sources ?? [], (key) => sourceNames.get(key) ?? key)}
            {bars(t('cards.country'), r?.countries ?? [], country)}
            {bars(t('cards.device'), r?.devices ?? [], (key) => t(`device.${(key || 'unknown') as 'desktop'}`))}
            {bars(t('cards.browser'), r?.browsers ?? [], (key) => t(`browser.${(key || 'unknown') as 'chrome'}`))}
            <InsightCard title={t('cards.pages')}>
              <Loadable loading={loading} error={error} onRetry={onRetry} height="h-40">
                {r && <PagesTable rows={r.pages} />}
              </Loadable>
            </InsightCard>
          </>
        )}
      </Grid>
    </div>
  );
}

function PagesTable({ rows }: { rows: WebchatRow[] }) {
  const t = useTranslations('Analytics.webchat');
  const format = useFormatter();
  const columns: Column<WebchatRow>[] = [
    // Plain text, not a link: the address comes from the visitor's browser.
    { key: 'page', label: t('columns.page'), sort: (r) => r.key, cell: (r) => <span className="break-all">{r.key || '–'}</span> },
    { key: 'visits', label: t('columns.visits'), numeric: true, sort: (r) => r.sessions, cell: (r) => format.number(r.sessions) },
    { key: 'chats', label: t('columns.chats'), numeric: true, sort: (r) => r.chats, cell: (r) => format.number(r.chats) },
    { key: 'leads', label: t('columns.leads'), numeric: true, sort: (r) => r.leads, cell: (r) => format.number(r.leads) },
  ];
  return <SortableTable caption={t('cards.pages')} columns={columns} rows={rows} rowKey={(r) => r.key || '-'} initial={{ key: 'visits', dir: -1 }} />;
}
