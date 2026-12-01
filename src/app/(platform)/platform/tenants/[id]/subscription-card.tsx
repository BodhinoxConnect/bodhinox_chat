'use client';

// Console: a workspace's subscription and the manual change dialog (plan,
// status, trial end, paid-until, offline payment; reason required). Saved
// through PUT /api/platform/tenants/:id/subscription, which validates and
// audits in one database call. A workspace billed through the payment
// provider shows a warning: the provider's next event can change it again.

import { useEffect, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { SUBSCRIPTION_STATUSES, type PlatformPlanRow, type PlatformTenantDetail, type SubscriptionStatusValue } from '@/types/platform';
import { errorCode, platformApi } from '../../../_components/platform-api';
import { addMonths, fromDay, toDay } from '../../../_components/subscription-dates';

const ERRORS = ['invalid', 'reason_required', 'unknown_account', 'unknown_plan', 'invalid_subscription_status',
  'invalid_subscription_dates', 'invalid_payment'] as const;

export function SubscriptionCard({ tenant, onSaved }: { tenant: PlatformTenantDetail; onSaved: (message: string) => Promise<void> }) {
  const t = useTranslations('Platform.subscription');
  const format = useFormatter();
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

  const when = (value: string | null | undefined) => (value ? format.dateTime(new Date(value), { dateStyle: 'medium' }) : '-');
  const amountOk = !recordPayment || (/^\d{1,12}$/.test(amount) && Number(amount) > 0 && /^[A-Za-z]{3}$/.test(currency.trim()) && !!paidOn && !!paidDay);
  const reasonOk = reason.trim().length >= 3 && reason.trim().length <= 500;
  const extend = (months: number) => setPaidDay(addMonths(paidDay, months));

  return (
    <Card>
      <CardHeader><CardTitle>{t('title')}</CardTitle></CardHeader>
      <CardContent className="flex flex-col gap-3">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t('plan')}</dt>
          <dd>{sub ? `${sub.plan_id}${sub.plan_version !== null ? ` v${sub.plan_version}` : ''}` : t('none')}</dd>
          <dt className="text-muted-foreground">{t('status')}</dt><dd>{sub ? t(`statuses.${sub.status}`) : '-'}</dd>
          <dt className="text-muted-foreground">{t('trialEnds')}</dt><dd>{when(sub?.trial_ends_at)}</dd>
          <dt className="text-muted-foreground">{t('paidUntil')}</dt><dd>{when(sub?.current_period_end)}</dd>
          <dt className="text-muted-foreground">{t('billing')}</dt>
          <dd>{sub?.has_provider_subscription ? t('billedByProvider') : t('notBilledAutomatically')}</dd>
        </dl>
        <Button type="button" variant="outline" className="self-start" onClick={start}>{t('change')}</Button>
      </CardContent>

      <Dialog open={open} onOpenChange={(next) => { if (!busy) setOpen(next); }}>
        <DialogContent className="sm:max-w-lg">
          <form onSubmit={save} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle>{t('dialogTitle')}</DialogTitle>
              <DialogDescription>{t('dialogHelp')}</DialogDescription>
            </DialogHeader>
            {sub?.has_provider_subscription && <p role="alert" className="text-destructive text-sm">{t('providerWarning')}</p>}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sub-plan">{t('plan')}</Label>
                <Select value={plan || null} onValueChange={(v) => { if (v) setPlan(String(v)); }}>
                  <SelectTrigger id="sub-plan" className="min-h-11 w-full sm:min-h-9">
                    <SelectValue>{(v: string | null) => plans.find((p) => p.id === v)?.name ?? v ?? ''}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {plans.map((p) => <SelectItem key={p.id} value={p.id}>{p.name} ({p.id})</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sub-status">{t('status')}</Label>
                <Select value={recordPayment ? 'active' : status} disabled={recordPayment}
                  onValueChange={(v) => { if (v) setStatus(v as SubscriptionStatusValue); }}>
                  <SelectTrigger id="sub-status" className="min-h-11 w-full sm:min-h-9">
                    <SelectValue>{(v: string | null) => (v ? t(`statuses.${v}`) : '')}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {SUBSCRIPTION_STATUSES.map((s) => <SelectItem key={s} value={s}>{t(`statuses.${s}`)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sub-trial">{t('trialEnds')}</Label>
                <Input id="sub-trial" type="date" value={trialDay} onChange={(e) => setTrialDay(e.target.value)} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sub-paid">{t('paidUntil')}</Label>
                <Input id="sub-paid" type="date" value={paidDay} onChange={(e) => setPaidDay(e.target.value)} />
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => extend(1)}>{t('plusMonth')}</Button>
                  <Button type="button" size="sm" variant="outline" onClick={() => extend(12)}>{t('plusYear')}</Button>
                </div>
              </div>
            </div>

            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={recordPayment} onCheckedChange={(v) => setRecordPayment(v === true)} />
              {t('recordPayment')}
            </label>
            {recordPayment && (
              <div className="grid gap-3 sm:grid-cols-2">
                <p className="text-muted-foreground text-xs sm:col-span-2">{t('paymentHelp')}</p>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pay-amount">{t('amount')}</Label>
                  <Input id="pay-amount" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pay-currency">{t('currency')}</Label>
                  <Input id="pay-currency" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pay-date">{t('paidOn')}</Label>
                  <Input id="pay-date" type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="pay-ref">{t('reference')}</Label>
                  <Input id="pay-ref" maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} />
                </div>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="sub-reason">{t('reason')}</Label>
              <Textarea id="sub-reason" required minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </div>
            {error && <p role="alert" className="text-destructive text-sm">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t('cancel')}</Button>
              <Button type="submit" disabled={busy || !plan || !reasonOk || !amountOk}>{t('save')}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
