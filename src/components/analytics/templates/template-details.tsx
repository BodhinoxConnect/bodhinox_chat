'use client';

/**
 * In the template window while TEMPLATE_REPORTS_ENABLED is on (backlog 327, GET /api/analytics/template-details): where the template
 * was sent from, what was not delivered and why, a cost estimate for owners and admins, and up to four templates beside it.
 */
import { Fragment, useState, type ReactNode } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import type { TemplateCost, TemplateFigures, TemplateReport } from '@/lib/analytics/template-report';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { formatMoney } from '@/lib/format/money';
import { cn } from '@/lib/utils';
import { usePercent } from '../insights/format';
import { DataTable, ReportState, reportQuery, useReport } from '../shared';
import { RATE_KEYS } from './summarize';

/** Beside the template of the window; the server takes five in all (TEMPLATES_COMPARED), over 90 days at most (COMPARED_DAYS). */
export const MAX_BESIDE = 4;
const COMPARED_DAYS = 90;

export function TemplateDetails({ templateId, startDay, endDay }: { templateId: string; startDay: string; endDay: string }) {
  const t = useTranslations('Analytics.templateDetails');
  const other = useTranslations('Analytics.inboxReports');
  const clear = useTranslations('Analytics.builder.filters')('clear');
  const [beside, setBeside] = useState<string[]>([]);
  // Kept while a report is refused or stopped, so the comparison can always be changed or cleared.
  const [known, setKnown] = useState<Pick<TemplateReport, 'choices' | 'more'>>({ choices: [], more: false });
  const report = useReport<{ report: TemplateReport }>('template-details',
    reportQuery({ templateId, with: beside.join(','), preset: 'custom', from: startDay, to: endDay }), true, true);
  const data = report.data?.report;
  if (data && data.choices !== known.choices) setKnown(data);
  const toggle = (id: string) => setBeside((now) => (now.includes(id) ? now.filter((x) => x !== id) : now.length < MAX_BESIDE ? [...now, id] : now));
  const code = report.refusal?.code;

  return (
    <section aria-label={t('title')} aria-busy={report.refreshing} className="space-y-4">
      {code === 'busy' ? <InlineError message={other('busy')} onRetry={report.retry} />
        : code === 'range_too_long' ? <InlineError message={t('compareHint', { max: MAX_BESIDE, days: COMPARED_DAYS })} />
        : (
          <ReportState loading={report.loading} error={report.error} onRetry={report.retry}>
            {data && (
              <>
                {data.limited && <p className="text-xs text-muted-foreground">{t('limited')}</p>}
                <div className={cn('transition-opacity', report.refreshing && 'opacity-60')}>
                  {data.templates.length > 1 ? <Comparison templates={data.templates} /> : data.templates.map((f) => <Figures key={f.id} figures={f} />)}
                </div>
                <Notes cost={data.templates.some((figures) => figures.cost)} />
              </>
            )}
          </ReportState>
        )}
      {known.choices.length > 0 && (
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-semibold text-foreground">{t('compare')}</legend>
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">{code !== 'range_too_long' && t('compareHint', { max: MAX_BESIDE, days: COMPARED_DAYS })}</p>
            <Button variant="outline" size="sm" className="min-h-11 shrink-0 sm:min-h-8" disabled={!beside.length} onClick={() => setBeside([])}>{clear}</Button>
          </div>
          <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
            {known.choices.map(({ id, name }) => {
              const checked = beside.includes(id);
              const disabled = !checked && beside.length >= MAX_BESIDE;
              return (
                <label key={id} className={cn(
                  'flex min-h-11 max-w-full cursor-pointer items-center gap-2 rounded-full border border-border px-3 text-[13px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted sm:min-h-8',
                  checked && 'border-transparent bg-primary/10 text-primary',
                  disabled && 'cursor-not-allowed opacity-50',
                )}>
                  <Checkbox checked={checked} disabled={disabled} onCheckedChange={() => toggle(id)} />
                  <span className="max-w-48 truncate" title={name}>{name}</span>
                </label>
              );
            })}
          </div>
          {known.more && <p className="text-xs text-muted-foreground">{t('choicesNote', { count: known.choices.length })}</p>}
        </fieldset>
      )}
    </section>
  );
}

/** The words and the number formats of both tables. */
function useWords() {
  const t = useTranslations('Analytics.templateDetails');
  const source = useTranslations('Analytics.messageLog.sources');
  const kind = useTranslations('Analytics.insights.campaigns.kinds')('sequenceOne');
  const notices = useTranslations('Analytics.inboxReports')('notices');
  const reason = useTranslations('FailureReasons.reasons');
  const format = useFormatter();
  const locale = useLocale();
  return {
    n: (value: number) => format.number(value),
    source: (key: TemplateFigures['sources'][number]['source']) => (key === 'sequence' ? kind : key === 'system' ? notices : source(key)),
    reason: (key: TemplateFigures['reasons'][number]['reason']) => reason(`${key}.title`),
    // An amount below the smallest unit is not zero.
    amount: (cost: TemplateCost) => cost.amounts.map(({ minor, currency }) => (minor > 0 && minor < 1
      ? t('lessThan', { amount: formatMoney(1, currency, { locale }) }) : formatMoney(minor, currency, { locale }))).join(' · ') || '–',
  };
}

/** One template. The tiles of the window show its rates. */
function Figures({ figures: f }: { figures: TemplateFigures }) {
  const t = useTranslations('Analytics.templateDetails');
  const metric = useTranslations('Analytics.templates.metrics');
  const share = useTranslations('Analytics.kit.funnel')('share');
  const costs = useTranslations('Analytics.messageCosts');
  const total = useTranslations('Analytics.failures.cols')('total');
  const percent = usePercent();
  const { n, source, reason, amount } = useWords();
  const named = (name: ReactNode) => <span className="block min-w-20 [overflow-wrap:anywhere]">{name}</span>;
  const bold = (name: string) => <span className="font-semibold">{name}</span>;
  return (
    <div className="min-w-0 space-y-4">
      <DataTable wrapColumns caption={t('sentFrom')} columns={[t('sentFrom'), t('messages'), share]} rows={[
        ...f.sources.map((s) => [named(source(s.source)), n(s.sent), percent(s.sent, f.sent)]),
        [bold(metric('sent')), n(f.sent), ''],
      ]} />
      <DataTable wrapColumns caption={t('notDelivered')} columns={[t('notDelivered'), t('refused'), metric('failed')]} rows={[
        ...f.reasons.map((r) => [named(reason(r.reason)), n(r.refused), n(r.failed)]),
        [bold(total), n(f.refused), n(f.failed)],
      ]} />
      {f.cost && (
        <div>
          <p className="text-sm text-muted-foreground">
            {costs('cost')}{' '}
            <span className="font-semibold tabular-nums text-foreground">{amount(f.cost)}</span>
          </p>
          <DataTable wrapColumns caption={costs('title')} columns={[costs('title'), t('messages')]} rows={[
            [named(costs('billable')), n(f.cost.charged)],
            [named(t('unpriced')), n(f.cost.unpriced)],
            [named(t('unreported')), n(f.cost.unreported)],
            [named(costs('free')), n(f.cost.free)],
          ]} />
        </div>
      )}
    </div>
  );
}

type Row = [name: string, cell: (f: TemplateFigures) => ReactNode];

/** Several templates: one column each. The table scrolls in its own box, and the names of the rows stay in view. */
function Comparison({ templates }: { templates: TemplateFigures[] }) {
  const t = useTranslations('Analytics.templateDetails');
  const metric = useTranslations('Analytics.templates.metrics');
  const costs = useTranslations('Analytics.messageCosts');
  const total = useTranslations('Analytics.failures.cols')('total');
  const percent = usePercent();
  const { n, source, reason, amount } = useWords();
  const part = (value: number, of: number) => <>{n(value)}<span className="block text-xs text-muted-foreground">{percent(value, of)}</span></>;
  const sources = [...new Set(templates.flatMap((f) => f.sources.map((s) => s.source)))];
  const reasons = [...new Set(templates.flatMap((f) => f.reasons.map((r) => r.reason)))];
  const byReason = (key: 'refused' | 'failed'): Row[] => [
    ...reasons.map((id): Row => [reason(id), (f) => n(f.reasons.find((r) => r.reason === id)?.[key] ?? 0)]),
    [total, (f) => n(f[key])],
  ];
  const cost = (key: 'charged' | 'unpriced' | 'unreported' | 'free') => (f: TemplateFigures) => (f.cost ? n(f.cost[key]) : '–');
  const groups: [title: string, rows: Row[]][] = [
    [t('results'), [[metric('sent'), (f) => n(f.sent)], ...RATE_KEYS.map((key): Row => [metric(key), (f) => part(f[key], f.sent)])]],
    [t('sentFrom'), sources.map((id): Row => [source(id), (f) => part(f.sources.find((s) => s.source === id)?.sent ?? 0, f.sent)])],
    [`${t('notDelivered')}: ${t('refused')}`, byReason('refused')],
    [`${t('notDelivered')}: ${metric('failed')}`, byReason('failed')],
    ...(templates.some((f) => f.cost) ? [[costs('title'), [
      [costs('cost'), (f) => (f.cost ? amount(f.cost) : '–')], [costs('billable'), cost('charged')], [t('unpriced'), cost('unpriced')],
      [t('unreported'), cost('unreported')], [costs('free'), cost('free')],
    ]] as [string, Row[]]] : []),
  ];
  const first = 'sticky start-0 z-10 w-32 min-w-32 max-w-32 px-3 text-start sm:w-56 sm:min-w-56 sm:max-w-56 [overflow-wrap:anywhere]';
  return (
    <div role="region" aria-label={t('compare')} tabIndex={0} className="relative overflow-x-auto rounded-lg border border-border">
      <table className="w-full text-sm">
        <caption className="sr-only">{t('compare')}</caption>
        <thead>
          <tr className="text-xs text-muted-foreground">
            <td className={cn(first, 'bg-muted')} />
            {templates.map((f) => (
              <th key={f.id} scope="col" className="bg-muted px-3 py-2 text-end align-bottom font-semibold">
                <span className="inline-block max-w-40 min-w-20 [overflow-wrap:anywhere]">{f.name}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map(([title, rows]) => (
            <Fragment key={title}>
              <tr className="border-t border-border">
                <th scope="row" className={cn(first, 'bg-popover pt-4 pb-1.5 text-xs font-semibold text-muted-foreground')}>{title}</th>
                <td colSpan={templates.length} />
              </tr>
              {rows.map(([name, cell]) => (
                <tr key={name} className="border-t border-border">
                  <th scope="row" className={cn(first, 'bg-popover py-2.5 font-normal text-foreground')}>{name}</th>
                  {templates.map((f) => <td key={f.id} className="px-3 py-2.5 text-end tabular-nums">{cell(f)}</td>)}
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Notes({ cost }: { cost: boolean }) {
  const t = useTranslations('Analytics.templateDetails');
  const apiNote = useTranslations('Analytics.inboxReports')('apiNote');
  return (
    <ul className="space-y-1 text-xs text-muted-foreground">
      <li>{t('refusedNote')}</li>
      {cost && <li>{t('costNote')}</li>}
      <li>{apiNote}</li>
    </ul>
  );
}
