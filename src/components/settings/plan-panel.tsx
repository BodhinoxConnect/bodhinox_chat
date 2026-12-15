'use client';

// Settings → Plan & usage, under the Your plan card (BillingSection view="plan"): the
// usage of the plan's limits, then what the plan includes, folded so the page leads with
// usage like ManyChat's subscription page. Read-only; the plan changes from the Your plan card.

import { Check, ChevronDown, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { FEATURE_GROUPS } from '@/lib/billing/entitlements-catalogue';
import { usePlanState } from '@/lib/billing/client';
import { GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { UsageMeters } from './billing/usage-meters';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup } from './settings-row';

export function PlanPanel() {
  const t = useTranslations('Settings.plan');
  const groups = useTranslations('Plan.groups');
  const tp = useTranslations('Plan');
  const { plan, reload } = usePlanState();

  if (plan === undefined) return <PageLoading rows={4} />;
  if (plan === null) return <InlineError message={t('loadFailed')} onRetry={reload} />;

  return (
    <div className="animate-in fade-in-50 space-y-10 duration-200">
      <UsageMeters plan={plan} />
      <SettingsGroup testId="plan-features" title={t('includedTitle')}>
        <details className="group">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 px-4 py-3 text-sm font-medium text-[color-mix(in_srgb,var(--primary)_80%,black)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary @2xl:px-6 dark:text-primary [&::-webkit-details-marker]:hidden">
            <ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
            {t('includedShow')}
          </summary>
          {FEATURE_GROUPS.map((group) => (
            <div key={group.id} className={SETTINGS_ROW_HAIRLINE}>
              <p className="px-4 pt-4 pb-1 text-sm font-semibold text-foreground @2xl:px-6">{groups(group.id)}</p>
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
            </div>
          ))}
        </details>
      </SettingsGroup>
    </div>
  );
}
