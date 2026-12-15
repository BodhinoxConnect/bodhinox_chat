'use client';

// Settings → Plan & usage: the workspace plan with its subscription status, its features
// and how much of each limit is used. Read-only; plans change in the Billing section below.

import { useEffect, useState } from 'react';
import { Check, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { authFetch } from '@/lib/auth/client';
import { FEATURE_GROUPS, type SubscriptionStatus } from '@/lib/billing/entitlements-catalogue';
import { usePlanState } from '@/lib/billing/client';
import { Badge } from '@/components/ui/badge';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { SettingsPanelHead } from './settings-panel-head';
import type { BillingOverview } from './billing/types';
import { UsageMeters } from './billing/usage-meters';
import { SettingsGroup, SettingsRow } from './settings-row';

export function PlanPanel() {
  const t = useTranslations('Settings.plan');
  const groups = useTranslations('Plan.groups');
  const tp = useTranslations('Plan');
  const tStatus = useTranslations('Billing.subscription.status');
  const { plan, reload } = usePlanState();
  // The subscription's status shows in the Plan row (the Billing card below no longer repeats the plan).
  const [status, setStatus] = useState<SubscriptionStatus | null>(null);

  useEffect(() => {
    let live = true;
    authFetch('/api/billing/subscription', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<Pick<BillingOverview, 'configured' | 'subscription'>>) : null))
      .then((body) => { if (live) setStatus(body?.configured && body.subscription ? body.subscription.status : null); })
      .catch(() => { if (live) setStatus(null); });
    return () => { live = false; };
    // Read again when the plan reloads (billing calls invalidatePlan after a cancel or a change).
  }, [plan?.planId]);

  return (
    <section className="animate-in fade-in-50 space-y-4 duration-200">
      <SettingsPanelHead title={t('title')} description={t('description')} />
      {plan === undefined ? (
        <PageLoading rows={4} />
      ) : plan === null ? (
        <InlineError message={t('loadFailed')} onRetry={reload} />
      ) : (
        <>
          <SettingsGroup>
            <SettingsRow label={t('planRow')}>
              <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground @2xl:text-base">
                <span data-testid="plan-name">{plan.planName}</span>
                {status && (
                  <Badge variant={status === 'active' || status === 'trialing' ? 'secondary' : 'destructive'} data-testid="billing-status">
                    {tStatus(status)}
                  </Badge>
                )}
              </span>
            </SettingsRow>
          </SettingsGroup>
          {FEATURE_GROUPS.map((group) => (
            <SettingsGroup key={group.id} title={groups(group.id)}>
              {group.features.map((feature) => (
                <GroupedListRow
                  key={feature}
                  leading={plan.features[feature] ? <Check className="size-4 text-emerald-500" aria-hidden /> : <X className="size-4 text-muted-foreground" aria-hidden />}
                  title={<span className={plan.features[feature] ? 'text-foreground' : 'text-muted-foreground'}>
                    {t(`features.${feature}`)}
                    {/* The check or cross is decorative; say it in words for screen readers. */}
                    <span className="sr-only">, {tp(plan.features[feature] ? 'included' : 'notIncluded')}</span>
                  </span>}
                  subtitle={plan.overridden?.features.includes(feature) ? t('adjusted') : undefined}
                />
              ))}
            </SettingsGroup>
          ))}
          <UsageMeters plan={plan} />
        </>
      )}
    </section>
  );
}
