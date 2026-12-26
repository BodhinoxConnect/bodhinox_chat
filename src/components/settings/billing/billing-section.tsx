'use client';

// Settings → Billing, the one owner of billing state, shown on three pages like
// ManyChat's Billing group: `view="plan"` (Plan & usage: the Your plan card, the plan
// list with Razorpay Checkout behind its Change plan button, add-ons), `view="invoices"`
// and `view="details"` (the GST billing profile invoices are addressed to). When a
// scheduled downgrade (or a cancellation to Free) would not fit what the
// workspace uses, admins are asked what stays active (DowngradeDialog). The server decides
// everything (role, plan, payment state); this only shows it and sends requests.
// Hidden behind a message while platform billing is not configured.

import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import { invalidatePlan, usePlanState } from '@/lib/billing/client';
import { AddOnsCard } from './add-ons-card';
import { BillingProfileForm } from './billing-profile-form';
import { DowngradeDialog, type DowngradeOverviewView } from './downgrade-dialog';
import { InvoicesTable } from './invoices-table';
import { openInNewTab } from './open-tab';
import { PlanPicker } from './plan-picker';
import { FEATURES, type PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { openCheckout, type CheckoutSession } from './razorpay-checkout';
import { isLiveSubscription, SubscriptionCard } from './subscription-card';
import type { BillingOverview, BillingProfileView, Interval, InvoiceRow, PlanPrice } from './types';
import { UsageAlertsCard } from './usage-alerts-card';
import { WalletCard } from './wallet-card';
import { SettingsBlock, SettingsGroup, SettingsLoading, SettingsSwitchRow } from '../settings-row';

const POLL_MS = 3_000;
const POLL_LIMIT = 20;

async function getJson<T>(url: string): Promise<T> {
  const res = await authFetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(String(res.status));
  return res.json() as Promise<T>;
}

async function post(url: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await authFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

export type BillingView = 'plan' | 'invoices' | 'details';

export function BillingSection({ view = 'plan', onOpenDetails, onDetailsSaved }: {
  view?: BillingView;
  /** Opens the Billing details page (a first subscription needs the billing profile first). */
  onOpenDetails?: () => void;
  /** The billing profile was saved (the page goes back to the plans when they asked for it). */
  onDetailsSaved?: () => void;
}) {
  const t = useTranslations('Billing');
  const { plan } = usePlanState();
  /** Null until the Your plan card's button is used: open for a workspace that still has to choose a plan, closed once it pays for one. */
  const [pickerChoice, setPickerChoice] = useState<boolean | null>(null);
  const confirm = useConfirm();
  const [overview, setOverview] = useState<BillingOverview | null>(null);
  const [prices, setPrices] = useState<PlanPrice[]>([]);
  const [plans, setPlans] = useState<PlanTermsView[]>([]);
  const [profile, setProfile] = useState<BillingProfileView | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [failed, setFailed] = useState(false);
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'cancel' | 'pay' | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** The plan a scheduled change moves to, when what the workspace uses exceeds its limits. */
  const [overLimit, setOverLimit] = useState<{ planName: string; chosen: boolean } | null>(null);
  const [downgradeOpen, setDowngradeOpen] = useState(false);
  /** The provider's payment page, shown as a link when the browser blocked the tab (or Checkout could not load). */
  const [payLink, setPayLink] = useState<string | null>(null);
  const live = useRef(true);

  /** Asks the server whether a scheduled downgrade exceeds the target plan; opens the dialog when `open` and it does. */
  const checkDowngrade = useCallback(async (o: BillingOverview, open = false) => {
    const sub = o.subscription;
    if (!o.can_manage || !sub || (!sub.scheduledPlan && !sub.cancelAtPeriodEnd)) {
      if (live.current) setOverLimit(null);
      return;
    }
    const view = await getJson<DowngradeOverviewView>('/api/billing/downgrade-plan').catch(() => null);
    if (!live.current) return;
    const exceeds = !!view?.pending && view.kinds.some((k) => k.limit !== null && k.excess > 0);
    setOverLimit(exceeds && view ? { planName: view.plan.name, chosen: view.selection !== null } : null);
    if (exceeds && open && !view?.selection) setDowngradeOpen(true);
  }, []);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const o = await getJson<BillingOverview>('/api/billing/subscription');
      const [p, prof, inv] = o.configured ? await Promise.all([
        getJson<{ prices: PlanPrice[]; plans?: PlanTermsView[] }>('/api/billing/prices'),
        o.can_manage ? getJson<{ profile: BillingProfileView | null }>('/api/billing/profile') : Promise.resolve({ profile: null }),
        o.can_manage ? getJson<{ invoices: InvoiceRow[] }>('/api/billing/invoices') : Promise.resolve({ invoices: [] }),
      ]) : [{ prices: [], plans: [] }, { profile: null }, { invoices: [] }];
      if (!live.current) return;
      // Set together, so the profile form mounts with the saved profile.
      setPrices(p.prices);
      setPlans(p.plans ?? []);
      setProfile(prof.profile);
      setInvoices(inv.invoices);
      setOverview(o);
      return o;
    } catch {
      if (live.current) setFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    live.current = true;
    void load().then((o) => { if (o) void checkDowngrade(o); });
    return () => { live.current = false; };
  }, [load, checkDowngrade]);

  /** After Checkout: the plan changes only when the provider's webhook arrives, so poll for it. */
  const awaitConfirmation = async (plan: string) => {
    setConfirming(true);
    for (let i = 0; i < POLL_LIMIT && live.current; i++) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      const o = await getJson<BillingOverview>('/api/billing/subscription').catch(() => null);
      if (o?.subscription?.managed && o.subscription.plan === plan && ['active', 'trialing'].includes(o.subscription.status)) {
        toast.success(t('toasts.activated'));
        // Entitlements are cached per page; reload so every panel shows the new plan.
        window.location.reload();
        return;
      }
    }
    if (live.current) {
      setConfirming(false);
      toast.message(t('toasts.confirmingLater'));
      void load();
    }
  };

  const choose = async (plan: string, interval: Interval, mode: 'subscribe' | 'change') => {
    if (mode === 'subscribe' && !profile) {
      toast.error(t('toasts.profileFirst'));
      onOpenDetails?.();
      return;
    }
    setBusyPlan(`${plan}:${interval}`);
    try {
      if (mode === 'change') {
        const { status, json } = await post('/api/billing/subscription', { action: 'change_plan', plan, interval });
        if (status >= 400) throw new Error(typeof json.error === 'string' ? json.error : t('toasts.failed'));
        toast.success(json.state === 'scheduled' ? t('toasts.scheduled') : json.state === 'pending' ? t('toasts.pending') : t('toasts.changed'));
        if (json.state === 'done') window.location.reload();
        else {
          const o = await load();
          // A downgrade was scheduled: ask now what stays active if the new plan is smaller than what is in use.
          if (o && json.state === 'scheduled') await checkDowngrade(o, true);
        }
        return;
      }
      const { status, json } = await post('/api/billing/checkout', { plan, interval });
      if (status >= 400) throw new Error(typeof json.error === 'string' ? json.error : t('toasts.failed'));
      if (json.state === 'pending') {
        toast.message(t('toasts.pending'));
        await load();
        return;
      }
      const outcome = await openCheckout(json as unknown as CheckoutSession, { name: t('checkout.name'), description: t('checkout.description') });
      if (outcome === 'dismissed') return;
      if (typeof outcome === 'object') {
        setPayLink(outcome.redirect);
        toast.message(t('payLink.checkoutFallback'));
      }
      await awaitConfirmation(plan);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('toasts.failed'));
    } finally {
      setBusyPlan(null);
    }
  };

  const cancel = async () => {
    if (!(await confirm({ title: t('confirmCancel'), confirmLabel: t('subscription.cancel'), destructive: true }))) return;
    setBusyAction('cancel');
    try {
      const { status, json } = await post('/api/billing/subscription', { action: 'cancel' });
      if (status >= 400) throw new Error(typeof json.error === 'string' ? json.error : t('toasts.failed'));
      toast.success(json.state === 'pending' ? t('toasts.pending') : t('toasts.cancelled'));
      // Cancelled at once (e.g. while past due): the plan above shows Free now.
      if (json.state === 'done') invalidatePlan();
      const o = await load();
      if (o && json.state === 'scheduled') await checkDowngrade(o, true);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('toasts.failed'));
    } finally {
      setBusyAction(null);
    }
  };

  /** Runs inside the click: the tab opens before the request, so popup blockers allow it. */
  const pay = async () => {
    setBusyAction('pay');
    setPayLink(null);
    try {
      const { opened, url } = await openInNewTab(async () => {
        const { status, json } = await post('/api/billing/subscription', { action: 'resume' });
        if (status >= 400 || typeof json.short_url !== 'string' || !json.short_url.startsWith('https://'))
          throw new Error(typeof json.error === 'string' ? json.error : t('toasts.failed'));
        return json.short_url;
      });
      if (!opened) {
        setPayLink(url);
        toast.message(t('payLink.blocked'));
      }
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('toasts.failed'));
    } finally {
      setBusyAction(null);
    }
  };

  const features = plan ? { included: FEATURES.filter((feature) => plan.features[feature]).length, total: FEATURES.length } : undefined;

  if (failed)
    return (
      <div className="space-y-4">
        {view === 'plan' && <SubscriptionCard planId={plan?.planId} planName={plan?.planName ?? null} features={features} overview={null} />}
        <InlineError message={t('loadFailed')} onRetry={() => void load()} />
      </div>
    );
  if (!overview) return <SettingsLoading rows={view === 'plan' ? 2 : 4} />;
  if (!overview.configured)
    return view === 'plan'
      // Without platform billing the plan card still names the workspace's plan.
      // Money that is left in the calling balance is shown all the same.
      ? (
        <div className="space-y-6">
          <SubscriptionCard planId={plan?.planId} planName={plan?.planName ?? null} features={features} overview={null} note={t('notConfigured')} />
          {overview.can_manage && <WalletCard />}
        </div>
      )
      : (
        <SettingsGroup testId="billing-unavailable">
          <SettingsBlock className="py-4 text-sm text-muted-foreground">{t('notConfigured')}</SettingsBlock>
        </SettingsGroup>
      );
  // Invoices and the billing profile are for owners and admins with billing access (the server decides).
  if (view !== 'plan' && !overview.can_manage)
    return (
      <SettingsGroup testId="billing-admins-only">
        <SettingsBlock className="py-4 text-sm text-muted-foreground">{t('adminsOnly')}</SettingsBlock>
      </SettingsGroup>
    );
  if (view === 'invoices') return <div data-testid="billing-section"><InvoicesTable invoices={invoices} /></div>;
  if (view === 'details')
    return <div data-testid="billing-section"><BillingProfileForm profile={profile} onSaved={(saved) => { setProfile(saved); onDetailsSaved?.(); }} /></div>;

  const canPick = prices.length > 0;
  const pickerOpen = pickerChoice ?? !isLiveSubscription(overview.subscription);
  return (
    <div data-support-area="settings.plan.billing" className="space-y-6" data-testid="billing-section">
      <SubscriptionCard
        planId={plan?.planId} planName={plan?.planName ?? null}
        features={features}
        overview={overview}
        prices={prices}
        busy={busyAction}
        pickerOpen={pickerOpen}
        onTogglePicker={canPick ? () => setPickerChoice(!pickerOpen) : undefined}
        onCancel={cancel}
        onPay={pay}
      />
      {payLink && (
        <SettingsGroup testId="billing-pay-link">
          <SettingsSwitchRow
            title={t('payLink.hint')}
            control={<a className="inline-flex min-h-11 items-center text-sm font-medium text-primary hover:underline sm:min-h-0" href={payLink} target="_blank" rel="noopener noreferrer">{t('payLink.open')}</a>}
          />
        </SettingsGroup>
      )}
      {overview.can_manage && overLimit && (
        <SettingsGroup testId="downgrade-notice">
          <SettingsSwitchRow
            title={t(overLimit.chosen ? 'downgrade.chosen' : 'downgrade.notice', { plan: overLimit.planName })}
            control={<Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => setDowngradeOpen(true)}>{t(overLimit.chosen ? 'downgrade.change' : 'downgrade.choose')}</Button>}
          />
        </SettingsGroup>
      )}
      {confirming && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="size-4 animate-spin" />{t('confirming')}
        </div>
      )}
      {/* Kept mounted while a plan is being bought, so its busy state stays in view. */}
      {canPick && (pickerOpen || busyPlan !== null) && (
        <div id="plan-picker">
          <PlanPicker prices={prices} plans={plans} subscription={overview.subscription} canManage={overview.can_manage} busyPlan={busyPlan} onChoose={choose} />
        </div>
      )}
      {overview.can_manage && (
        <>
          <WalletCard />
          <UsageAlertsCard />
          <AddOnsCard onChanged={() => { invalidatePlan(); void load(); }} />
          <DowngradeDialog open={downgradeOpen} onOpenChange={setDowngradeOpen} onSaved={() => { if (overview) void checkDowngrade(overview); }} />
        </>
      )}
    </div>
  );
}
