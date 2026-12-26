'use client';

/**
 * Two versions of the chosen flow side by side, with a goal and a CSV download (backlog 316, while FLOW_REPORTS_ENABLED is on;
 * GET /api/analytics/flow-versions). The flow, the versions and the goal stay in the page's address and nowhere else.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import type { FlowReport, FlowVersionFigures } from '@/lib/analytics/flow-report';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect, type SelectOption } from '@/components/ui/option-select';
import { useAnalyticsFilters } from './insights/context';
import { downloadCsv } from './insights/csv';
import { usePercent } from './insights/format';
import { Block } from './kit/block';
import { filterTrigger } from './range-picker';
import { DataTable, reportQuery, useDuration, useReport } from './shared';

export const FLOW_OUTCOMES = ['started', 'completed', 'handedOff', 'timedOut', 'pausedByAgent', 'failed', 'cancelled', 'active'] as const;
/** Steps and versions drawn before "Show all". */
const SHOWN_ROWS = 12;

interface Choice { flow?: string; version?: string; with?: string; goal?: string }
const KEYS = ['flow', 'version', 'with', 'goal'] as const;

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function choiceInAddress(): Choice {
  if (typeof window === 'undefined') return {};
  const params = new URLSearchParams(window.location.search);
  // Anything but an id would be refused by the block above too, which would then lose its list of flows.
  if (!UUID.test(params.get('flow') ?? '')) return {};
  return Object.fromEntries(KEYS.flatMap((key) => { const value = params.get(key); return value ? [[key, value]] : []; }));
}

export function FlowVersions({ flowId, flowName, onFlowChange }: { flowId: string; flowName: string; onFlowChange: (id: string) => void }) {
  const { options, rangeQuery } = useAnalyticsFilters();
  const on = options?.flowReports === true;
  // Nothing is drawn until the options are here, so reading the address does not differ from the server's page.
  const [chosen, setChosen] = useState<Choice>(choiceInAddress);
  const opened = useRef(false);
  // A choice belongs to one flow: with another flow it starts again.
  const choice: Choice = chosen.flow === flowId ? chosen : { flow: flowId };
  const address = reportQuery({ flow: flowId, version: choice.version, with: choice.with, goal: choice.goal });
  useEffect(() => {
    if (!on) return;
    if (!opened.current) {
      opened.current = true;
      if (chosen.flow && !flowId) {
        onFlowChange(chosen.flow);
        return;
      }
    }
    const url = new URL(window.location.href);
    for (const key of KEYS) url.searchParams.delete(key);
    for (const [key, value] of new URLSearchParams(address)) url.searchParams.set(key, value);
    if (url.href !== window.location.href) window.history.replaceState(null, '', url);
  }, [on, address, flowId, chosen, onFlowChange]);
  const report = useReport<{ range: { startDay: string; endDay: string }; report: FlowReport }>(
    'flow-versions', `${rangeQuery}${rangeQuery ? '&' : ''}${address}`, on && !!flowId, true);
  const t = useTranslations('Analytics.flowVersions');
  const tc = useTranslations('Analytics.insights.campaigns');
  const busy = useTranslations('Analytics.inboxReports')('busy');
  const rows = useRows();
  if (!on || !flowId) return null;

  if (report.refusal?.code === 'busy') return <Block title={t('title')} sub={t('description')}><InlineError message={busy} onRetry={report.retry} /></Block>;

  // While new figures load the old ones stay, but never those of another flow.
  const data = report.data?.report.flowId === flowId ? report.data : null;
  // An address that names a version, a goal or a flow that is not here can only be answered without them.
  const retry = () => {
    if (report.status === 400) {
      setChosen({ flow: flowId });
      if (!choice.version && !choice.goal) onFlowChange('');
    }
    report.retry();
  };
  return (
    <Block title={t('title')} sub={t('description')} height="h-96" loading={report.loading || (report.refreshing && !data)} refreshing={report.refreshing} error={report.error} onRetry={retry}
      tools={data ? (
        <Button size="sm" variant="outline" className="pointer-coarse:min-h-11 aria-disabled:opacity-50"
          // Not `disabled` while the choice above and the figures differ: that would take the keyboard focus away.
          aria-disabled={report.refreshing || undefined} onClick={() => !report.refreshing && downloadCsv(`${flowName} versions ${data.range.startDay} ${data.range.endDay}`, ...rows.csv(data.report))}>
          <Download aria-hidden />{tc('exportCsv')}
        </Button>
      ) : undefined}>
      {data && <Versions key={flowId} report={data.report} choice={choice} choose={(next) => setChosen({ ...choice, ...next })} />}
    </Block>
  );
}

const stepName = (step: Pick<FlowReport['steps'][number], 'nodeKey' | 'nodeType'>) => `${step.nodeKey}${step.nodeType ? ` (${step.nodeType})` : ''}`;

/** The words and rows that the page and the file share. */
function useRows() {
  const t = useTranslations('Analytics.flowVersions');
  const tf = useTranslations('Analytics.flows');
  const versionName = (v: Pick<FlowVersionFigures, 'version'>) => (v.version === null ? t('withoutVersion') : t('version', { version: v.version }));
  const compared = (r: FlowReport) => r.compared.flatMap((id) => r.versions.find((v) => v.id === id) ?? []);
  /** Said of a step that is not in every version shown. */
  const mark = (r: FlowReport, step: FlowReport['steps'][number]) => {
    if (step.has.every(Boolean)) return null;
    return step.has.some(Boolean) ? t('onlyIn', { name: versionName(compared(r)[step.has.indexOf(true)]) }) : t('neither');
  };
  const goalName = (r: FlowReport, goal: string) => {
    const event = r.events.find((e) => `event:${e.id}` === goal);
    if (event) return event.archived ? t('archived', { name: event.name }) : event.name;
    const key = goal.slice('step:'.length);
    return stepName(r.steps.find((s) => s.nodeKey === key) ?? { nodeKey: key, nodeType: null });
  };
  /** One line per version and figure: the outcomes of every version, the steps and the goal of the compared ones. */
  const csv = (r: FlowReport): [string[], unknown[][]] => {
    const share = (runs: number, v: FlowVersionFigures) => (v.started ? `${((runs / v.started) * 100).toFixed(1)}%` : '');
    const line = (v: FlowVersionFigures, part: string, name: string, runs: number | null, seconds: number | null = null, note: string | null = null) =>
      [versionName(v), part, name, runs, runs === null ? '' : share(runs, v), seconds, note];
    return [
      [t('versionColumn'), t('part'), t('name'), tf('runs'), t('share'), t('middleSeconds'), t('note')],
      [
        ...r.versions.flatMap((v) => FLOW_OUTCOMES.map((key) => line(v, t('outcome'), tf(`outcome.${key}`), v[key], null, v.live ? t('live') : null))),
        ...compared(r).flatMap((v, i) => [
          ...(r.goal ? [line(v, t('goal'), goalName(r, r.goal.key), r.goal.reached[i], r.goal.medianSeconds[i])] : []),
          ...r.steps.map((s) => line(v, tf('node'), stepName(s), s.has[i] || s.runs[i] ? s.runs[i] : null, null, mark(r, s))),
        ]),
      ],
    ];
  };
  return { versionName, compared, mark, goalName, csv };
}

function Versions({ report: r, choice, choose }: { report: FlowReport; choice: Choice; choose: (next: Choice) => void }) {
  const goal = choice.goal ?? '';
  const t = useTranslations('Analytics.flowVersions');
  const tf = useTranslations('Analytics.flows');
  const tb = useTranslations('Analytics.kit.bars');
  // The short word: the longer one would push the column out of a phone. "Started" reads 100%.
  const share = useTranslations('Analytics.kit.funnel')('share');
  const format = useFormatter();
  const percent = usePercent();
  const duration = useDuration();
  const { versionName, compared, mark, goalName } = useRows();
  const [all, setAll] = useState(false);
  const [allVersions, setAllVersions] = useState(false);
  const n = (value: number) => format.number(value);
  const label = (v: FlowVersionFigures) => (v.live ? `${versionName(v)} · ${t('live')}` : versionName(v));
  const steps = all ? r.steps : r.steps.slice(0, SHOWN_ROWS);
  const goals: SelectOption[] = [
    { value: '', label: t('goalNone') },
    ...r.steps.map((s) => ({ value: `step:${s.nodeKey}`, label: stepName(s), group: t('goalSteps') })),
    ...r.events.map((e) => ({ value: `event:${e.id}`, label: goalName(r, `event:${e.id}`), group: t('goalEvents') })),
  ];
  // The step of an older choice may be in neither version now.
  if (goal && !goals.some((g) => g.value === goal)) goals.push({ value: goal, label: goalName(r, goal), group: t('goalSteps') });
  const more = (open: boolean, toggle: () => void, count: number) => count > SHOWN_ROWS && (
    <button type="button" aria-expanded={open} onClick={toggle}
      className="rounded-md px-2 py-1 text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
      {open ? tb('showFewer') : tb('showAll', { count })}
    </button>
  );
  const named = (name: string, ...notes: (string | null)[]): ReactNode => (
    <span className="block min-w-20 [overflow-wrap:anywhere]">
      {name}
      {notes.filter(Boolean).map((note) => <span key={note} className="block text-xs text-muted-foreground">{note}</span>)}
    </span>
  );
  const sides = compared(r);
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span aria-hidden className="text-[13px] font-medium text-foreground">{t('goal')}</span>
        <OptionSelect fit aria-label={t('goal')} value={goal} options={goals} className={`${filterTrigger} sm:max-w-80`}
          onValueChange={(value) => choose({ goal: value || undefined })} />
      </div>
      <div className="grid gap-x-4 gap-y-6 sm:grid-cols-2">
        {sides.map((v, i) => {
          // What was chosen last, also while its figures are still loading.
          const other = (i === 0 ? choice.with : choice.version) ?? r.compared[1 - i];
          const pick = (id: string) => choose(i === 0 ? { version: id, with: other } : { version: other, with: id });
          return (
            <section key={i} aria-label={label(v)} className="min-w-0 space-y-3">
              <OptionSelect fit aria-label={i === 0 ? t('first') : t('second')} value={v.id} className={filterTrigger} onValueChange={pick}
                options={r.versions.filter((x) => x.id === v.id || x.id !== other).map((x) => ({ value: x.id, label: label(x) }))} />
              <DataTable caption={t('outcomesOf', { name: label(v) })} columns={[t('outcome'), tf('runs'), share]} rows={[
                ...FLOW_OUTCOMES.map((key) => [named(tf(`outcome.${key}`)), n(v[key]), percent(v[key], v.started)]),
                ...(r.goal ? [
                  [named(t('reached'), goalName(r, r.goal.key)), n(r.goal.reached[i]), percent(r.goal.reached[i], v.started)],
                  [named(t('middleTime')), duration(r.goal.medianSeconds[i]), ''],
                ] : []),
              ]} />
              <DataTable caption={t('stepsOf', { name: label(v) })} columns={[tf('node'), tf('runs'), share]}
                rows={steps.map((s) => [named(s.nodeKey, s.nodeType, mark(r, s)), ...(s.has[i] || s.runs[i] ? [n(s.runs[i]), percent(s.runs[i], v.started)] : ['–', '–'])])} />
            </section>
          );
        })}
      </div>
      {more(all, () => setAll(!all), r.steps.length)}
      <ul className="space-y-1 text-xs text-muted-foreground">
        <li>{t('movedHint')}</li>
        <li>{t('eventHint')}</li>
      </ul>
      <div className="space-y-2">
        <h3 className="text-[13px] font-semibold text-foreground">{t('allTitle')}</h3>
        <DataTable caption={t('allTitle')} columns={[t('versionColumn'), ...FLOW_OUTCOMES.map((key) => tf(`outcome.${key}`))]} rows={[
          [t('total'), ...FLOW_OUTCOMES.map((key) => n(r.versions.reduce((sum, v) => sum + v[key], 0)))],
          ...(allVersions ? r.versions : r.versions.slice(0, SHOWN_ROWS)).map((v) => [<span key="name" className="whitespace-nowrap">{label(v)}</span>, ...FLOW_OUTCOMES.map((key) => n(v[key]))]),
        ]} />
        {more(allVersions, () => setAllVersions(!allVersions), r.versions.length)}
      </div>
    </div>
  );
}
