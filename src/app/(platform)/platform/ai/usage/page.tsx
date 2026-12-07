'use client';

// Console: AI usage and cost (permission 'ai_usage': super_admin and billing). What AI cost the platform over a
// range of IST days: totals, chat vs embeddings, Bodhinox key vs workspaces' own keys, per workspace (plan, AI
// credits used, tokens, cost, cost per credit), per model and per day, each table as CSV (ids, names and numbers
// only). Below, the daily cost alert: the workspaces above a daily cost; super_admin sets the amount
// (permission 'ai_settings', with a reason, audited). Workspaces never see any of this.

import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { AiCostAlert, AiUsageReport, AiUsageRow } from '@/lib/platform/ai-usage';
import { UsageCsvButton, microToDollarText, useUsd } from '../../../_components/ai-money';
import { platformApi, useErrorText, usePlatformData } from '../../../_components/platform-api';
import { PlatformPermissionGate, usePlatformCan } from '../../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, NoticeMessage, PlanBadge,
  StatCard, StatsSkeleton, StatusPill, Td, Th, Tr, type Notice,
} from '../../../_components/console-ui';

type Preset = '7' | '30' | '90' | 'month';
const PRESETS: Preset[] = ['7', '30', '90', 'month'];
const ALERT_DAYS = [1, 7, 14, 31] as const;
const ALERT_ERRORS = ['invalid', 'invalid_ai_cost_alert', 'reason_required', 'rate_limited'] as const;

const IST_OFFSET_MS = 330 * 60_000;
const istDay = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);

function rangeOf(preset: Preset, now = Date.now()): { from: string; to: string } {
  const to = istDay(now);
  if (preset === 'month') return { from: `${to.slice(0, 7)}-01`, to };
  return { from: istDay(now - (Number(preset) - 1) * 86_400_000), to };
}

const credits = (q: number | null) => (q == null ? null : q / 4);

function Breakdown({ title, rows, label, group, range, showCredits }: {
  title: string; rows: AiUsageRow[]; label: (key: string) => string; group: string; range: { from: string; to: string }; showCredits?: boolean;
}) {
  const t = useTranslations('Platform.aiUsage');
  const format = useFormatter();
  const usd = useUsd();
  return (
    <div className="flex flex-col gap-2" data-testid={`ai-usage-${group}`}>
      <GroupedList header={title}>
        {rows.map((r) => (
          <GroupedListRow key={r.groupKey} title={label(r.groupKey)}
            subtitle={t('rowFacts', { calls: format.number(r.calls), tokens: format.number(r.totalTokens) })
              + (showCredits && r.creditQuarters ? ` · ${t('creditsShort', { credits: format.number(credits(r.creditQuarters) ?? 0) })}` : '')}
            trailing={<span className="text-foreground font-medium tabular-nums">{usd(r.costMicroUsd)}</span>} />
        ))}
      </GroupedList>
      <div className="flex justify-end"><UsageCsvButton group={group} from={range.from} to={range.to} /></div>
    </div>
  );
}

function UnpricedNote({ calls }: { calls: number }) {
  const t = useTranslations('Platform.aiUsage');
  const format = useFormatter();
  if (!calls) return null;
  return (
    <p className="text-footnote text-muted-foreground" data-testid="ai-usage-unpriced">
      {t('unpriced', { calls: format.number(calls) })}{' '}
      <Link href="/platform/ai/prices" className="text-primary hover:underline">{t('unpricedLink')}</Link>
    </p>
  );
}

function Report({ report }: { report: AiUsageReport }) {
  const t = useTranslations('Platform.aiUsage');
  const format = useFormatter();
  const usd = useUsd();
  const { total, range } = report;
  const totalCredits = credits(total.creditQuarters) ?? 0;
  const perCredit = (r: AiUsageRow) => (r.creditQuarters ? usd(Math.round(r.costMicroUsd / (r.creditQuarters / 4))) : '-');
  const days = report.days.filter((d) => d.calls > 0 || (d.creditQuarters ?? 0) > 0);

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" data-testid="ai-usage-totals">
        <div data-testid="ai-usage-total-cost" className="rounded-group border-border bg-card flex h-full min-w-0 flex-col gap-1 border p-4 sm:p-5">
          <span className="text-footnote text-muted-foreground font-medium">{t('totals.cost')}</span>
          <span className="text-foreground text-[26px] leading-8 font-semibold tracking-tight tabular-nums">{usd(total.costMicroUsd)}</span>
          <span className="text-footnote text-muted-foreground">{t('totals.range', { from: format.dateTime(new Date(`${range.from}T12:00:00`), { dateStyle: 'medium' }),
            to: format.dateTime(new Date(`${range.to}T12:00:00`), { dateStyle: 'medium' }) })}</span>
        </div>
        <StatCard label={t('totals.calls')} value={total.calls} />
        <StatCard label={t('totals.tokens')} value={total.totalTokens} />
        <StatCard label={t('totals.credits')} value={totalCredits} sublabel={t('totals.perCredit', { amount: perCredit(total) })} />
      </div>
      <UnpricedNote calls={total.unpricedCalls} />

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <Breakdown title={t('kind.title')} rows={report.kinds} label={(k) => t(`kind.${k}`)} group="kind" range={range} showCredits />
        <Breakdown title={t('keySource.title')} rows={report.keySources.filter((r) => r.groupKey !== 'unknown' || r.calls > 0)}
          label={(k) => t(`keySource.${k}`)} group="key_source" range={range} />
      </div>

      <ConsoleSection title={t('workspaces.title')} description={t('workspaces.help')} testId="ai-usage-workspaces"
        action={<UsageCsvButton group="workspace" from={range.from} to={range.to} />} bodyClassName="px-0 pb-0">
        {report.workspaces.length === 0 ? <p className="text-callout text-muted-foreground px-5 pb-5">{t('none')}</p> : (
          <ConsoleTable label={t('workspaces.title')} className="rounded-none border-x-0 border-b-0">
            <thead><tr>
              <Th>{t('columns.workspace')}</Th><Th hide="md">{t('columns.plan')}</Th><Th align="right" hide="lg">{t('columns.credits')}</Th>
              <Th align="right" hide="xl">{t('columns.tokens')}</Th><Th align="right">{t('columns.cost')}</Th>
              <Th align="right" hide="2xl" wrap>{t('columns.perCredit')}</Th>
            </tr></thead>
            <tbody>
              {report.workspaces.map((r) => (
                <Tr key={r.accountId}>
                  <Td><Link href={`/platform/tenants/${r.accountId}`} className="text-foreground font-medium hover:underline" title={r.accountId ?? ''}>{r.workspaceName}</Link></Td>
                  <Td hide="md">{r.planId ? <PlanBadge id={r.planId} /> : '-'}</Td>
                  <Td align="right" hide="lg">{format.number(credits(r.creditQuarters) ?? 0)}</Td>
                  <Td align="right" hide="xl">{format.number(r.totalTokens)}</Td>
                  <Td align="right">{usd(r.costMicroUsd)}{r.unpricedCalls ? <span className="text-amber-600" title={t('unpricedRow')}> *</span> : null}</Td>
                  <Td align="right" hide="2xl">{perCredit(r)}</Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        )}
      </ConsoleSection>

      <ConsoleSection title={t('models.title')} testId="ai-usage-models" action={<UsageCsvButton group="model" from={range.from} to={range.to} />}
        bodyClassName="px-0 pb-0">
        {report.models.length === 0 ? <p className="text-callout text-muted-foreground px-5 pb-5">{t('none')}</p> : (
          <ConsoleTable label={t('models.title')} className="rounded-none border-x-0 border-b-0">
            <thead><tr>
              <Th>{t('columns.model')}</Th><Th hide="md">{t('columns.kind')}</Th><Th align="right" hide="lg">{t('columns.calls')}</Th>
              <Th align="right" hide="xl">{t('columns.tokens')}</Th><Th align="right">{t('columns.cost')}</Th>
            </tr></thead>
            <tbody>
              {report.models.map((r) => (
                <Tr key={`${r.groupKey}:${r.provider}:${r.model}`}>
                  <Td><span className="text-foreground font-medium break-all">{r.model}</span>
                    <span className="text-footnote text-muted-foreground block">{r.provider}</span></Td>
                  <Td hide="md">{t(`kind.${r.groupKey}`)}</Td>
                  <Td align="right" hide="lg">{format.number(r.calls)}</Td>
                  <Td align="right" hide="xl">{format.number(r.totalTokens)}</Td>
                  <Td align="right">{r.unpricedCalls === r.calls && r.calls > 0
                    ? <StatusPill tone="amber">{t('priceMissing')}</StatusPill> : usd(r.costMicroUsd)}</Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        )}
      </ConsoleSection>

      <ConsoleSection title={t('days.title')} testId="ai-usage-days" action={<UsageCsvButton group="day" from={range.from} to={range.to} />}
        bodyClassName="px-0 pb-0">
        {days.length === 0 ? <p className="text-callout text-muted-foreground px-5 pb-5">{t('none')}</p> : (
          <ConsoleTable label={t('days.title')} className="rounded-none border-x-0 border-b-0">
            <thead><tr>
              <Th>{t('columns.day')}</Th><Th align="right" hide="md">{t('columns.calls')}</Th><Th align="right" hide="lg">{t('columns.credits')}</Th>
              <Th align="right" hide="xl">{t('columns.tokens')}</Th><Th align="right">{t('columns.cost')}</Th>
            </tr></thead>
            <tbody>
              {[...days].reverse().map((r) => (
                <Tr key={r.day}>
                  <Td>{r.day ? format.dateTime(new Date(`${r.day}T12:00:00`), { dateStyle: 'medium' }) : '-'}</Td>
                  <Td align="right" hide="md">{format.number(r.calls)}</Td>
                  <Td align="right" hide="lg">{format.number(credits(r.creditQuarters) ?? 0)}</Td>
                  <Td align="right" hide="xl">{format.number(r.totalTokens)}</Td>
                  <Td align="right">{usd(r.costMicroUsd)}</Td>
                </Tr>
              ))}
            </tbody>
          </ConsoleTable>
        )}
      </ConsoleSection>
    </div>
  );
}

function AlertEditor({ alert, onSaved }: { alert: AiCostAlert; onSaved: () => void }) {
  const t = useTranslations('Platform.aiUsage.alert');
  const errorText = useErrorText();
  const [amount, setAmount] = useState(alert.dailyMicroUsd ? microToDollarText(alert.dailyMicroUsd) : '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const valid = /^\d{1,7}(\.\d{1,6})?$/.test(amount.trim()) && Number(amount) > 0;
  const reasonOk = reason.trim().length >= 10;

  async function save(daily: string | null) {
    setBusy(true);
    setNotice(null);
    try {
      const result = await platformApi<{ changed: boolean }>('/api/platform/ai/usage/alert', { method: 'PUT', body: { daily, reason: reason.trim() } });
      setNotice({ text: result.changed ? t('saved') : t('unchanged') });
      setReason('');
      onSaved();
    } catch (e) {
      setNotice({ text: errorText(e, ALERT_ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="border-border mt-4 flex flex-col gap-3 border-t pt-4" onSubmit={(e) => { e.preventDefault(); if (valid && reasonOk) void save(amount.trim()); }}
      data-testid="ai-cost-alert-editor">
      <div className="flex flex-col gap-1.5 sm:max-w-xs">
        <Label htmlFor="ai-alert-amount">{t('amount')}</Label>
        <Input id="ai-alert-amount" inputMode="decimal" autoComplete="off" placeholder="25" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <p className="text-footnote text-muted-foreground">{t('amountHelp')}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ai-alert-reason">{t('reason')}</Label>
        <Textarea id="ai-alert-reason" minLength={10} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        {!reasonOk && <p className="text-footnote text-muted-foreground">{t('reasonHelp')}</p>}
      </div>
      <NoticeMessage notice={notice} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={busy || !valid || !reasonOk}>{busy ? t('saving') : t('save')}</Button>
        {alert.dailyMicroUsd !== null && (
          <Button type="button" variant="outline" disabled={busy || !reasonOk} onClick={() => void save(null)}>{t('turnOff')}</Button>
        )}
      </div>
    </form>
  );
}

function AlertSection() {
  const t = useTranslations('Platform.aiUsage.alert');
  const usd = useUsd();
  const canEdit = usePlatformCan('ai_settings');
  const [days, setDays] = useState<number>(7);
  const { data, error, retry } = usePlatformData<AiCostAlert>(`/api/platform/ai/usage/alert?days=${days}`);
  return (
    <ConsoleSection title={t('title')} description={t('help')} testId="ai-cost-alert"
      action={data?.dailyMicroUsd ? <StatusPill tone="blue">{t('threshold', { amount: usd(data.dailyMicroUsd) })}</StatusPill>
        : data ? <StatusPill tone="neutral">{t('off')}</StatusPill> : null}>
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
      {!data && !error && <CardSkeleton count={1} lines={2} />}
      {data && (
        <div className="flex flex-col gap-3">
          {data.dailyMicroUsd !== null && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-footnote text-muted-foreground">
                  {data.updatedBy && t('lastChanged', { email: data.updatedBy })} <ConsoleDate value={data.updatedAt} time />
                </p>
                <Select value={String(days)} onValueChange={(v) => { if (v) setDays(Number(v)); }}>
                  <SelectTrigger aria-label={t('window')} className="min-h-11 w-44 sm:min-h-9">
                    <SelectValue>{(v: string | null) => (v ? t('lastDays', { days: Number(v) }) : '')}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {ALERT_DAYS.map((d) => <SelectItem key={d} value={String(d)}>{t('lastDays', { days: d })}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {data.workspaces.length === 0 ? <p className="text-callout text-muted-foreground">{t('noneAbove')}</p> : (
                <GroupedList>
                  {data.workspaces.map((w) => (
                    <GroupedListRow key={`${w.accountId}:${w.day}`} href={`/platform/tenants/${w.accountId}`} title={w.workspaceName}
                      subtitle={<ConsoleDate value={w.day} />}
                      trailing={<span className="font-medium text-amber-700 tabular-nums dark:text-amber-400">{usd(w.costMicroUsd)}</span>} />
                  ))}
                </GroupedList>
              )}
            </>
          )}
          {data.dailyMicroUsd === null && <p className="text-callout text-muted-foreground">{t('offHelp')}</p>}
          {canEdit && <AlertEditor key={`${data.dailyMicroUsd}`} alert={data} onSaved={retry} />}
        </div>
      )}
    </ConsoleSection>
  );
}

function UsageContent() {
  const t = useTranslations('Platform.aiUsage');
  const [preset, setPreset] = useState<Preset>('30');
  const range = useMemo(() => rangeOf(preset), [preset]);
  const { data, error, retry } = usePlatformData<AiUsageReport>(`/api/platform/ai/usage?from=${range.from}&to=${range.to}`);
  return (
    <div className="flex flex-col gap-6" data-support-area="platform.ai.usage">
      <ConsolePageHeader title={t('title')} description={t('intro')} audited={false}>
        <SegmentedControl aria-label={t('rangeLabel')} value={preset} onValueChange={setPreset}
          options={PRESETS.map((p) => ({ value: p, label: t(`ranges.${p}`) }))} />
      </ConsolePageHeader>
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
      {!data && !error && <><StatsSkeleton /><CardSkeleton count={2} /></>}
      {data && (data.total.calls === 0 && (data.total.creditQuarters ?? 0) === 0
        ? <ConsoleEmpty title={t('emptyTitle')} body={t('emptyBody')} />
        : <Report report={data} />)}
      <AlertSection />
    </div>
  );
}

export default function PlatformAiUsagePage() {
  return <PlatformPermissionGate permission="ai_usage"><UsageContent /></PlatformPermissionGate>;
}
