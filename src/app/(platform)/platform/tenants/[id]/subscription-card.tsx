'use client';

// Console: a workspace's subscription and the manual change dialog (plan,
// status, trial end, paid-until, offline payment in rupees; reason required).
// Saved through PUT /api/platform/tenants/:id/subscription, which validates and
// audits in one database call. A workspace billed through the payment
// provider shows a warning: the provider's next event can change it again, and
// a plan or status change there must be acknowledged (409
// provider_subscription_live, then resent with acknowledgeProviderSubscription).
// Roles without the 'subscriptions' permission see the facts only.

import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { InlineError } from '@/components/ui/inline-error';
import { SUBSCRIPTION_STATUSES, type PlatformTenantDetail, type SubscriptionStatusValue } from '@/types/platform';
import { PlatformApiError, platformApi, useErrorText } from '../../../_components/platform-api';
import { ConsoleDate, ConsoleSection, Facts, PlanBadge, StatusPill, subscriptionStatusTone, usePlanLabel, usePlanNames } from '../../../_components/console-ui';
import { intervalMonths, toMinor } from '../../../_components/console-model';
import { addMonths, fromDay, toDay } from '../../../_components/subscription-dates';
import { DatePicker } from '@/components/ui/date-picker';

const ERRORS = ['invalid', 'reason_required', 'unknown_account', 'unknown_plan', 'invalid_subscription_status',
  'invalid_subscription_dates', 'invalid_payment'] as const;

/** The PUT answer. `archiveQueued`: extras over lower limits are archived by a background job (older servers leave it out). */
interface SubscriptionChangeAnswer { changed: boolean; archived: number | null; archiveFailed: boolean; archiveQueued?: boolean }

const codeOf = (error: unknown) => (error instanceof PlatformApiError ? error.code : null);

function Field({ id, label, hint, children, className }: { id: string; label: string; hint?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={`flex min-w-0 flex-col gap-1.5 ${className ?? ''}`}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-footnote text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function FieldGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="text-footnote text-muted-foreground mb-3 font-semibold tracking-wide uppercase">{title}</legend>
      {children}
    </fieldset>
  );
}

export function SubscriptionCard({ tenant, canChange = true, onSaved }: {
  tenant: PlatformTenantDetail;
  canChange?: boolean;
  onSaved: (message: string) => Promise<void>;
}) {
  const t = useTranslations('Platform.subscription');
  const format = useFormatter();
  const errorText = useErrorText();
  const planLabel = usePlanLabel();
  const planNames = usePlanNames();
  const plans = planNames.plans ?? [];
  const sub = tenant.subscription;
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState('');
  const [status, setStatus] = useState<SubscriptionStatusValue>('active');
  const [trialDay, setTrialDay] = useState('');
  const [paidDay, setPaidDay] = useState('');
  const [recordPayment, setRecordPayment] = useState(false);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('INR');
  const [paidOn, setPaidOn] = useState('');
  const [reference, setReference] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The server asked for the live-Razorpay acknowledgement (409 provider_subscription_live).
  const [needsAck, setNeedsAck] = useState(false);
  const [ack, setAck] = useState(false);
  // 400 paid_until_required: shown beside the paid-until field.
  const [paidError, setPaidError] = useState(false);

  function start() {
    setPlan(sub?.plan_id ?? tenant.plan_id);
    setStatus(sub?.status ?? 'active');
    setTrialDay(toDay(sub?.trial_ends_at ?? null));
    setPaidDay(toDay(sub?.current_period_end ?? null));
    setRecordPayment(false);
    setAmount('');
    setCurrency('INR');
    setPaidOn(toDay(new Date().toISOString()));
    setReference('');
    setReason('');
    setError(null);
    setNeedsAck(false);
    setAck(false);
    setPaidError(false);
    setOpen(true);
  }

  /** Recording a payment moves paid-until one billing interval ahead (from today) unless a later date is set. */
  function toggleRecordPayment(on: boolean) {
    setRecordPayment(on);
    if (on && (!paidDay || paidDay <= toDay(new Date().toISOString()))) setPaidDay(addMonths('', intervalMonths(sub?.interval)));
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setPaidError(false);
    try {
      const answer = await platformApi<SubscriptionChangeAnswer>(`/api/platform/tenants/${tenant.account_id}/subscription`, {
        method: 'PUT',
        body: {
          plan, status: recordPayment ? 'active' : status,
          trialEndsAt: fromDay(trialDay, sub?.trial_ends_at ?? null),
          currentPeriodEnd: fromDay(paidDay, sub?.current_period_end ?? null),
          reason: reason.trim(),
          payment: recordPayment ? {
            amountMinor: toMinor(amount), currency: currency.trim().toUpperCase(),
            paidAt: new Date(`${paidOn}T12:00:00`).toISOString(), reference: reference.trim() || null,
          } : null,
          // Sent only once the admin ticked it (a server without this check refuses unknown fields).
          ...(needsAck && ack ? { acknowledgeProviderSubscription: true } : {}),
        },
      });
      setOpen(false);
      await onSaved(answer?.archiveQueued ? t('savedArchiveQueued') : answer?.archiveFailed ? t('savedArchiveFailed')
        : answer?.archived ? t('savedArchived', { count: answer.archived }) : t('saved'));
    } catch (e) {
      const code = codeOf(e);
      if (code === 'provider_subscription_live') {
        setNeedsAck(true);
        setError(null);
      } else if (code === 'paid_until_required') {
        setPaidError(true);
      } else {
        setError(errorText(e, ERRORS, (c) => t(`errors.${c}`)));
      }
    } finally {
      setBusy(false);
    }
  }

  const minor = toMinor(amount);
  const amountOk = !recordPayment || (minor !== null && /^[A-Za-z]{3}$/.test(currency.trim()) && !!paidOn && !!paidDay);
  const amountShown = minor !== null && /^[A-Za-z]{3}$/.test(currency.trim())
    ? format.number(minor / 100, { style: 'currency', currency: currency.trim().toUpperCase() }) : null;
  const reasonOk = reason.trim().length >= 3 && reason.trim().length <= 500;
  const extend = (months: number) => setPaidDay(addMonths(paidDay, months));

  return (
    <ConsoleSection
      title={t('title')}
      action={canChange ? <Button type="button" variant="outline" onClick={start}>{t('change')}</Button> : undefined}
    >
      <Facts columns={3} items={[
        [t('plan'), sub ? <PlanBadge key="p" id={sub.plan_id} version={sub.plan_version} /> : <PlanBadge key="p" id={tenant.plan_id} version={tenant.plan_version} />],
        [t('status'), sub ? <StatusPill key="s" tone={subscriptionStatusTone(sub.status)}>{t(`statuses.${sub.status}`)}</StatusPill> : (
          <span key="s" className="flex flex-col gap-1">
            <StatusPill tone="neutral">{t('noSubscription')}</StatusPill>
            <span className="text-footnote text-muted-foreground">{t('legacyUnlimited')}</span>
          </span>
        )],
        [t('billing'), sub?.has_provider_subscription ? t('billedByProvider') : t('notBilledAutomatically')],
        [t('trialEnds'), <ConsoleDate key="t" value={sub?.trial_ends_at} />],
        [t('paidUntil'), <ConsoleDate key="u" value={sub?.current_period_end} />],
        sub?.interval ? [t('interval'), t.has(`intervals.${sub.interval}`) ? t(`intervals.${sub.interval}`) : sub.interval] : null,
      ]} />

      {canChange && (
        <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
          <DialogContent className="sm:max-w-xl">
            <form onSubmit={save} className="flex flex-col gap-6">
              <DialogHeader>
                <DialogTitle>{t('dialogTitle')}</DialogTitle>
                <DialogDescription>{t('dialogHelp')}</DialogDescription>
              </DialogHeader>
              {sub?.has_provider_subscription && (
                <div role="alert" className="text-callout flex gap-2.5 rounded-control border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                  <p>{t('providerWarning')}</p>
                </div>
              )}

              <FieldGroup title={t('groupPlan')}>
                {planNames.error ? <InlineError className="py-4" message={t('plansFailed')} onRetry={planNames.retry} /> : null}
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field id="sub-plan" label={t('plan')}>
                    <Select value={plan || null} onValueChange={(v) => { if (v) setPlan(String(v)); }}>
                      <SelectTrigger id="sub-plan" className="min-h-11 w-full sm:min-h-9">
                        <SelectValue>{(v: string | null) => planLabel(v ?? '', plans.find((p) => p.id === v)?.name)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {plans.map((p) => <SelectItem key={p.id} value={p.id}>{planLabel(p.id, p.name)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field id="sub-status" label={t('status')} hint={recordPayment ? t('statusFromPayment') : undefined}>
                    <Select value={recordPayment ? 'active' : status} disabled={recordPayment}
                      onValueChange={(v) => { if (v) setStatus(v as SubscriptionStatusValue); }}>
                      <SelectTrigger id="sub-status" className="min-h-11 w-full sm:min-h-9">
                        <SelectValue>{(v: string | null) => (v ? t(`statuses.${v}`) : '')}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {SUBSCRIPTION_STATUSES.map((s) => <SelectItem key={s} value={s}>{t(`statuses.${s}`)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
              </FieldGroup>

              <FieldGroup title={t('groupDates')}>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field id="sub-trial" label={t('trialEnds')}>
                    <DatePicker id="sub-trial" label={t('trialEnds')} value={trialDay} onChange={(v) => setTrialDay(v)} variant="field" />
                  </Field>
                  <Field id="sub-paid" label={t('paidUntil')}>
                    <DatePicker id="sub-paid" label={t('paidUntil')} value={paidDay} onChange={(v) => { setPaidDay(v); setPaidError(false); }} invalid={paidError || undefined} aria-describedby={paidError ? 'sub-paid-error' : undefined} variant="field" />
                    {paidError && <p id="sub-paid-error" role="alert" className="text-destructive text-footnote">{t('errors.paid_until_required')}</p>}
                    <div className="flex gap-2">
                      <Button type="button" size="sm" variant="secondary" onClick={() => extend(1)}>{t('plusMonth')}</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => extend(12)}>{t('plusYear')}</Button>
                    </div>
                  </Field>
                </div>
              </FieldGroup>

              <FieldGroup title={t('groupPayment')}>
                <label className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-8">
                  <Checkbox checked={recordPayment} onCheckedChange={(v) => toggleRecordPayment(v === true)} />
                  {t('recordPayment')}
                </label>
                {recordPayment && (
                  <div className="bg-card-2 grid gap-3 rounded-control p-3 sm:grid-cols-2">
                    <p className="text-footnote text-muted-foreground sm:col-span-2">{t('paymentHelp')}</p>
                    <Field id="pay-amount" label={t('amountMain')} hint={amountShown ? t('amountReads', { amount: amountShown }) : t('amountHint')}>
                      <Input id="pay-amount" inputMode="decimal" placeholder="4999" value={amount} onChange={(e) => setAmount(e.target.value)} />
                    </Field>
                    <Field id="pay-currency" label={t('currency')}>
                      <Input id="pay-currency" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />
                    </Field>
                    <Field id="pay-date" label={t('paidOn')}>
                      <DatePicker id="pay-date" label={t('paidOn')} value={paidOn} onChange={(v) => setPaidOn(v)} variant="field" />
                    </Field>
                    <Field id="pay-ref" label={t('reference')}>
                      <Input id="pay-ref" maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} />
                    </Field>
                  </div>
                )}
              </FieldGroup>

              <Field id="sub-reason" label={t('reason')} hint={t('reasonHint')}>
                <Textarea id="sub-reason" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
              {needsAck && (
                <div role="alert" data-testid="provider-ack" className="flex flex-col gap-2 rounded-control border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
                  <label className="text-callout flex min-h-11 items-start gap-2.5 sm:min-h-8">
                    <Checkbox className="mt-0.5" checked={ack} onCheckedChange={(v) => setAck(v === true)} />
                    {t('providerAck')}
                  </label>
                </div>
              )}
              {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
                <Button type="submit" disabled={busy || !plan || !reasonOk || !amountOk || (needsAck && !ack)}>{t('save')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </ConsoleSection>
  );
}
