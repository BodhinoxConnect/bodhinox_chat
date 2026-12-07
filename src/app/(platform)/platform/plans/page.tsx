'use client';

// Console: plans and prices. A plan edit is previewed (which tightened limits
// would put workspaces over), then published as the plan's next version;
// subscribers stay on the version they are pinned to until an admin moves
// them (audited, archives extras, never deletes). 'enterprise' is the legacy
// fallback of every workspace without a subscription: no finite limit and no
// feature turned off. Prices (monthly and yearly, GST-inclusive, history kept)
// are saved through PUT /api/billing/admin/prices. Above the editors, a read-only comparison of
// every plan's live terms (features as ticks, limits as values), grouped like the plan panel.

import { Fragment, useCallback, useEffect, useState } from 'react';
import { Check, Lock, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { FEATURE_GROUPS, FEATURES, LIMITS } from '@/lib/billing/entitlements-catalogue';
import { INTERVALS } from '@/lib/billing/intervals';
import type { PlanPreview, PlatformPlanPrice, PlatformPlanRow, PlatformPlanVersion } from '@/types/platform';
import { platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, NoticeMessage, PlanBadge, StatusPill, Tag,
  Td, Th, Tr, widestHide, type DetailItem, type Notice,
} from '../../_components/console-ui';
import { fromBytes, isByteLimit, toBytes, type ByteUnit } from '../../_components/console-model';
import { useLimitText } from '../../_components/limit-text';
import { UnitSelect } from '../../_components/unit-select';

const PLAN_ERRORS = ['invalid_plan_terms', 'plan_locked', 'unknown_plan', 'invalid_request', 'reason_required', 'stale_version', 'preview_mismatch'] as const;
const PRICE_ERRORS = ['invalidPrice'] as const;

interface Catalogue {
  plans: PlatformPlanRow[];
  prices: PlatformPlanPrice[];
  billingConfigured: boolean;
}

function PlatformPlansPageContent() {
  const t = useTranslations('Platform.plans');
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(
    () => platformApi<Catalogue>('/api/platform/plans').then((c) => { setCatalogue(c); setFailed(false); }, () => setFailed(true)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.plans">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => void load()} />}
      {!catalogue && !failed && <CardSkeleton count={3} lines={5} />}
      {catalogue && (
        <>
          <PlanComparison plans={catalogue.plans} />
          <h2 className="text-title-3 text-foreground mt-2">{t('plansHeading')}</h2>
          {/* Keyed by plan only: a publish reloads the plan without losing the editor's result message. */}
          {catalogue.plans.map((plan) => <PlanEditor key={plan.id} plan={plan} onChanged={load} />)}
          <h2 className="text-title-3 text-foreground mt-4">{t('prices.title')}</h2>
          <Prices catalogue={catalogue} onChanged={load} />
        </>
      )}
    </div>
  );
}

/** Every plan's live terms side by side; read-only. */
function PlanComparison({ plans }: { plans: PlatformPlanRow[] }) {
  const t = useTranslations('Platform.compare');
  const groups = useTranslations('Plan.groups');
  const features = useTranslations('Settings.plan.features');
  const text = useLimitText();
  const groupRow = (label: string) => (
    <tr>
      <th colSpan={plans.length + 1}
        className="bg-card-2 border-border text-muted-foreground border-b px-5 py-2 text-left text-[11px] font-semibold tracking-[0.04em] uppercase">
        {label}
      </th>
    </tr>
  );
  return (
    <section className="flex flex-col gap-2" aria-labelledby="compare-plans">
      <h2 id="compare-plans" className="text-title-3 text-foreground mt-2">{t('title')}</h2>
      <p className="text-subhead text-muted-foreground -mt-1 max-w-[68ch]">{t('description')}</p>
      <ConsoleTable label={t('title')} testId="platform-plan-comparison">
        <thead>
          <tr>
            <Th>{t('item')}</Th>
            {plans.map((p) => <Th key={p.id} align="right"><span className="normal-case">{p.name}</span></Th>)}
          </tr>
        </thead>
        <tbody>
          {FEATURE_GROUPS.map((group) => (
            <Fragment key={group.id}>
              {groupRow(groups(group.id))}
              {group.features.map((f) => (
                <Tr key={f}>
                  <th scope="row" className="border-border text-foreground border-b px-3 py-2 pl-5 text-left font-normal">{features(f)}</th>
                  {plans.map((p) => (
                    <Td key={p.id} align="right" className="h-10 py-2">
                      {p.features[f] === true
                        ? <Check className="ml-auto size-4 text-emerald-500" aria-label={t('included')} />
                        : <X className="text-muted-foreground/70 ml-auto size-4" aria-label={t('notIncluded')} />}
                    </Td>
                  ))}
                </Tr>
              ))}
            </Fragment>
          ))}
          {groupRow(t('limits'))}
          {LIMITS.map((k) => (
            <Tr key={k}>
              <th scope="row" className="border-border text-foreground border-b px-3 py-2 pl-5 text-left font-normal">{text.label(k)}</th>
              {plans.map((p) => (
                <Td key={p.id} align="right" className="h-10 py-2 whitespace-nowrap">
                  {text.amount(k, typeof p.limits[k] === 'number' ? (p.limits[k] as number) : null)}
                </Td>
              ))}
            </Tr>
          ))}
        </tbody>
      </ConsoleTable>
    </section>
  );
}

/** One limit as typed: empty = unlimited; storage limits in GB or MB (stored in bytes). */
type LimitInput = { value: string; unit: ByteUnit };
type Draft = { features: Record<string, boolean>; limits: Record<string, LimitInput> };

const toDraft = (plan: PlatformPlanRow): Draft => ({
  features: Object.fromEntries(FEATURES.map((f) => [f, plan.features[f] === true])),
  limits: Object.fromEntries(LIMITS.map((k) => {
    const n = plan.limits[k];
    if (typeof n !== 'number') return [k, { value: '', unit: 'GB' }];
    return [k, isByteLimit(k) ? fromBytes(n) : { value: String(n), unit: 'GB' }];
  })),
});

/** The request body, or null when a limit is not a non-negative whole number (GB and MB may have decimals). */
function toBody(draft: Draft): { features: Record<string, boolean>; limits: Record<string, number | null> } | null {
  const limits: Record<string, number | null> = {};
  for (const [k, { value, unit }] of Object.entries(draft.limits)) {
    const trimmed = value.trim();
    if (trimmed === '') { limits[k] = null; continue; }
    if (isByteLimit(k)) {
      const bytes = toBytes(trimmed, unit);
      if (bytes === null) return null;
      limits[k] = bytes;
      continue;
    }
    const n = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(n)) return null;
    limits[k] = n;
  }
  return { features: draft.features, limits };
}

function PlanEditor({ plan, onChanged }: { plan: PlatformPlanRow; onChanged: () => Promise<void> }) {
  const t = useTranslations('Platform.plans');
  const groups = useTranslations('Plan.groups');
  const features = useTranslations('Settings.plan.features');
  const format = useFormatter();
  const text = useLimitText();
  const errorText = useErrorText();
  const locked = plan.id === 'enterprise';
  const [draft, setDraft] = useState<Draft>(() => toDraft(plan));
  const [preview, setPreview] = useState<{ body: string; data: PlanPreview } | null>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<'preview' | 'publish' | 'move' | 'versions' | null>(null);
  const [message, setMessage] = useState<Notice>(null);
  const [versions, setVersions] = useState<PlatformPlanVersion[] | null>(null);
  // A newly published (or moved) version reloads the plan: start the editor from it, keep the message.
  const [version, setVersion] = useState(plan.currentVersion);
  if (version !== plan.currentVersion) {
    setVersion(plan.currentVersion);
    setDraft(toDraft(plan));
    setPreview(null);
    setNote('');
    setVersions(null);
  }

  const body = toBody(draft);
  const bodyKey = body ? JSON.stringify(body) : null;
  const previewCurrent = preview !== null && preview.body === bodyKey;
  const fail = (error: unknown) => setMessage({ text: errorText(error, PLAN_ERRORS, (code) => t(`errors.${code}`)), error: true });
  const amount = (key: string, n: number | null) => (n === null ? t('unlimited') : text.amount(key, n));

  async function runPreview() {
    if (!body) return setMessage({ text: t('errors.invalid_plan_terms'), error: true });
    setBusy('preview');
    setMessage(null);
    try {
      setPreview({ body: bodyKey!, data: await platformApi<PlanPreview>(`/api/platform/plans/${plan.id}/preview`, { body }) });
    } catch (error) {
      setPreview(null);
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    if (!body || !previewCurrent) return;
    setBusy('publish');
    setMessage(null);
    try {
      const published = await platformApi<{ version: number; archiveQueued?: boolean }>(`/api/platform/plans/${plan.id}/publish`,
        { body: { ...body, note: note.trim() || null, previewHash: preview.data.preview_hash } });
      setMessage({ text: t(published.archiveQueued ? 'publishedArchiveQueued' : 'published', { version: published.version }) });
      await onChanged();
    } catch (error) {
      setPreview(null);
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function move() {
    setBusy('move');
    setMessage(null);
    try {
      const r = await platformApi<{ moved: number; archivedWorkspaces: number | null; failedAccounts?: string[]; archiveQueued?: boolean }>(
        `/api/platform/plans/${plan.id}/move`, { body: { reason: reason.trim(), version: plan.currentVersion } });
      setMessage({ text: r.archiveQueued ? t('movedArchiveQueued', { moved: r.moved })
        : t('moved', { moved: r.moved, archived: r.archivedWorkspaces ?? 0, failed: r.failedAccounts?.length ?? 0 }) });
      setReason('');
      await onChanged();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function toggleVersions() {
    if (versions) return setVersions(null);
    setBusy('versions');
    try {
      setVersions((await platformApi<{ versions: PlatformPlanVersion[] }>(`/api/platform/plans/${plan.id}`)).versions);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  return (
    <ConsoleSection
      testId={`platform-plan-${plan.id}`}
      title={(
        <>
          {plan.name}
          <span className="text-subhead text-muted-foreground font-normal tabular-nums">v{plan.currentVersion}</span>
          <Tag>{t('subscribers', { count: plan.subscribers })}</Tag>
          {plan.pinnedOld > 0 && <StatusPill tone="amber">{t('pinnedOld', { count: plan.pinnedOld })}</StatusPill>}
        </>
      )}
      description={locked ? <span className="inline-flex items-start gap-1.5"><Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />{t('enterpriseLocked')}</span> : undefined}
      action={(
        <Button type="button" variant="ghost" size="sm" disabled={busy !== null} onClick={() => void toggleVersions()}>
          {versions ? t('hideVersions') : t('showVersions')}
        </Button>
      )}
    >
      <div className="flex flex-col gap-6 text-sm">
        <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="text-footnote text-muted-foreground mb-2 font-semibold tracking-wide uppercase">{t('features')}</legend>
            {FEATURE_GROUPS.map((group) => (
              <div key={group.id} role="group" aria-labelledby={`${plan.id}-group-${group.id}`} className="flex flex-col">
                <p id={`${plan.id}-group-${group.id}`} className="text-footnote text-muted-foreground mt-1">{groups(group.id)}</p>
                <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                  {group.features.map((f) => (
                    <label key={f} title={f} className="flex min-h-11 items-center gap-2.5 sm:min-h-9">
                      <Checkbox checked={draft.features[f]} disabled={locked && plan.features[f] === true}
                        onCheckedChange={(checked) => setDraft((d) => ({ ...d, features: { ...d.features, [f]: checked === true } }))} />
                      <span className="text-foreground">{features(f)}</span>
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </fieldset>
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="text-footnote text-muted-foreground mb-2 font-semibold tracking-wide uppercase">{t('limits')}</legend>
            <p className="text-footnote text-muted-foreground -mt-1 mb-1">{t('limitsHint')}</p>
            <div className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
              {LIMITS.map((k) => {
                const bytes = isByteLimit(k);
                const setLimit = (next: Partial<LimitInput>) => setDraft((d) => ({ ...d, limits: { ...d.limits, [k]: { ...d.limits[k], ...next } } }));
                return (
                  <div key={k} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <Label htmlFor={`${plan.id}-${k}`} className="text-foreground truncate font-normal">{text.label(k)}</Label>
                    <div className="flex items-center justify-end gap-1.5">
                      <Input id={`${plan.id}-${k}`} inputMode={bytes ? 'decimal' : 'numeric'} value={draft.limits[k].value} disabled={locked}
                        placeholder={t('unlimited')} className={bytes ? 'w-24 text-right tabular-nums' : 'w-[7.5rem] text-right tabular-nums'}
                        onChange={(e) => setLimit({ value: e.target.value })} />
                      {bytes && <UnitSelect value={draft.limits[k].unit} disabled={locked} label={t('unitFor', { name: text.label(k) })}
                        onChange={(unit) => setLimit({ unit })} />}
                    </div>
                  </div>
                );
              })}
            </div>
          </fieldset>
        </div>

        <div className="border-border flex flex-wrap items-center gap-2 border-t pt-4">
          <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void runPreview()}>{t('preview')}</Button>
          <Button type="button" variant="ghost" disabled={busy !== null} onClick={() => { setDraft(toDraft(plan)); setPreview(null); }}>
            {t('reset')}
          </Button>
        </div>

        {previewCurrent && (
          <div className="bg-card-2 border-border flex flex-col gap-3 rounded-control border p-4" data-testid="platform-plan-preview">
            <p className="text-callout text-foreground font-medium">{t('affected', { count: preview.data.affected_workspaces })}</p>
            {preview.data.tightened.length === 0 ? <p className="text-muted-foreground">{t('noTightening')}</p> : (
              <ul className="flex flex-col gap-1">
                {preview.data.tightened.map((x) => (
                  <li key={x.key} className="flex flex-wrap items-center gap-x-2">
                    <span className="text-foreground font-medium">{text.label(x.key)}</span>
                    <span className="tabular-nums">{t('tightened', { from: amount(x.key, x.current), to: amount(x.key, x.next) })}</span>
                    <span className="text-muted-foreground">{x.over === null ? t('overSoft') : t('over', { count: x.over })}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-footnote text-muted-foreground">{t('pinnedStay')}</p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
                <Label htmlFor={`${plan.id}-note`}>{t('note')}</Label>
                <Input id={`${plan.id}-note`} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
              </div>
              <Button type="button" disabled={busy !== null} onClick={() => void publish()}>
                {t('publish', { version: plan.currentVersion + 1 })}
              </Button>
            </div>
          </div>
        )}
        {plan.pinnedOld > 0 && (
          <div className="flex flex-col gap-3 rounded-control border border-amber-500/30 bg-amber-500/8 p-4">
            <p className="text-callout text-foreground">{t('moveIntro', { count: plan.pinnedOld, version: plan.currentVersion })}</p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex min-w-0 flex-[1_1_16rem] flex-col gap-1.5">
                <Label htmlFor={`${plan.id}-reason`}>{t('reason')}</Label>
                <Input id={`${plan.id}-reason`} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </div>
              <Button type="button" variant="destructive" disabled={busy !== null || reason.trim().length < 10} onClick={() => void move()}>
                {t('move', { version: plan.currentVersion })}
              </Button>
            </div>
          </div>
        )}
        <NoticeMessage notice={message} />
        {versions && (
          <ol className="divide-border border-border divide-y rounded-control border" data-testid="platform-plan-versions">
            {versions.map((v) => (
              <li key={v.id} className="flex flex-col gap-1 px-4 py-3">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-foreground font-medium">{t('version', { version: v.version })}</span>
                  <span className="text-muted-foreground text-xs">{format.dateTime(new Date(v.createdAt), { dateStyle: 'medium', timeStyle: 'short' })}</span>
                  {v.createdByEmail && <span className="text-muted-foreground text-xs">{v.createdByEmail}</span>}
                </span>
                {v.note && <span className="text-foreground">{v.note}</span>}
                <span className="text-muted-foreground text-xs break-words">
                  {Object.entries(v.limits).filter(([, x]) => typeof x === 'number')
                    .map(([k, x]) => t('limitIs', { limit: text.label(k), value: amount(k, x as number) })).join(' · ') || t('allUnlimited')}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </ConsoleSection>
  );
}

function Prices({ catalogue, onChanged }: { catalogue: Catalogue; onChanged: () => Promise<void> }) {
  const t = useTranslations('Platform.plans.prices');
  const format = useFormatter();
  const errorText = useErrorText();
  const [plan, setPlan] = useState(catalogue.plans.find((p) => p.id !== 'enterprise' && p.id !== 'free')?.id ?? catalogue.plans[0]?.id ?? '');
  const [interval, setBillingInterval] = useState<'month' | 'quarter' | 'year'>('month');
  const [rupees, setRupees] = useState('');
  const [providerPlanId, setProviderPlanId] = useState('');
  const [active, setActive] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    const amount = Math.round(Number(rupees) * 100);
    if (!Number.isSafeInteger(amount) || amount <= 0) return setMessage({ text: t('errors.invalidPrice'), error: true });
    setBusy(true);
    setMessage(null);
    try {
      await platformApi('/api/billing/admin/prices', { method: 'PUT', body: { plan, interval, amount_minor: amount, provider_plan_id: providerPlanId.trim(), active } });
      setMessage({ text: t('saved') });
      setRupees('');
      setProviderPlanId('');
      await onChanged();
    } catch (error) {
      setMessage({ text: errorText(error, PRICE_ERRORS, (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  const money = (minor: number, currency: string) => format.number(minor / 100, { style: 'currency', currency });
  const planName = (id: string) => catalogue.plans.find((p) => p.id === id)?.name ?? null;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-subhead text-muted-foreground -mt-2 max-w-[68ch]">{t('intro')}</p>
      {!catalogue.billingConfigured && <StatusPill tone="amber" className="h-auto py-1 whitespace-normal">{t('notConfigured')}</StatusPill>}
      {catalogue.prices.length === 0 ? <p className="text-callout text-muted-foreground">{t('empty')}</p> : (
        <ConsoleTable label={t('title')}>
          <thead>
            <tr>
              <Th>{t('plan')}</Th>
              <Th>{t('interval')}</Th>
              <Th align="right">{t('amount')}</Th>
              <Th hide="2xl">{t('providerPlan')}</Th>
              <Th>{t('state')}</Th>
              <Th hide="xl">{t('updated')}</Th>
            </tr>
          </thead>
          <tbody>
            {catalogue.prices.map((p) => {
              const details: DetailItem[] = [
                [t('updated'), <ConsoleDate key="u" value={p.updatedAt} />, 'xl'],
                [t('providerPlan'), <span key="p" className="font-mono">{p.providerPlanId}</span>, '2xl'],
              ];
              return (
              <Fragment key={p.providerPlanId}>
              <Tr joined={widestHide(details)}>
                <Td><PlanBadge id={p.plan} name={planName(p.plan)} /></Td>
                <Td>{t(`intervals.${p.interval}`)}</Td>
                <Td align="right" className="text-foreground font-medium">{money(p.amountMinor, p.currency)}</Td>
                <Td hide="2xl" className="text-muted-foreground font-mono text-xs">{p.providerPlanId}</Td>
                <Td>{p.active ? <StatusPill tone="green">{t('active')}</StatusPill> : <StatusPill tone="neutral">{t('retired')}</StatusPill>}</Td>
                <Td hide="xl" className="text-muted-foreground"><ConsoleDate value={p.updatedAt} /></Td>
              </Tr>
              <DetailsRow colSpan={6} items={details} />
              </Fragment>
              );
            })}
          </tbody>
        </ConsoleTable>
      )}
      <ConsoleSection title={t('addTitle')} description={t('history')}>
        <form onSubmit={save} className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="price-plan">{t('plan')}</Label>
            <Select value={plan || null} onValueChange={(v) => { if (v) setPlan(String(v)); }}>
              <SelectTrigger id="price-plan" className="min-h-11 w-full sm:min-h-9">
                <SelectValue placeholder={t('plan')}>{(v: string | null) => {
                  const p = catalogue.plans.find((x) => x.id === v);
                  return p ? p.name : t('plan');
                }}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {catalogue.plans.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <p className="text-sm font-medium">{t('interval')}</p>
            <SegmentedControl<'month' | 'quarter' | 'year'> aria-label={t('interval')} value={interval} onValueChange={setBillingInterval}
              options={INTERVALS.map((value) => ({ value, label: t(`intervals.${value}`) }))} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="price-amount">{t('amountInr')}</Label>
            <Input id="price-amount" inputMode="decimal" required value={rupees} onChange={(e) => setRupees(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="price-provider">{t('providerPlan')}</Label>
            <Input id="price-provider" required placeholder="plan_..." value={providerPlanId} onChange={(e) => setProviderPlanId(e.target.value)} />
          </div>
          <label className="flex min-h-11 items-center gap-2.5 self-end text-sm sm:min-h-9">
            <Checkbox checked={active} onCheckedChange={(checked) => setActive(checked === true)} />
            {t('activeLabel')}
          </label>
          <div className="self-end">
            <Button type="submit" disabled={busy}>{t('save')}</Button>
          </div>
        </form>
        {message && <div className="mt-4"><NoticeMessage notice={message} /></div>}
      </ConsoleSection>
    </div>
  );
}

export default function PlatformPlansPage() {
  return <PlatformPermissionGate permission="plans"><PlatformPlansPageContent /></PlatformPermissionGate>;
}
