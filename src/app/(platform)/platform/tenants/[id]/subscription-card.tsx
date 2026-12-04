'use client';

// Console: a workspace's subscription and the manual change dialog (plan,
// status, trial end, paid-until, offline payment; reason required). Saved
// through PUT /api/platform/tenants/:id/subscription, which validates and
// audits in one database call. A workspace billed through the payment
// provider shows a warning: the provider's next event can change it again.
// Roles without the 'subscriptions' permission see the facts only.

import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { SUBSCRIPTION_STATUSES, type PlatformPlanRow, type PlatformTenantDetail, type SubscriptionStatusValue } from '@/types/platform';
import { errorCode, platformApi } from '../../../_components/platform-api';
import { ConsoleDate, ConsoleSection, Facts, PlanBadge, StatusPill, subscriptionStatusTone, usePlanLabel } from '../../../_components/console-ui';
import { addMonths, fromDay, toDay } from '../../../_components/subscription-dates';

const ERRORS = ['invalid', 'reason_required', 'unknown_account', 'unknown_plan', 'invalid_subscription_status',
  'invalid_subscription_dates', 'invalid_payment'] as const;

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
  const planLabel = usePlanLabel();
  const sub = tenant.subscription;
  const [open, setOpen] = useState(false);
  const [plans, setPlans] = useState<PlatformPlanRow[]>([]);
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

  useEffect(() => {
    if (!open) return;
    platformApi<{ plans: PlatformPlanRow[] }>('/api/platform/plans').then((c) => setPlans(c.plans), () => setPlans([]));
  }, [open]);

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
    setOpen(true);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await platformApi(`/api/platform/tenants/${tenant.account_id}/subscription`, {
        method: 'PUT',
        body: {
          plan, status: recordPayment ? 'active' : status,
          trialEndsAt: fromDay(trialDay, sub?.trial_ends_at ?? null),
          currentPeriodEnd: fromDay(paidDay, sub?.current_period_end ?? null),
          reason: reason.trim(),
          payment: recordPayment ? {
            amountMinor: Number(amount), currency: currency.trim().toUpperCase(),
            paidAt: new Date(`${paidOn}T12:00:00`).toISOString(), reference: reference.trim() || null,
          } : null,
        },
      });
      setOpen(false);
      await onSaved(t('saved'));
    } catch (e) {
      setError(t(`errors.${errorCode(e, ERRORS)}`));
    } finally {
      setBusy(false);
    }
  }

  const amountOk = !recordPayment || (/^\d{1,12}$/.test(amount) && Number(amount) > 0 && /^[A-Za-z]{3}$/.test(currency.trim()) && !!paidOn && !!paidDay);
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
        sub?.interval ? [t('interval'), sub.interval] : null,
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
                    <Input id="sub-trial" type="date" value={trialDay} onChange={(e) => setTrialDay(e.target.value)} />
                  </Field>
                  <Field id="sub-paid" label={t('paidUntil')}>
                    <Input id="sub-paid" type="date" value={paidDay} onChange={(e) => setPaidDay(e.target.value)} />
                    <div className="flex gap-2">
                      <Button type="button" size="sm" variant="secondary" onClick={() => extend(1)}>{t('plusMonth')}</Button>
                      <Button type="button" size="sm" variant="secondary" onClick={() => extend(12)}>{t('plusYear')}</Button>
                    </div>
                  </Field>
                </div>
              </FieldGroup>

              <FieldGroup title={t('groupPayment')}>
                <label className="flex min-h-11 items-center gap-2.5 text-sm sm:min-h-8">
                  <Checkbox checked={recordPayment} onCheckedChange={(v) => setRecordPayment(v === true)} />
                  {t('recordPayment')}
                </label>
                {recordPayment && (
                  <div className="bg-card-2 grid gap-3 rounded-control p-3 sm:grid-cols-2">
                    <p className="text-footnote text-muted-foreground sm:col-span-2">{t('paymentHelp')}</p>
                    <Field id="pay-amount" label={t('amount')}>
                      <Input id="pay-amount" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
                    </Field>
                    <Field id="pay-currency" label={t('currency')}>
                      <Input id="pay-currency" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />
                    </Field>
                    <Field id="pay-date" label={t('paidOn')}>
                      <Input id="pay-date" type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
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
              {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
                <Button type="submit" disabled={busy || !plan || !reasonOk || !amountOk}>{t('save')}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </ConsoleSection>
  );
}
