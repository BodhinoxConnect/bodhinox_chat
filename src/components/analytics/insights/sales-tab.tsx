'use client';

/**
 * Analytics > Sales (backlog 319, behind SALES_REPORTS_ENABLED), one pipeline at a time: leads won and lost and their
 * value per person, how far the leads created in the range got, and how long they stayed in each stage. Values are the
 * value of won leads, not money received, and currencies stand side by side. Both tables download as shown.
 */

import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { filterTrigger } from '@/components/analytics/range-picker';
import { useDuration, useReport } from '@/components/analytics/shared';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { formatTotals } from '@/components/pipelines/pipeline-analytics';
import { Button } from '@/components/ui/button';
import { OptionSelect } from '@/components/ui/option-select';
import { useAuth } from '@/hooks/use-auth';
import type { SalesPerson, SalesReport, StageFigures } from '@/lib/analytics/sales';
import { formatMajor } from '@/lib/format/money';
import { Block, PageGrid } from '../kit/block';
import { FunnelSteps, type FunnelStep } from '../kit/funnel-steps';
import { MetricStrip, type Metric } from '../kit/metric-strip';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { usePercent } from './format';
import { Empty, SortableTable, type Column } from './parts';

interface SalesResponse {
  range: { preset?: string; startDay: string; endDay: string; days: number; timezone: string };
  sales: SalesReport;
}

export function SalesTab() {
  const t = useTranslations('Analytics.sales');
  const tt = useTranslations('Analytics.insights.team');
  const format = useFormatter();
  const percent = usePercent();
  const duration = useDuration();
  const { defaultCurrency } = useAuth();
  const { rangeQuery, setShown } = useAnalyticsFilters();
  const [pipeline, setPipeline] = useState('');
  const report = useReport<SalesResponse>('sales', pipeline ? `${rangeQuery}&pipeline=${pipeline}` : rangeQuery, true, true);
  const range = report.data?.range;
  const s = report.data?.sales;
  // More leads than the report reads. A retry cannot help; a shorter time or another pipeline does, so the answer names them.
  const tooMany = report.refusal?.code === 'range_too_long';
  const answered = s?.pipelines ?? (tooMany ? report.refusal?.pipelines as SalesReport['pipelines'] | undefined : undefined);
  // Kept while the next pipeline loads, so the picker stays where it is.
  const [pipelines, setPipelines] = useState<SalesReport['pipelines']>([]);
  if (answered && answered !== pipelines) setPipelines(answered);
  useEffect(() => {
    if (range) setShown({ range, previousRange: null });
  }, [range, setShown]);

  if (report.status === 402) return <FeatureLocked feature="advanced_reports" />;
  if (s && !s.pipelineId) return <div data-support-area="analytics.sales"><Block title={t('funnelTitle')}><Empty title={t('noPipeline')} text={t('noPipelineHint')} /></Block></div>;

  const n = (v: number) => format.number(v);
  const rate = (v: number | null) => (v === null ? '–' : `${v}%`);
  // The picked pipeline may be gone (404): a retry starts at the first one again.
  const onRetry = () => { setPipeline(''); report.retry(); };
  const state = { loading: report.loading, refreshing: report.refreshing, error: report.error, onRetry };
  const personName = (p: SalesPerson) => (p.key === 'unassigned' ? t('unassigned') : p.key === 'former' ? t('former') : p.name || tt('unnamed'));
  const stageName = (r: StageFigures) => (r.key === 'deleted' ? t('deletedStage') : r.name ?? '');
  // The id too: a name can have no letters a file name takes, and two pipelines can share one.
  const file = `${s?.pipelines.find((p) => p.id === s.pipelineId)?.name.slice(0, 30) ?? ''} ${s?.pipelineId?.slice(0, 8) ?? ''} ${range?.startDay ?? ''} ${range?.endDay ?? ''}`;

  const stats: Metric[] = [
    { key: 'won', label: t('won'), value: s ? n(s.closed.won) : '–' },
    { key: 'value', label: t('value'), value: s ? formatTotals(s.closed.value, defaultCurrency) : '–', note: t('valueNote') },
    { key: 'lost', label: t('lost'), value: s ? n(s.closed.lost) : '–' },
    { key: 'rate', label: t('winRate'), value: s ? rate(s.closed.winRate) : '–' },
  ];

  const people = s?.people ?? [];
  // One column per currency, so amounts of different currencies are never added or compared.
  const currencies = s?.closed.value.map((v) => v.currency) ?? [];
  const worth = (p: SalesPerson, currency: string) => p.value.find((v) => v.currency === currency)?.total ?? 0;
  const peopleColumns: Column<SalesPerson>[] = [
    { key: 'person', label: tt('cols.member'), sort: (p) => personName(p).toLowerCase(), cell: personName },
    { key: 'won', label: t('won'), numeric: true, sort: (p) => p.won, cell: (p) => n(p.won) },
    ...currencies.map((currency): Column<SalesPerson> => ({
      key: `value-${currency}`, label: t('valueIn', { currency }), numeric: true, sort: (p) => worth(p, currency), cell: (p) => formatMajor(Math.round(worth(p, currency)), currency),
    })),
    { key: 'lost', label: t('lost'), numeric: true, sort: (p) => p.lost, cell: (p) => n(p.lost) },
    { key: 'rate', label: t('winRate'), numeric: true, sort: (p) => p.winRate ?? -1, cell: (p) => rate(p.winRate) },
  ];
  const exportPeople = () => downloadCsv(`sales people ${file}`, peopleColumns.map((c) => c.label),
    people.map((p) => [personName(p), p.won, ...currencies.map((c) => worth(p, c)), p.lost, rate(p.winRate)]));

  const stages = s?.stages ?? [];
  const steps: FunnelStep[] = s ? [
    { key: 'created', name: t('created'), value: s.created, kind: 'step' },
    // Not steps of each other: a lead can jump over a stage.
    ...stages.map((r): FunnelStep => ({ key: r.key, name: stageName(r), value: r.reached, kind: 'outcome', of: t('ofCreated', { percent: percent(r.reached, s.created) }) })),
    ...(s.unknown ? [{ key: 'unknown', name: t('unknown'), value: s.unknown, kind: 'outcome' as const, of: t('ofCreated', { percent: percent(s.unknown, s.created) }) }] : []),
  ] : [];
  const stageColumns: Column<StageFigures>[] = [
    { key: 'stage', label: t('stage'), sort: (r) => stages.indexOf(r), cell: stageName },
    { key: 'reached', label: t('reached'), numeric: true, sort: (r) => r.reached, cell: (r) => n(r.reached) },
    { key: 'moved', label: t('moved'), numeric: true, sort: (r) => r.moved, cell: (r) => n(r.moved) },
    { key: 'time', label: t('time'), numeric: true, sort: (r) => r.medianSeconds ?? -1, cell: (r) => duration(r.medianSeconds) },
    { key: 'open', label: t('openHere'), numeric: true, sort: (r) => r.open, cell: (r) => n(r.open) },
    { key: 'closed', label: t('closedHere'), numeric: true, sort: (r) => r.closed, cell: (r) => n(r.closed) },
  ];
  const exportStages = () => downloadCsv(`sales stages ${file}`,
    [t('stage'), t('reached'), t('moved'), t('timeSeconds'), t('openHere'), t('closedHere')],
    [...stages.map((r) => [stageName(r), r.reached, r.moved, r.medianSeconds === null ? '' : Math.round(r.medianSeconds), r.open, r.closed]),
      ...(s?.unknown ? [[t('unknown'), s.unknown, '', '', '', '']] : [])]);
  const csvButton = (onClick: () => void, on: boolean) => (
    <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={onClick} disabled={!on}><Download aria-hidden />{tt('exportCsv')}</Button>
  );

  return (
    <div className="space-y-7" data-support-area="analytics.sales">
      {pipelines.length > 1 && (
        <div className="flex max-w-full items-center gap-2 text-sm text-muted-foreground">
          <span aria-hidden>{t('pipeline')}</span>
          <OptionSelect fit aria-label={t('pipeline')} value={pipeline || pipelines[0].id} onValueChange={setPipeline}
            className={`${filterTrigger} min-w-0 text-foreground`} options={pipelines.map((p) => ({ value: p.id, label: p.name }))} />
        </div>
      )}
      {tooMany ? <Block title={t('funnelTitle')}><Empty title={t('tooMany')} /></Block> : <>
        <MetricStrip items={stats} loading={report.loading} refreshing={report.refreshing} footer={s?.scope === 'own' ? t('own') : undefined} />
        <PageGrid>
          <Block title={t('peopleTitle')} sub={t('peopleSub')} flush={people.length > 0} height="h-48" {...state} tools={csvButton(exportPeople, people.length > 0)}>
            {people.length ? <SortableTable key={currencies.join()} caption={t('peopleTitle')} columns={peopleColumns} rows={people} rowKey={(p) => p.key} initial={{ key: 'won', dir: -1 }} />
              : <Empty title={t('peopleEmpty')} />}
          </Block>
          <Block picture title={t('funnelTitle')} sub={t('funnelSub')} height="h-64" {...state}>
            {s?.created ? <FunnelSteps label={t('funnelTitle')} steps={steps} format={n} /> : <Empty title={t('funnelEmpty')} />}
          </Block>
          <Block title={t('timeTitle')} sub={t('timeSub')} flush={!!s?.created} height="h-48" {...state} tools={csvButton(exportStages, !!s?.created)}>
            {s?.created ? <SortableTable caption={t('timeTitle')} columns={stageColumns} rows={stages} rowKey={(r) => r.key} initial={{ key: 'stage', dir: 1 }} />
              : <Empty title={t('funnelEmpty')} />}
            {!!s?.unknown && <p className="border-t border-separator px-4 py-3 text-xs text-muted-foreground">{t('unknownNote', { count: s.unknown })}</p>}
          </Block>
        </PageGrid>
      </>}
    </div>
  );
}
