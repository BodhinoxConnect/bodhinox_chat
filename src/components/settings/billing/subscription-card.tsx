'use client';

// Settings → Plan & usage → "Your plan", laid out like ManyChat's subscription card: the
// plan name, large, with its status; a Change plan (or Choose a plan) button that opens the
// plan list below; then the plan price and next billing date as rows. The trial / grace /
// suspension / scheduled-change / pending banners and Pay now stay inside the card, and
// Cancel subscription sits in its more menu (admins).

import { AlertTriangle, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { formatMajor } from '@/lib/format/money';
import { ExpiryNote } from './expiry-note';
import { trialState, useTrialText } from './trial-notice';
import { formatDay, type BillingOverview, type PlanPrice, type SubscriptionView } from './types';
import { SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';

const WARN = 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200';
const DANGER = 'border-red-500/40 bg-red-500/10 text-red-900 dark:text-red-200';
const LIVE = new Set(['trialing', 'active', 'past_due', 'grace']);

/** A subscription with the payment provider that is running: its plan is changed, not bought. */
export const isLiveSubscription = (s: SubscriptionView | null) => !!s?.managed && LIVE.has(s.status);

export function SubscriptionCard({ planName, overview, note, prices = [], busy = null, pickerOpen = false, onTogglePicker, onCancel, onPay }: {
  /** The workspace's plan name (the entitlement view); the subscription's name is the fallback. */
  planName: string | null;
  /** Null while billing is not configured: the card then shows the plan name only. */
  overview: BillingOverview | null;
  /** A line under the plan name (online billing is not set up: who to contact). */
  note?: string;
  prices?: PlanPrice[];
  busy?: 'cancel' | 'pay' | null;
  pickerOpen?: boolean;
  /** Given when the plan list can be shown (admins, prices listed). */
  onTogglePicker?: () => void;
  onCancel?: () => void;
  onPay?: () => void;
}) {
  const t = useTranslations('Billing.subscription');
  const plans = useTranslations('Billing.plans');
  const planLabel = (plan: string) => (plans.has(`names.${plan}`) ? plans(`names.${plan}`) : plan);
  const locale = useLocale();
  const s = overview?.subscription ?? null;
  const { timeZone } = useWorkspaceTime();
  const day = (iso: string | null) => formatDay(iso, locale, timeZone);
  const pending = (overview?.pending ?? []).filter((p) => p.status !== 'created');
  // A no-card trial (no provider subscription) has no first payment to announce.
  const appTrial = trialState(s);
  const trialText = useTrialText();
  // The price of the current plan and period (shown as a row, and in the paid-trial banner).
  const price = s?.interval ? prices.find((p) => p.plan === s.plan && p.interval === s.interval) : undefined;
  const priceText = price && s?.interval
    ? t('priceValue', { price: formatMajor(price.amountMinor / 100, price.currency, { locale }), per: plans(`per.${s.interval}`) })
    : null;
  const paidTrialText = (date: string) => s?.interval && price
    ? t('trialPaidBanner', { date, plan: s.planName, price: `${formatMajor(price.amountMinor / 100, price.currency, { locale })} ${t(`interval.${s.interval}`)}` })
    : t('trialBanner', { date });

  const banner = (tone: string, text: string, action?: React.ReactNode) => (
    <div className={`flex flex-wrap items-center gap-3 rounded-md border px-3 py-2 text-sm ${tone}`} role="status">
      <AlertTriangle className="size-4 shrink-0" />
      <span className="flex-1">{text}</span>
      {action}
    </div>
  );
  const payButton = overview?.can_manage && s?.managed && onPay ? (
    <Button size="sm" onClick={onPay} disabled={busy !== null}>
      {busy === 'pay' && <Loader2 className="size-4 animate-spin" />}{t('pay')}
    </Button>
  ) : null;

  const canCancel = !!overview?.can_manage && !!s?.managed && !s.cancelAtPeriodEnd && s.status !== 'cancelled' && !!onCancel;
  const live = isLiveSubscription(s);
  // The next charge: a live, renewing subscription with a period end.
  const billingDate = s?.interval && s.currentPeriodEnd && !s.cancelAtPeriodEnd && (s.status === 'active' || s.status === 'trialing')
    ? day(s.currentPeriodEnd) : null;

  const banners = [
    appTrial && (appTrial.kind === 'left' || appTrial.kind === 'ended') && s && <div key="trial">{banner(WARN, trialText(appTrial, s.planName, overview?.trialExtension ?? null))}</div>,
    !appTrial && s?.status === 'trialing' && s.trialEndsAt && <div key="paid-trial">{banner(WARN, paidTrialText(day(s.trialEndsAt)))}</div>,
    s?.status === 'past_due' && <div key="past-due">{banner(WARN, t('pastDueBanner'), payButton)}</div>,
    s?.status === 'grace' && <div key="grace">{banner(DANGER, t('graceBanner', { date: day(s.graceEndsAt) }), payButton)}</div>,
    s?.status === 'suspended' && <div key="suspended">{banner(DANGER, t('suspendedBanner'), payButton)}</div>,
    s?.cancelAtPeriodEnd && s.status !== 'cancelled' && <div key="cancel">{banner(WARN, t('cancelBanner', { date: day(s.currentPeriodEnd) }))}</div>,
    s?.scheduledPlan && <div key="scheduled">{banner(WARN, t('scheduledBanner', { plan: planLabel(s.scheduledPlan), date: day(s.currentPeriodEnd) }))}</div>,
    ...pending.map((p, i) => <div key={`pending-${i}`}>{banner(WARN, t(`pending.${p.kind}`))}</div>),
    // ExpiryNote renders only for a managed subscription.
    s?.managed && <ExpiryNote key="expiry" subscription={s} />,
  ].filter(Boolean);

  const name = planName ?? s?.planName ?? null;

  return (
    <SettingsGroup
      testId="your-plan"
      more={[{ label: t('cancel'), onSelect: () => onCancel?.(), destructive: true, disabled: busy !== null, hidden: !canCancel }]}>
      <SettingsBlock className="space-y-3 @2xl:px-6 @2xl:py-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <p className="text-sm text-muted-foreground">{t('yourPlan')}</p>
            <p className="flex flex-wrap items-center gap-2 text-2xl font-semibold text-foreground">
              {name && <span data-testid="plan-name">{name}</span>}
              {s && (
                <Badge variant={s.status === 'active' || s.status === 'trialing' ? 'secondary' : 'destructive'} data-testid="billing-status">
                  {t(`status.${s.status}`)}
                </Badge>
              )}
            </p>
            {overview && !s && <p className="text-sm text-muted-foreground">{t('noneShort')}</p>}
            {note && <p className="text-sm text-muted-foreground">{note}</p>}
          </div>
          {onTogglePicker && (
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" aria-expanded={pickerOpen} aria-controls="plan-picker" onClick={onTogglePicker}>
              {live ? t('changePlan') : t('choosePlan')}
            </Button>
          )}
        </div>
        {banners}
      </SettingsBlock>
      {priceText && <SettingsRow label={t('price')}><span className="text-sm text-foreground @2xl:text-base">{priceText}</span></SettingsRow>}
      {billingDate && <SettingsRow label={t('billingDate')}><span className="text-sm text-foreground @2xl:text-base">{billingDate}</span></SettingsRow>}
    </SettingsGroup>
  );
}
