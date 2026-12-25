'use client';

/**
 * Automation health (/automation/health and the "Why is this failing?" sheet, v1.5-k): what the last check found, worst
 * first, each with a link to where it is fixed. "Check again" queues a scan and waits for it. "Explain" adds the AI's words
 * below the page's own; it is offered only while the workspace's Insights feature can answer.
 */
import { AiSparkles } from '@/components/ui/ai-sparkles';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { HeartPulse, RotateCw } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest } from '@/components/appointments/shared';
import { Button, buttonVariants } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { chooseFindings, matchesItem, SEVERITIES, type Explanations, type HealthRun, type ItemFilter } from '@/lib/automations/doctor/types';
import { cn } from '@/lib/utils';
import { findingHref, findingText, type FindingTranslators, type Translator } from './finding-text';
import { waitForScan } from './wait-for-scan';

const API = '/api/automations/health';

export interface HealthState { run: HealthRun | null; can_scan: boolean; ai: { ok: boolean; reason: string | null } }

/** The finding texts' translators. Typed loosely because the keys come from stored codes; each is checked with has(). */
function useFindingTranslators(): FindingTranslators {
  return {
    t: useTranslations('AutomationHealth') as unknown as Translator,
    nodes: useTranslations('Flows.builder.nodes') as unknown as Translator,
    steps: useTranslations('Automations.builder.steps') as unknown as Translator,
    failures: useTranslations('FailureReasons.reasons') as unknown as Translator,
    ai: useTranslations('Agents.activity.reasons') as unknown as Translator,
  };
}

/** The result itself, without loading: what was found, what could not be checked, and Explain. */
export function HealthFindings({ state, item, explaining, onExplain }: {
  state: HealthState; item?: ItemFilter; explaining: boolean; onExplain: () => void;
}) {
  const tr = useFindingTranslators();
  const t = useTranslations('AutomationHealth');
  const tAi = useTranslations('AiFallback');
  const { formatDate } = useWorkspaceTime();
  const { run, ai } = state;
  if (!run) return <EmptyState icon={HeartPulse} title={t('notChecked.title')} body={t('notChecked.body')} />;
  const findings = item ? run.findings.filter((finding) => matchesItem(finding, item)) : run.findings;
  const explainable = state.can_scan && chooseFindings(run.findings, run.explanations, item).length > 0;
  return (
    <div className="space-y-6">
      {run.failed_signals.length > 0 && (
        <p role="status" className="rounded-group border border-separator bg-grouped-surface p-3 text-sm text-muted-foreground">
          {t('incomplete', { checks: run.failed_signals.map((name) => (tr.t.has(`signals.${name}`) ? tr.t(`signals.${name}`) : name)).join(', ') })}
        </p>
      )}
      {findings.length === 0 ? (
        <EmptyState icon={HeartPulse} title={t(item ? 'empty.itemTitle' : 'empty.title')} body={t('empty.body')} />
      ) : (
        <>
          {explainable && ai.ok && (
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="sm" data-ai={explaining ? 'busy' : ''} onClick={onExplain} disabled={explaining}>
                <AiSparkles className="size-4" aria-hidden />{t(explaining ? 'ai.working' : 'ai.explain')}
              </Button>
              <span className="text-xs text-muted-foreground">{t('ai.hint')}</span>
            </div>
          )}
          {explainable && (ai.reason === 'feature_off' || ai.reason === 'not_configured') && (
            <p className="text-sm text-muted-foreground">{tAi(ai.reason)} <Link href={`/settings?tab=${ai.reason === 'feature_off' ? 'ai' : 'ai-setup'}`} className="text-primary hover:underline">{t('ai.open')}</Link></p>
          )}
          {explainable && ai.reason === 'quota' && <p className="text-sm text-muted-foreground">{tAi('quota')}</p>}
          {SEVERITIES.map((severity) => {
            const rows = findings.filter((finding) => finding.severity === severity);
            return rows.length > 0 && (
              <GroupedList key={severity} header={t(`severity.${severity}`)}>
                <ul className="divide-y divide-separator">
                  {rows.map((finding) => {
                    const text = findingText(finding, tr);
                    const explanation = Object.hasOwn(run.explanations, finding.id) ? run.explanations[finding.id] : null;
                    return (
                      <li key={finding.id} data-testid="health-finding" className="flex flex-wrap items-start gap-x-3 gap-y-2 p-4">
                        <div className="min-w-0 flex-1 basis-64 space-y-1 text-sm break-words">
                          <p className={cn('font-medium', severity === 'critical' && 'text-destructive')}>{text.title}</p>
                          {text.item && <p><bdi>{text.item}</bdi></p>}
                          <p className="text-muted-foreground">{text.body}</p>
                          {text.step && <p className="text-muted-foreground">{t('step', { step: text.step })}</p>}
                          {text.reason && <p className="text-muted-foreground">{text.reason}</p>}
                          {finding.last_at && <p className="text-muted-foreground">{t('lastFailed', { time: formatDate(finding.last_at, 'datetime') })}</p>}
                          {text.related && <p className="text-muted-foreground">{text.related}</p>}
                          {explanation && (
                            <div data-testid="health-explanation" className="mt-2 space-y-1 rounded-lg bg-muted p-3">
                              <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><AiSparkles className="size-3" aria-hidden />{t('ai.label')}</p>
                              <p>{explanation.why}</p>
                              <p>{explanation.next}</p>
                            </div>
                          )}
                        </div>
                        <Link href={findingHref(finding)} className={buttonVariants({ variant: 'outline', size: 'sm' })}>{text.fix}</Link>
                      </li>
                    );
                  })}
                </ul>
              </GroupedList>
            );
          })}
        </>
      )}
      {run.truncated && <p className="text-sm text-muted-foreground">{t('truncated')}</p>}
    </div>
  );
}

export function HealthPanel({ item }: { item?: ItemFilter }) {
  const t = useTranslations('AutomationHealth');
  const tAi = useTranslations('AiFallback');
  const { formatDate } = useWorkspaceTime();
  const [state, setState] = useState<HealthState | null>(null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);
  const [late, setLate] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const live = useRef(true);

  const load = useCallback(async () => {
    const r = await apiRequest<HealthState>(API);
    if (live.current && r.ok) setState(r.data);
    return r.ok ? r.data : null;
  }, []);
  const open = useCallback(async () => {
    const data = await load();
    if (live.current) setFailed(!data);
  }, [load]);
  useEffect(() => {
    live.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void open();
    return () => { live.current = false; };
  }, [open]);

  async function checkAgain() {
    const before = state?.run?.scanned_at ?? '';
    setChecking(true);
    setLate(false);
    const r = await apiRequest(API, { method: 'POST' });
    if (r.ok) {
      const result = await waitForScan({
        live: () => live.current,
        newer: async () => ((await load())?.run?.scanned_at ?? '') > before,
      });
      if (result === 'stopped') return;
      setLate(result === 'late');
    } else if (live.current) toast.error(t('checkFailed'));
    if (live.current) setChecking(false);
  }

  async function explain() {
    const run = state?.run;
    if (!run) return;
    setExplaining(true);
    const r = await apiRequest<{ ok: boolean; reason?: string; explanations?: Explanations }>(`${API}/explain`,
      { method: 'POST', body: { run_id: run.id, ...(item ? { item } : {}) } });
    if (!live.current) return;
    setExplaining(false);
    if (r.ok && r.data.ok && r.data.explanations) {
      const { explanations } = r.data;
      setState((now) => (now?.run?.id === run.id ? { ...now, run: { ...now.run, explanations } } : now));
      return;
    }
    // A refusal the AI settings explain, or someone else's request, or a newer result to show.
    const reason = r.ok ? r.data.reason : undefined;
    toast.error(reason && tAi.has(reason) ? tAi(reason as never) : t('ai.failed'));
    if (!r.ok) void load();
  }

  const action = state?.can_scan && (
    <Button type="button" variant="outline" onClick={() => void checkAgain()} disabled={checking}>
      <RotateCw className="size-4" aria-hidden />{t(checking ? 'checking' : 'checkAgain')}
    </Button>
  );
  const checked = state?.run && <p className="text-sm text-muted-foreground">{t('checkedAt', { time: formatDate(state.run.scanned_at, 'datetime') })}</p>;
  return (
    <div data-testid="automation-health" data-support-area="automation.health" className="mx-auto w-full max-w-[1440px] min-w-0">
      {!item && <PageHeader title={t('title')} primaryAction={action || undefined} />}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">{checked}{item && action}</div>
        {late && <p role="status" className="text-sm text-muted-foreground">{t('stillChecking')}</p>}
        {failed ? <InlineError onRetry={() => void open()} />
          : !state ? <PageLoading rows={4} />
            : <HealthFindings state={state} item={item} explaining={explaining} onExplain={() => void explain()} />}
      </div>
    </div>
  );
}
