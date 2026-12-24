'use client';

// Workspace › Plan and features: GET /api/platform/tenants/:id/entitlements. Features grouped as the
// plan panel groups them, each with the plan's value, the admin override (Follow plan / Always on /
// Always off) and the effective result; limits in catalogue order with the plan value, add-on extra,
// used, effective and an override (plan / unlimited / a number; storage in GB or MB, stored in
// bytes). Changes are staged here and saved together through one dialog with a reason and an
// optional end date, as the whole override set (PUT, super_admin only); "Edit end date" saves the
// stored set with a new end date. An expired override no longer applies: the editor starts empty
// and nothing expired is sent again unless the admin adds it back. The page shows the server's
// answer, never a guess. Other roles see the same facts read-only.

import { Fragment, useState } from 'react';
import { Check, X } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { FEATURE_GROUPS } from '@/lib/billing/entitlements-catalogue';
import type { PlatformEntitlementLimit, PlatformEntitlements, PlatformEntitlementsChange } from '@/types/platform';
import { platformApi, useErrorText, usePlatformData } from '../../../_components/platform-api';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, DetailsRow, PlanBadge, StatusMessage, Tag, Td, Th, Tr, widestHide,
  type DetailItem,
} from '../../../_components/console-ui';
import {
  changedKeys, hasChanges, inCatalogueOrder, isByteLimit, liveView, overrideBody, overrideExpired, overrideSet, overrideSummary, REASON_MAX, reasonOk, stageFrom,
  type LimitDraft, type StagedOverrides,
} from '../../../_components/console-model';
import { useLimitText } from '../../../_components/limit-text';
import { addMonths, fromDay, toDay } from '../../../_components/subscription-dates';
import { UnitSelect } from '../../../_components/unit-select';
import { DatePicker } from '@/components/ui/date-picker';

/** The PUT answer; `archiveQueued` once archiving extras runs in the background (older servers leave it out). */
type EntitlementsChange = PlatformEntitlementsChange & { archiveQueued?: boolean };

const ERRORS = ['invalid', 'reason_required', 'invalid_entitlement_override', 'invalid_override_expiry', 'not_found'] as const;
type FeatureChoice = 'plan' | 'on' | 'off';
const toChoice = (v: boolean | null): FeatureChoice => (v === null ? 'plan' : v ? 'on' : 'off');
const fromChoice = (c: FeatureChoice): boolean | null => (c === 'plan' ? null : c === 'on');

function OnOff({ on }: { on: boolean }) {
  const t = useTranslations('Platform.workspace');
  return (
    <span className={on ? 'text-foreground inline-flex items-center gap-1' : 'text-muted-foreground inline-flex items-center gap-1'}>
      {on ? <Check className="size-4 text-emerald-500" aria-hidden /> : <X className="size-4" aria-hidden />}
      {t(on ? 'on' : 'off')}
    </span>
  );
}

/** One line in plain words: the plan and what Bodhinox changed on top of it, until when. */
function PlanSummaryLine({ view, expiresAt }: { view: PlatformEntitlements; expiresAt: string | null }) {
  const t = useTranslations('Platform.planSummary');
  const format = useFormatter();
  const s = overrideSummary(view);
  const parts = [
    s.unlocked ? t('unlocked', { count: s.unlocked }) : null,
    s.locked ? t('locked', { count: s.locked }) : null,
    s.raised ? t('raised', { count: s.raised }) : null,
    s.lowered ? t('lowered', { count: s.lowered }) : null,
  ].filter((x): x is string => x !== null);
  const plan = view.plan.name;
  const text = parts.length === 0 ? t('plain', { plan })
    : expiresAt ? t('withChangesUntil', { plan, changes: format.list(parts, { type: 'conjunction' }), date: format.dateTime(new Date(expiresAt), { dateStyle: 'medium' }) })
      : t('withChanges', { plan, changes: format.list(parts, { type: 'conjunction' }) });
  return <p className="text-title-3 text-foreground" data-testid="plan-summary-line">{text}</p>;
}

export function PlanTab({ accountId, canEdit }: { accountId: string; canEdit: boolean }) {
  const t = useTranslations('Platform.workspace');
  const format = useFormatter();
  const { data: answer, error, retry, setData } = usePlatformData<PlatformEntitlements>(`/api/platform/tenants/${encodeURIComponent(accountId)}/entitlements`);
  // Local edits belong to the server answer they started from; a new answer starts from its stored set.
  const [draft, setDraft] = useState<{ base: PlatformEntitlements; staged: StagedOverrides } | null>(null);
  const [dialog, setDialog] = useState<'save' | 'remove' | 'expiry' | null>(null);
  const [result, setResult] = useState<string | null>(null);

  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!answer) return <CardSkeleton count={2} lines={6} />;

  const stored = answer.override;
  const expired = stored ? overrideExpired(stored.expiresAt) : false;
  // An expired override no longer applies: the editor works as if none were stored.
  const view = liveView(answer);
  const staged = draft?.base === answer ? draft.staged : stageFrom(view);
  const setStaged = (next: (s: StagedOverrides) => StagedOverrides) => setDraft({ base: answer, staged: next(staged) });
  const changed = changedKeys(view, staged);
  const dirty = hasChanges(view, staged);
  const valid = overrideSet(staged) !== null;

  return (
    <div className="flex flex-col gap-4" data-testid="workspace-plan-tab">
      <PlanSummaryLine view={view} expiresAt={expired ? null : stored?.expiresAt ?? null} />
      <ConsoleSection title={t('overrideTitle')} testId="override-summary"
        description={<span className="inline-flex flex-wrap items-center gap-2">{t('planIs')} <PlanBadge id={view.plan.id} name={view.plan.name} version={view.plan.version} /></span>}
        action={canEdit && stored ? (
          <>
            {!expired && !dirty && <Button type="button" variant="outline" size="sm" onClick={() => setDialog('expiry')}>{t('editEndDate')}</Button>}
            <Button type="button" variant="ghost" size="sm" onClick={() => setDialog('remove')}>{t('removeAll')}</Button>
          </>
        ) : undefined}>
        {stored ? (
          <div className="flex flex-col gap-3">
            {expired && stored.expiresAt && (
              <p className="text-callout rounded-control border border-amber-500/30 bg-amber-500/8 px-3 py-2.5" data-testid="override-expired">
                {t('expiredEnded', { date: format.dateTime(new Date(stored.expiresAt), { dateStyle: 'medium' }) })}
              </p>
            )}
            <p className="text-callout text-foreground break-words">{stored.reason}</p>
            <p className="text-footnote text-muted-foreground">
              {t('setBy', { email: stored.setByEmail })} · <ConsoleDate value={stored.updatedAt} time /> · {stored.expiresAt
                ? <>{t(expired ? 'ended' : 'ends')} <ConsoleDate value={stored.expiresAt} time /></> : t('noExpiry')}
            </p>
          </div>
        ) : <p className="text-callout text-muted-foreground">{t('noOverride')}</p>}
        {result && <div className="mt-4"><StatusMessage>{result}</StatusMessage></div>}
      </ConsoleSection>

      {!canEdit && <p className="text-footnote text-muted-foreground">{t('readOnly')}</p>}

      <ConsoleSection title={t('featuresTitle')} description={t('featuresHelp')} bodyClassName="flex flex-col gap-5">
        {FEATURE_GROUPS.map((group) => (
          <FeatureGroup key={group.id} groupId={group.id} keys={group.features} view={view} staged={staged} changed={changed} canEdit={canEdit}
            onChange={(key, value) => setStaged((s) => ({ ...s, features: { ...s.features, [key]: value } }))} />
        ))}
      </ConsoleSection>

      <section className="flex flex-col gap-2">
        <div className="px-1">
          <h2 className="text-headline text-foreground">{t('limitsTitle')}</h2>
          <p className="text-footnote text-muted-foreground mt-1">{t('limitsHelp')}</p>
        </div>
        <LimitsTable view={view} staged={staged} changed={changed} canEdit={canEdit}
          onChange={(key, d) => setStaged((s) => ({ ...s, limits: { ...s.limits, [key]: d } }))} />
        {!valid && <p role="alert" className="text-destructive text-sm">{t('invalidNumber')}</p>}
      </section>

      {/* The save bar appears only with unsaved changes, so otherwise it never sits over the list. */}
      <p className="sr-only" aria-live="polite">{dirty ? t('changeCount', { count: changed.size }) : ''}</p>
      {canEdit && dirty && (
        <div data-testid="override-save-bar" className="bg-background/90 border-border sticky bottom-0 z-20 -mx-1 flex flex-wrap items-center gap-2 border-t px-1 py-3 backdrop-blur">
          <span className="text-footnote text-muted-foreground mr-auto">{t('changeCount', { count: changed.size })}</span>
          <Button type="button" variant="outline" onClick={() => setDraft(null)}>{t('discard')}</Button>
          <Button type="button" disabled={!valid} onClick={() => setDialog('save')}>{t('review')}</Button>
        </div>
      )}

      {canEdit && dialog && (
        <SaveDialog mode={dialog} accountId={accountId}
          // "Edit end date" saves the stored set unchanged; the other modes the staged one.
          staged={dialog === 'expiry' ? stageFrom(view) : staged}
          storedExpiry={expired ? null : stored?.expiresAt ?? null} count={changed.size}
          onClose={() => setDialog(null)}
          onSaved={(next) => {
            setDialog(null);
            setData(next);
            setDraft(null);
            setResult(next.archiveFailed ? t('archiveFailed') : next.archiveQueued ? t('archiveQueued')
              : next.archived === null ? t('saved') : t('archived', { count: next.archived }));
          }} />
      )}
    </div>
  );
}

function FeatureGroup({ groupId, keys, view, staged, changed, canEdit, onChange }: {
  groupId: string;
  keys: readonly string[];
  view: PlatformEntitlements;
  staged: StagedOverrides;
  changed: Set<string>;
  canEdit: boolean;
  onChange: (key: string, value: boolean | null) => void;
}) {
  const t = useTranslations('Platform.workspace');
  const groups = useTranslations('Plan.groups');
  const features = useTranslations('Settings.plan.features');
  const rows = keys.map((k) => view.features.find((f) => f.key === k)).filter((f) => !!f);
  return (
    <fieldset className="flex min-w-0 flex-col">
      <legend className="text-footnote text-muted-foreground mb-1 font-semibold tracking-wide uppercase">{groups(groupId)}</legend>
      <ul className="divide-border divide-y">
        {rows.map((f) => {
          const label = features(f.key);
          return (
            <li key={f.key} data-testid={`feature-${f.key}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
              <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-0.5">
                <span className="text-callout text-foreground flex flex-wrap items-center gap-1.5">
                  {label}
                  {f.override !== null && <Tag tone="primary">{t('setByAdmin')}</Tag>}
                  {changed.has(f.key) && <Tag>{t('changed')}</Tag>}
                </span>
                <span className="text-footnote text-muted-foreground">{t('planValue', { value: t(f.plan ? 'on' : 'off') })}</span>
              </div>
              {canEdit ? (
                <SegmentedControl<FeatureChoice> size="sm" aria-label={t('overrideFor', { name: label })} value={toChoice(staged.features[f.key] ?? null)}
                  onValueChange={(c) => onChange(f.key, fromChoice(c))}
                  options={[{ value: 'plan', label: t('followPlan', { value: f.plan ? 'on' : 'off' }) }, { value: 'on', label: t('alwaysOn') }, { value: 'off', label: t('alwaysOff') }]} />
              ) : (
                <span className="text-footnote text-muted-foreground">
                  {f.override === null ? t('followPlan', { value: f.plan ? 'on' : 'off' }) : t(f.override ? 'alwaysOn' : 'alwaysOff')}
                </span>
              )}
              <span className="w-16 text-sm" title={t('effective')}><span className="sr-only">{t('effective')}: </span><OnOff on={f.effective} /></span>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
}

function LimitsTable({ view, staged, changed, canEdit, onChange }: {
  view: PlatformEntitlements;
  staged: StagedOverrides;
  changed: Set<string>;
  canEdit: boolean;
  onChange: (key: string, draft: LimitDraft) => void;
}) {
  const t = useTranslations('Platform.workspace');
  const text = useLimitText();
  return (
    <ConsoleTable label={t('limitsTitle')} testId="workspace-limits">
      <thead>
        <tr>
          <Th>{t('limitColumns.limit')}</Th>
          <Th align="right" hide="2xl">{t('limitColumns.plan')}</Th>
          <Th align="right" hide="4xl">{t('limitColumns.addon')}</Th>
          <Th align="right" hide="3xl">{t('limitColumns.used')}</Th>
          <Th align="right">{t('limitColumns.effective')}</Th>
          <Th>{t('limitColumns.override')}</Th>
        </tr>
      </thead>
      <tbody>
        {inCatalogueOrder(view.limits).map((l) => {
          // Shown under the row while the table is too narrow for these columns.
          const details: DetailItem[] = [
            [t('limitColumns.plan'), text.amount(l.key, l.plan), '2xl'],
            [t('limitColumns.used'), l.used === null ? '-' : text.amount(l.key, l.used), '3xl'],
            [t('limitColumns.addon'), l.addon ? text.amount(l.key, l.addon) : '-', '4xl'],
          ];
          return (
            <Fragment key={l.key}>
          <Tr testId={`limit-${l.key}`} joined={widestHide(details)}>
            <Td>
              <span className="text-foreground flex flex-wrap items-center gap-1.5">
                {text.label(l.key)}
                {l.override !== undefined && <Tag tone="primary">{t('setByAdmin')}</Tag>}
                {changed.has(l.key) && <Tag>{t('changed')}</Tag>}
              </span>
            </Td>
            <Td align="right" hide="2xl" className="text-muted-foreground">{text.amount(l.key, l.plan)}</Td>
            <Td align="right" hide="4xl" className="text-muted-foreground">{l.addon ? text.amount(l.key, l.addon) : '-'}</Td>
            <Td align="right" hide="3xl" className="text-muted-foreground">{l.used === null ? '-' : text.amount(l.key, l.used)}</Td>
            <Td align="right" className="text-foreground font-medium">{text.amount(l.key, l.effective)}</Td>
            <Td>
              {canEdit ? <LimitEditor limit={l} label={text.label(l.key)} draft={staged.limits[l.key]} onChange={(d) => onChange(l.key, d)} />
                : <span className="text-muted-foreground">{l.override === undefined ? t('overrideNone') : text.amount(l.key, l.override)}</span>}
            </Td>
          </Tr>
              <DetailsRow colSpan={6} items={details} />
            </Fragment>
          );
        })}
      </tbody>
    </ConsoleTable>
  );
}

function LimitEditor({ limit, label, draft, onChange }: { limit: PlatformEntitlementLimit; label: string; draft: LimitDraft; onChange: (d: LimitDraft) => void }) {
  const t = useTranslations('Platform.workspace');
  const bytes = isByteLimit(limit.key);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Select value={draft.mode} onValueChange={(v) => { if (v) onChange({ ...draft, mode: v as LimitDraft['mode'] }); }}>
        <SelectTrigger className="min-h-11 w-32 sm:min-h-8" aria-label={t('overrideFor', { name: label })}>
          <SelectValue>{(v: string | null) => t(v === 'unlimited' ? 'overrideUnlimited' : v === 'number' ? 'overrideNumber' : 'overrideNone')}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="none">{t('overrideNone')}</SelectItem>
          <SelectItem value="unlimited">{t('overrideUnlimited')}</SelectItem>
          <SelectItem value="number">{t('overrideNumber')}</SelectItem>
        </SelectContent>
      </Select>
      {draft.mode === 'number' && (
        <>
          <Input inputMode={bytes ? 'decimal' : 'numeric'} value={draft.value} aria-label={t('valueFor', { name: label })}
            className="min-h-11 w-24 text-right tabular-nums sm:min-h-8" onChange={(e) => onChange({ ...draft, value: e.target.value })} />
          {bytes && <UnitSelect value={draft.unit} label={t('unitFor', { name: label })} onChange={(unit) => onChange({ ...draft, unit })} />}
        </>
      )}
    </div>
  );
}

function SaveDialog({ mode, accountId, staged, storedExpiry, count, onClose, onSaved }: {
  mode: 'save' | 'remove' | 'expiry';
  accountId: string;
  staged: StagedOverrides;
  storedExpiry: string | null;
  count: number;
  onClose: () => void;
  onSaved: (next: EntitlementsChange) => void;
}) {
  const t = useTranslations('Platform.workspace');
  const errorText = useErrorText();
  const today = toDay(new Date().toISOString());
  const [reason, setReason] = useState('');
  // An end date that already passed is not offered again (the server refuses a past date).
  const [endDay, setEndDay] = useState(() => (storedExpiry && !overrideExpired(storedExpiry) ? toDay(storedExpiry) : ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const body = overrideBody(mode === 'remove' ? 'remove' : staged, fromDay(endDay, storedExpiry), reason);
    if (!body) return setError(t('invalidNumber'));
    setBusy(true);
    setError(null);
    try {
      onSaved(await platformApi<EntitlementsChange>(`/api/platform/tenants/${encodeURIComponent(accountId)}/entitlements`, { method: 'PUT', body }));
    } catch (e) {
      setError(errorText(e, ERRORS, (code) => t(`errors.${code}`)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{t(mode === 'remove' ? 'dialogRemoveTitle' : mode === 'expiry' ? 'dialogExpiryTitle' : 'dialogTitle')}</DialogTitle>
            <DialogDescription>
              {mode === 'remove' ? t('dialogRemoveHelp') : mode === 'expiry' ? t('dialogExpiryHelp') : `${t('changeCount', { count })}. ${t('dialogHelp')}`}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="override-reason">{t('dialogReason')}</Label>
            <Textarea id="override-reason" required minLength={3} maxLength={REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          {mode !== 'remove' && (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="override-ends">{t('dialogEnds')}</Label>
              <div className="flex flex-wrap items-center gap-2">
                <DatePicker id="override-ends" label={t('dialogEnds')} value={endDay} onChange={(v) => setEndDay(v)} min={today} className="w-48" />
                <Button type="button" size="sm" variant="secondary" onClick={() => setEndDay(addMonths(endDay, 1))}>{t('plusMonth')}</Button>
                <Button type="button" size="sm" variant="secondary" onClick={() => setEndDay(addMonths(endDay, 12))}>{t('plusYear')}</Button>
              </div>
              <p className="text-footnote text-muted-foreground">{t('dialogEndsHint')}</p>
            </div>
          )}
          {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>{t('cancel')}</Button>
            <Button type="submit" variant={mode === 'remove' ? 'destructive' : 'default'} disabled={busy || !reasonOk(reason)}>
              {t(mode === 'remove' ? 'remove' : 'save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
