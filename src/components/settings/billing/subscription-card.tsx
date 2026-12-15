'use client';

// Current subscription: plan, status and the trial / grace / suspension /
// scheduled-change banners, with cancel and pay actions for admins.

import { AlertTriangle, Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';

import { Button } from '@/components/ui/button';
import { formatMajor } from '@/lib/format/money';
import { ExpiryNote } from './expiry-note';
import { trialState, useTrialText } from './trial-notice';
import { formatDay, type BillingOverview, type PlanPrice } from './types';
import { SettingsBlock, SettingsGroup } from '../settings-row';

const WARN = 'border-amber-500/40 bg-amber-500/10 text-amber-900 dark:text-amber-200';
const DANGER = 'border-red-500/40 bg-red-500/10 text-red-900 dark:text-red-200';

export function SubscriptionCard({ overview, prices = [], busy, onCancel, onPay }: {
  overview: BillingOverview;
  prices?: PlanPrice[];
  busy: 'cancel' | 'pay' | null;
  onCancel: () => void;
  onPay: () => void;
}) {
  const t = useTranslations('Billing.subscription');
  const plans = useTranslations('Billing.plans');
  const planLabel = (plan: string) => (plans.has(`names.${plan}`) ? plans(`names.${plan}`) : plan);
  const locale = useLocale();
  const s = overview.subscription;
  const { timeZone } = useWorkspaceTime();
  const day = (iso: string | null) => formatDay(iso, locale, timeZone);
  const pending = overview.pending.filter((p) => p.status !== 'created');
  // A no-card trial (no provider subscription) has no first payment to announce.
  const appTrial = trialState(s);
  const trialText = useTrialText();
  // An authorised trial: the plan and price charged when it ends (the generic line when the price is not listed).
  const price = s?.interval ? prices.find((p) => p.plan === s.plan && p.interval === s.interval) : undefined;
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
  const payButton = overview.can_manage && s?.managed ? (
    <Button size="sm" onClick={onPay} disabled={busy !== null}>
      {busy === 'pay' && <Loader2 className="size-4 animate-spin" />}{t('pay')}
    </Button>
  ) : null;

  const canCancel = overview.can_manage && !!s?.managed && !s.cancelAtPeriodEnd && s.status !== 'cancelled';

  // The plan name and its status sit in the Plan row at the top of the page (PlanPanel); this card
  // keeps only the renewal line, the banners and the Cancel action.
  const lines = [
    !s && <p key="none" className="text-muted-foreground">{t('noneHint')}</p>,
    s?.interval && s.currentPeriodEnd && (s.status === 'active' || s.status === 'trialing') && (
      <p key="renews" className="text-muted-foreground">
        {s.cancelAtPeriodEnd ? t('endsOn', { date: day(s.currentPeriodEnd) }) : t('renewsOn', { interval: t(`interval.${s.interval}`), date: day(s.currentPeriodEnd) })}
      </p>
    ),
    appTrial && (appTrial.kind === 'left' || appTrial.kind === 'ended') && s && <div key="trial">{banner(WARN, trialText(appTrial, s.planName, overview.trialExtension))}</div>,
    !appTrial && s?.status === 'trialing' && s.trialEndsAt && <div key="paid-trial">{banner(WARN, paidTrialText(day(s.trialEndsAt)))}</div>,
    s?.status === 'past_due' && <div key="past-due">{banner(WARN, t('pastDueBanner'), payButton)}</div>,
    s?.status === 'grace' && <div key="grace">{banner(DANGER, t('graceBanner', { date: day(s.graceEndsAt) }), payButton)}</div>,
    s?.status === 'suspended' && <div key="suspended">{banner(DANGER, t('suspendedBanner'), payButton)}</div>,
    s?.cancelAtPeriodEnd && s.status !== 'cancelled' && <div key="cancel">{banner(WARN, t('cancelBanner', { date: day(s.currentPeriodEnd) }))}</div>,
    s?.scheduledPlan && <div key="scheduled">{banner(WARN, t('scheduledBanner', { plan: planLabel(s.scheduledPlan), date: day(s.currentPeriodEnd) }))}</div>,
    ...pending.map((p, i) => <div key={`pending-${i}`}>{banner(WARN, t(`pending.${p.kind}`))}</div>),
    // ExpiryNote renders only for a managed subscription; checked here so an empty card is not shown.
    s?.managed && <ExpiryNote key="expiry" subscription={s} />,
  ].filter(Boolean);
  if (lines.length === 0 && !canCancel) return null;

  return (
    <SettingsGroup
      more={[{ label: t('cancel'), onSelect: onCancel, destructive: true, disabled: busy !== null, hidden: !canCancel }]}>
      <SettingsBlock className="space-y-3 text-sm">{lines}</SettingsBlock>
    </SettingsGroup>
  );
}
