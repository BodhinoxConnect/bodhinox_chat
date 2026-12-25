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
import { DataTable, useDuration, useReport } from '@/components/analytics/shared';
import { BarList, CHART_COLORS, Legend, XYChart } from '@/components/analytics/insights/charts';
import { useAnalyticsFilters, type ShownRange } from '@/components/analytics/insights/context';
import { saveBlob } from '@/components/analytics/insights/csv';
import { useBucketLabels, useDelta, usePercent } from '@/components/analytics/insights/format';
import { Empty, SortableTable, type Column } from '@/components/analytics/insights/parts';
import { Block, PageGrid } from '@/components/analytics/kit/block';
import { FunnelSteps, type FunnelStep } from '@/components/analytics/kit/funnel-steps';
import { MetricStrip, type Metric } from '@/components/analytics/kit/metric-strip';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { authFetch } from '@/lib/auth/client';
import { countryName } from '@/lib/geo/country';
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
  const { rangeQuery, setShown, compare } = useAnalyticsFilters();
  const [widget, setWidget] = useState('');
  const query = widget ? `${rangeQuery}${rangeQuery ? '&' : ''}widget=${encodeURIComponent(widget)}` : rangeQuery;
  const report = useReport<WebchatResponse>('webchat', query, true, true);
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
      loading={report.loading} refreshing={report.refreshing} compare={compare} error={report.error} onRetry={report.retry}
      onDownload={download} exportError={exportError} />
  );
}

/** The page body for a loaded (or loading) report. */
export function WebchatView({ report: r, range, widgets, widget, onWidget, loading, refreshing = false, compare = true, error, onRetry, onDownload, exportError = false }: {
  report: WebchatReport | null;
  range: { startDay: string; bucket?: 'day' | 'week' } | null;
  widgets: WidgetOption[];
  /** The chosen widget's id, '' for every widget. */
  widget: string;
  onWidget: (id: string) => void;
  loading: boolean;
  /** Earlier figures are shown while new ones load. */
  refreshing?: boolean;
  compare?: boolean;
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
  const percent = usePercent();
  const tf = useTranslations('Analytics.kit.funnel');
  const labels = useBucketLabels();
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const n = (v: number) => format.number(v);
  const bucket = range?.bucket ?? 'day';
  const tot = r?.totals, prev = compare ? r?.previous : null;
  const none = tot?.sessions === 0;

  // One decimal, as the lead rate: the funnel must not round the same share differently.
  const rate = (v: number) => format.number(v, { style: 'percent', maximumFractionDigits: 1 });
  const stats: Metric[] = [
    { key: 'visits', label: t('stats.visits'), value: tot ? n(tot.sessions) : '–', delta: tot && prev ? delta(tot.sessions, prev.sessions) : null },
    { key: 'chats', label: t('stats.chats'), value: tot ? n(tot.chats) : '–', delta: tot && prev ? delta(tot.chats, prev.chats) : null },
    { key: 'leads', label: t('stats.leads'), value: tot ? n(tot.leads) : '–', delta: tot && prev ? delta(tot.leads, prev.leads) : null },
    { key: 'leadRate', label: t('stats.leadRate'), value: tot?.leadRate == null ? '–' : rate(tot.leadRate) },
    {
      key: 'firstReply', label: t('stats.firstReply'), value: tot ? duration(tot.firstReplyMedianSeconds) : '–',
      note: tot?.firstReplyUnanswered ? t('stats.unanswered', { count: tot.firstReplyUnanswered }) : undefined,
    },
  ];
  const ofVisits = (v: number) => (tot?.sessions ? t('funnel.ofVisits', { percent: rate(v / tot.sessions) }) : undefined);
  const steps: FunnelStep[] = [
    { key: 'visits', name: t('funnel.visits'), value: tot?.sessions ?? null, kind: 'step' },
    { key: 'chats', name: t('funnel.chats'), value: tot?.chats ?? null, kind: 'outcome', of: tot && ofVisits(tot.chats) },
    { key: 'leads', name: t('funnel.leads'), value: tot?.leads ?? null, kind: 'outcome', of: tot && ofVisits(tot.leads) },
  ];

  const series = useMemo(() => r ? [
    { key: 'visits', name: t('series.visits'), color: CHART_COLORS.primary, area: true, values: r.series.map((p) => p.sessions) },
    { key: 'chats', name: t('series.chats'), color: CHART_COLORS.soft, values: r.series.map((p) => p.chats) },
    { key: 'leads', name: t('series.leads'), color: CHART_COLORS.secondary, values: r.series.map((p) => p.leads) },
  ] : [], [r, t]);

  const country = (code: string) => code ? countryName(locale, code) : t('unknownCountry');
  const source = (row: WebchatReport['sources'][number]) =>
    row.kind === 'direct' ? t('source.direct') : `${t(`source.${row.kind}`)}: ${row.key.replace(/^utm:/, '')}`;
  const state = { loading, refreshing, error, onRetry };
  const bars = (span: 4 | 7, title: string, rows: WebchatRow[], name: (key: string) => string, sub?: string) => (
    <Block picture span={span} title={title} sub={sub} height="h-40" {...state}>
      {rows.length ? (
        <BarList label={title} max={Math.max(1, ...rows.map((x) => x.sessions))}
          rows={rows.map((x) => ({ key: x.key || '-', name: name(x.key), value: x.sessions, text: n(x.sessions), share: percent(x.sessions, tot?.sessions ?? 0) }))} />
      ) : <Empty title={t('empty')} />}
    </Block>
  );
  const sourceNames = new Map(r?.sources.map((x) => [x.key, source(x)]));
  const widgetName = (id: string) => {
    const option = widgets.find((x) => x.id === id);
    return !option ? t('widget.all') : option.deleted ? t('widget.deleted', { name: option.name }) : option.name;
  };

  return (
    <div className="space-y-5" data-support-area="analytics.webchat">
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
      {exportError && <p role="alert" className="text-end text-xs text-destructive">{t('exportFailed')}</p>}
      <MetricStrip items={stats} loading={loading} refreshing={refreshing} />
      {r && range && range.startDay < r.completeFromDay && <p className="text-xs text-muted-foreground">{t('retentionNote')}</p>}
      <PageGrid>
        <Block picture title={t('cards.trend')} height="h-[220px]" {...state}
          tools={<>
            {series.length > 0 && !none && <Legend series={series} hidden={hidden} onToggle={(k) => setHidden((h) => { const next = new Set(h); if (next.has(k)) next.delete(k); else next.add(k); return next; })} />}
            <Button size="sm" variant="outline" onClick={onDownload} disabled={!r}><Download aria-hidden />{t('export')}</Button>
          </>}
          table={r && !none && (
            <DataTable caption={t('cards.trend')} columns={[labels.word(bucket), ...series.map((s) => s.name)]}
              rows={r.series.map((p) => [labels.long(p.key, bucket), n(p.sessions), n(p.chats), n(p.leads)])} />
          )}>
          {r && (none ? <Empty title={t('empty')} text={t('emptyHint')} /> : (
            <XYChart label={t('cards.trend')} labels={r.series.map((p) => labels.short(p.key, bucket))}
              long={r.series.map((p) => labels.long(p.key, bucket))} series={series.filter((s) => !hidden.has(s.key))}
              format={(v) => n(v ?? 0)} />
          ))}
        </Block>
        {/* A failed load is said once, by the chart above. */}
        {!error && (
          <Block picture span={5} title={t('funnelTitle')} {...state}
            table={tot && !none && (
              <DataTable caption={t('funnelTitle')} columns={[tf('step'), tf('count'), tf('share')]}
                rows={steps.map((s) => [s.name, n(s.value ?? 0), rate((s.value ?? 0) / tot.sessions)])} />
            )}>
            <FunnelSteps label={t('funnelTitle')} steps={steps} format={n} />
            {none && <p className="mt-3 text-sm text-muted-foreground">{t('empty')}</p>}
          </Block>
        )}
        {!none && !error && (
          <>
            {bars(7, t('cards.source'), r?.sources ?? [], (key) => sourceNames.get(key) ?? key)}
            {bars(4, t('cards.country'), r?.countries ?? [], country, t('countryNote'))}
            {bars(4, t('cards.device'), r?.devices ?? [], (key) => t(`device.${(key || 'unknown') as 'desktop'}`))}
            {bars(4, t('cards.browser'), r?.browsers ?? [], (key) => t(`browser.${(key || 'unknown').toLowerCase() as 'chrome'}`))}
            {(!r || r.pages.length > 0) && (
              <Block title={t('cards.pages')} flush height="h-40" {...state}>
                {r && <PagesTable rows={r.pages} />}
              </Block>
            )}
          </>
        )}
      </PageGrid>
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
