'use client';

/**
 * In the template window while TEMPLATE_REPORTS_ENABLED is on (backlog 327, GET /api/analytics/template-details): where the template
 * was sent from, what was not delivered and why, a cost estimate for owners and admins, and up to four templates beside it.
 */
import { useState, type ReactNode } from 'react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';

import type { TemplateFigures, TemplateReport } from '@/lib/analytics/template-report';
import { Checkbox } from '@/components/ui/checkbox';
import { InlineError } from '@/components/ui/inline-error';
import { formatMoney } from '@/lib/format/money';
import { cn } from '@/lib/utils';
import { usePercent } from '../insights/format';
import { DataTable, ReportState, reportQuery, useReport } from '../shared';
import { RATE_KEYS } from './summarize';

/** Beside the template of the window; the server takes five in all (TEMPLATES_COMPARED). */
export const MAX_BESIDE = 4;

export function TemplateDetails({ templateId, startDay, endDay }: { templateId: string; startDay: string; endDay: string }) {
  const t = useTranslations('Analytics.templateDetails');
  const busy = useTranslations('Analytics.inboxReports')('busy');
  const [beside, setBeside] = useState<string[]>([]);
  const report = useReport<{ report: TemplateReport }>('template-details',
    reportQuery({ templateId, with: beside.join(','), preset: 'custom', from: startDay, to: endDay }), true, true);
  const data = report.data?.report;
  const toggle = (id: string) => setBeside((now) => (now.includes(id) ? now.filter((x) => x !== id) : now.length < MAX_BESIDE ? [...now, id] : now));

  if (report.refusal?.code === 'busy') return <InlineError message={busy} onRetry={report.retry} />;
  return (
    <ReportState loading={report.loading} error={report.error} onRetry={report.retry}>
      {data && (
        <section aria-label={t('title')} aria-busy={report.refreshing} className="space-y-4">
          {data.limited && <p className="text-xs text-muted-foreground">{t('limited')}</p>}
          <div className={cn('grid gap-x-4 gap-y-8 transition-opacity', data.templates.length > 1 && 'sm:grid-cols-2', report.refreshing && 'opacity-60')}>
            {data.templates.map((figures) => <Figures key={figures.id} figures={figures} compared={data.templates.length > 1} />)}
          </div>
          <Notes cost={data.templates.some((figures) => figures.cost)} />
          {data.choices.length > 0 && (
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-semibold text-foreground">{t('compare')}</legend>
              <p className="text-xs text-muted-foreground">{t('compareHint', { max: MAX_BESIDE })}</p>
              <div className="flex max-h-40 flex-wrap gap-2 overflow-y-auto">
                {data.choices.map(({ id, name }) => {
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
            </fieldset>
          )}
        </section>
      )}
    </ReportState>
  );
}

/** One template. Beside others it also repeats the rates that the tiles of the window show for the first one. */
export function Figures({ figures: f, compared }: { figures: TemplateFigures; compared: boolean }) {
  const t = useTranslations('Analytics.templateDetails');
  const tt = useTranslations('Analytics.templates');
  const source = useTranslations('Analytics.messageLog.sources');
  const kind = useTranslations('Analytics.insights.campaigns.kinds')('sequenceOne');
  const notices = useTranslations('Analytics.inboxReports')('notices');
  const reason = useTranslations('FailureReasons.reasons');
  const share = useTranslations('Analytics.kit.funnel')('share');
  const costs = useTranslations('Analytics.messageCosts');
  const total = useTranslations('Analytics.failures.cols')('total');
  const format = useFormatter();
  const locale = useLocale();
  const percent = usePercent();
  const n = (value: number) => format.number(value);
  const named = (name: ReactNode) => <span className="block min-w-20 [overflow-wrap:anywhere]">{name}</span>;
  const caption = (title: string) => (compared ? `${title}: ${f.name}` : title);
  const bold = (name: string) => <span className="font-semibold">{name}</span>;
  return (
    <div className="min-w-0 space-y-4">
      {compared && <h3 className="text-sm font-semibold break-all text-foreground">{f.name}</h3>}
      {compared && (
        <DataTable caption={caption(t('results'))} columns={[t('results'), t('messages'), share]} rows={[
          [named(tt('metrics.sent')), n(f.sent), ''],
          ...RATE_KEYS.map((key) => [named(tt(`metrics.${key}`)), n(f[key]), percent(f[key], f.sent)]),
        ]} />
      )}
      <DataTable caption={caption(t('sentFrom'))} columns={[t('sentFrom'), t('messages'), share]} rows={[
        ...f.sources.map((s) => [
          named(s.source === 'sequence' ? kind : s.source === 'system' ? notices : source(s.source)), n(s.sent), percent(s.sent, f.sent)]),
        [bold(tt('metrics.sent')), n(f.sent), ''],
      ]} />
      <DataTable caption={caption(t('notDelivered'))} columns={[t('notDelivered'), t('refused'), tt('metrics.failed')]} rows={[
        ...f.reasons.map((r) => [named(reason(`${r.reason}.title`)), n(r.refused), n(r.failed)]),
        [bold(total), n(f.refused), n(f.failed)],
      ]} />
      {f.cost && (
        <div>
          <p className="text-sm text-muted-foreground">
            {costs('cost')}{' '}
            <span className="font-semibold tabular-nums text-foreground">
              {f.cost.amounts.map((a) => formatMoney(a.minor, a.currency, { locale })).join(' · ') || '–'}
            </span>
          </p>
          <DataTable caption={caption(costs('title'))} columns={[costs('title'), t('messages')]} rows={[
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
