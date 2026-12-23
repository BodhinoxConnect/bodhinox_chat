'use client';

// Settings → Plan & usage, under the Your plan card (BillingSection view="plan"): the
// usage of the plan's limits, then what the plan includes, by group. Read-only; the plan changes from the Your plan card.

import { Check, X } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { FEATURE_GROUPS } from '@/lib/billing/entitlements-catalogue';
import { usePlanState } from '@/lib/billing/client';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { UsageMeters } from './billing/usage-meters';
import { SETTINGS_ROW_HAIRLINE, SettingsAdvanced, SettingsGroup } from './settings-row';

export function PlanPanel() {
  const t = useTranslations('Settings.plan');
  const groups = useTranslations('Plan.groups');
  const tp = useTranslations('Plan');
  const { plan, reload } = usePlanState();

  if (plan === undefined) return <PageLoading rows={4} />;
  if (plan === null) return <InlineError message={t('loadFailed')} onRetry={reload} />;

  return (
    <div className="animate-in fade-in-50 space-y-8 duration-200">
      <UsageMeters plan={plan} />
      <SettingsAdvanced title={t('includedTitle')}>
      <SettingsGroup testId="plan-features">
        <div className={`${SETTINGS_ROW_HAIRLINE} gap-x-8 px-4 pt-5 sm:columns-2 @2xl:px-6 xl:columns-3`}>
          {FEATURE_GROUPS.map((group) => (
            <div key={group.id} className="break-inside-avoid pb-6">
              <p className="text-sm font-semibold text-foreground">{groups(group.id)}</p>
              <ul className="mt-2.5 space-y-2.5">
                {group.features.filter((feature) => feature in plan.features).map((feature) => {
                  const on = plan.features[feature];
                  return (
                    <li key={feature} className={`flex items-start gap-2.5 text-sm ${on ? 'text-foreground' : 'text-muted-foreground'}`}>
                      <span aria-hidden className={`mt-0.5 grid size-4.5 shrink-0 place-items-center rounded-full ${on ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-muted'}`}>
                        {on ? <Check className="size-3" strokeWidth={3} /> : <X className="size-3" />}
                      </span>
                      <span>
                        {t(`features.${feature}`)}
                        {/* The check or cross is decorative; say it in words for screen readers. */}
                        <span className="sr-only">, {tp(on ? 'included' : 'notIncluded')}</span>
                        {plan.overridden?.features.includes(feature) && <span className="block text-xs text-muted-foreground">{t('adjusted')}</span>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </SettingsGroup>
      </SettingsAdvanced>
    </div>
  );
}
