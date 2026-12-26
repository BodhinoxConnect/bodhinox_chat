'use client';

import { useFormatter, useTranslations } from 'next-intl';

import type { FlowStats } from '@/lib/analytics/queries';
import { BarList } from '@/components/analytics/insights/charts';
import { Block } from '@/components/analytics/kit/block';
import { MetricStrip } from '@/components/analytics/kit/metric-strip';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { FLOW_OUTCOMES, FlowVersions } from './flow-versions';
import { NONE, filterTrigger } from './range-picker';
import { DataTable, ReportState } from './shared';

/** Drop-off rows drawn before "Show all"; the table lists all of them. */
const CHART_ROWS = 12;
const OUTCOMES = FLOW_OUTCOMES.filter((key): key is Exclude<(typeof FLOW_OUTCOMES)[number], 'pausedByAgent'> => key !== 'pausedByAgent');

export function FlowDropOff({
  stats,
  flows,
  flowId,
  onFlowChange,
  loading,
  refreshing,
  error,
  onRetry,
}: {
  stats: FlowStats | null;
  flows: { id: string; name: string }[];
  flowId: string;
  onFlowChange: (id: string) => void;
  loading: boolean;
  refreshing?: boolean;
  error: boolean;
  onRetry: () => void;
}) {
  const t = useTranslations('Analytics.flows');
  const format = useFormatter();
  const names = new Map(flows.map((flow) => [flow.id, flow.name]));
  const runs = t('runs');
  const node = (row: FlowStats['dropOff'][number]) =>
    `${flowId ? '' : `${names.get(row.flowId) ?? t('unknownFlow')} · `}${row.nodeKey}${row.nodeType ? ` (${row.nodeType})` : ''}`;
  const filter = (
    <Select value={flowId || NONE} onValueChange={(v) => onFlowChange(!v || v === NONE ? '' : v)}>
      <SelectTrigger aria-label={t('filter')} className={`${filterTrigger} sm:max-w-56`}>
        <SelectValue>{(v: string) => (v === NONE ? t('allFlows') : names.get(v) ?? t('unknownFlow'))}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={NONE}>{t('allFlows')}</SelectItem>
        {flows.map((flow) => (
          <SelectItem key={flow.id} value={flow.id}>
            {flow.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
  return (
    <>
      <Block title={t('title')} sub={t('description')} tools={flows.length > 0 ? filter : undefined}
        loading={loading} refreshing={refreshing} error={error} onRetry={onRetry}
        table={stats && stats.started > 0 && stats.dropOff.length > 0 ? (
          <DataTable caption={t('dropOffTitle')} columns={[t('node'), runs]} rows={stats.dropOff.map((row) => [node(row), format.number(row.runs)])} />
        ) : undefined}>
        <ReportState loading={false} error={false} onRetry={onRetry} empty={!!stats && stats.started === 0}>
          {stats && (
            <div className="space-y-5">
              <MetricStrip bare label={t('title')}
                items={OUTCOMES.map((key) => ({ key, label: t(`outcome.${key}`), value: format.number(stats[key]) }))} />
              {stats.dropOff.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('noDropOff')}</p>
              ) : (
                <div className="space-y-2">
                  <h3 className="text-[13px] font-semibold text-foreground">{t('dropOffTitle')}</h3>
                  <BarList label={t('dropOffTitle')} limit={CHART_ROWS} rows={stats.dropOff.map((row) => ({
                    key: `${row.flowId}-${row.nodeKey}-${row.nodeType}`, name: node(row), value: row.runs, text: format.number(row.runs),
                  }))} />
                  <p className="text-xs text-muted-foreground">{t('dropOffHint')}</p>
                </div>
              )}
            </div>
          )}
        </ReportState>
      </Block>
      <FlowVersions flowId={flowId} flowName={names.get(flowId) ?? t('unknownFlow')} onFlowChange={onFlowChange} />
    </>
  );
}
