'use client';

// Plan picker: monthly / quarterly / yearly prices from plan_prices (an interval without an
// active price is hidden; "Save N%" is computed from the active prices). Subscribes through
// Checkout when there is no live subscription, otherwise changes the plan
// (upgrades now, downgrades at the end of the period). Each plan lists what it includes, from
// the live plan rows.

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from '../settings-row';
import { cn } from '@/lib/utils';
import { formatMajor } from '@/lib/format/money';
import { INTERVALS, savePercent } from '@/lib/billing/intervals';
import { PlanIncludes } from '@/components/billing/plan-includes';
import type { PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { type Interval, type PlanPrice, type SubscriptionView } from './types';

const LIVE = new Set(['trialing', 'active', 'past_due', 'grace']);

export function PlanPicker({ prices, plans = [], subscription, canManage, busyPlan, onChoose }: {
  prices: PlanPrice[];
  /** What each plan includes (live plan rows); a plan missing here shows its price only. */
  plans?: readonly PlanTermsView[];
  subscription: SubscriptionView | null;
  canManage: boolean;
  busyPlan: string | null;
  onChoose: (plan: string, interval: Interval, mode: 'subscribe' | 'change') => void;
}) {
  const t = useTranslations('Billing.plans');
  const locale = useLocale();
  const offered = INTERVALS.filter((i) => prices.some((p) => p.interval === i));
  const [chosen, setInterval] = useState<Interval | null>(subscription?.interval ?? null);
  const interval = chosen && offered.includes(chosen) ? chosen : (offered[0] ?? 'month');
  const live = !!subscription?.managed && LIVE.has(subscription.status);
  const shown = prices.filter((p) => p.interval === interval);
  const monthly = (plan: string) => prices.find((p) => p.plan === plan && p.interval === 'month')?.amountMinor;
  const label = (plan: string) => (t.has(`names.${plan}`) ? t(`names.${plan}`) : plan);

  if (!prices.length) return null;
  return (
    <SettingsGroup
      title={live ? t('changeTitle') : t('title')}
      footer={[t('gstNote'), !canManage && t('adminsOnly'), live && t('changeHint')].filter(Boolean).join(' ')}
      action={offered.length > 1 ? (
        <SegmentedControl
          size="sm"
          aria-label={t('intervalLabel')}
          value={interval}
          onValueChange={setInterval}
          options={offered.map((i) => ({ value: i, label: t(`interval.${i}`) }))}
        />
      ) : undefined}
    >
      {shown.map((p) => {
        const current = live && subscription?.plan === p.plan && subscription.interval === p.interval;
        const save = savePercent(p.amountMinor, p.interval, monthly(p.plan));
        const terms = plans.find((plan) => plan.id === p.plan);
        return (
          <div key={`${p.plan}-${p.interval}`} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 flex-wrap items-center gap-3 px-4 py-3', current && 'bg-primary/5')}>
            <div className="min-w-0 flex-1">
              <p className="font-medium text-foreground">{label(p.plan)}</p>
              <p className="text-lg font-semibold text-foreground">
                {formatMajor(p.amountMinor / 100, p.currency, { locale })}
                <span className="text-sm font-normal text-muted-foreground"> / {t(`per.${p.interval}`)}</span>
                {save !== null && <Badge variant="secondary" className="ml-2 align-middle">{t('save', { percent: save })}</Badge>}
              </p>
              {terms && <div className="mt-2"><PlanIncludes plan={terms} /></div>}
            </div>
            <Button size="sm" variant={current ? 'outline' : 'default'}
              disabled={!canManage || current || busyPlan !== null}
              onClick={() => onChoose(p.plan, p.interval, live ? 'change' : 'subscribe')}>
              {busyPlan === `${p.plan}:${p.interval}` && <Loader2 className="size-4 animate-spin" />}
              {current ? t('current') : live ? t('switch') : t('subscribe')}
            </Button>
          </div>
        );
      })}
    </SettingsGroup>
  );
}
