// What a plan includes, read from the live plan rows (never hard-coded per plan): the headline
// counts and the included features, for the plan picker and the pricing page, plus the
// comparison table on the pricing page. No 'use client': it renders on the server page and
// inside the client picker alike.

import { Check, Minus } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { FEATURE_GROUPS, FEATURES, HEADLINE_LIMITS, type PlanTermsView } from '@/lib/billing/entitlements-catalogue';
import { splitBytes } from '@/lib/format/bytes';

function useHeadline() {
  const t = useTranslations('Plan');
  const format = useFormatter();
  return (key: (typeof HEADLINE_LIMITS)[number], value: number | null) => {
    if (value === null) return t('unlimited');
    if (key === 'storage_bytes') {
      const { value: amount, unit } = splitBytes(value);
      return `${format.number(amount)} ${unit}`;
    }
    return format.number(value);
  };
}

export function PlanIncludes({ plan }: { plan: PlanTermsView }) {
  const t = useTranslations('Plan');
  const names = useTranslations('Settings.plan.features');
  const headline = useHeadline();
  const included = FEATURES.filter((feature) => plan.features[feature]);
  return (
    <div className="space-y-2 text-sm" data-testid={`plan-includes-${plan.id}`}>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5">
        {HEADLINE_LIMITS.map((key) => (
          <div key={key} className="flex justify-between gap-2" data-testid={`headline-${plan.id}-${key}`}>
            <dt className="text-muted-foreground">{t(`headline.${key}`)}</dt>
            <dd className="font-medium text-foreground tabular-nums">{headline(key, plan.limits[key])}</dd>
          </div>
        ))}
      </dl>
      {included.length > 0 && (
        <ul className="space-y-0.5">
          {included.map((feature) => (
            <li key={feature} className="flex items-center gap-2 text-foreground" data-testid={`includes-${plan.id}-${feature}`}>
              <Check className="size-3.5 shrink-0 text-emerald-500" aria-hidden />
              {names(feature)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Plans side by side: the headline counts, then every feature by group. */
export function PlanComparison({ plans }: { plans: readonly PlanTermsView[] }) {
  const t = useTranslations('Plan');
  const names = useTranslations('Settings.plan.features');
  const headline = useHeadline();
  if (!plans.length) return null;
  const cell = 'px-3 py-2 text-center';
  return (
    <div className="overflow-x-auto rounded-xl border border-border bg-card" data-testid="plan-comparison">
      <table className="w-full min-w-[36rem] text-sm">
        <caption className="sr-only">{t('compareTitle')}</caption>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="px-3 py-2 text-left font-medium text-muted-foreground">{t('compareFeature')}</th>
            {plans.map((plan) => <th key={plan.id} scope="col" className={`${cell} font-semibold`}>{plan.name}</th>)}
          </tr>
        </thead>
        <tbody>
          {HEADLINE_LIMITS.map((key) => (
            <tr key={key} className="border-b border-border/60">
              <th scope="row" className="px-3 py-2 text-left font-normal">{t(`headline.${key}`)}</th>
              {plans.map((plan) => <td key={plan.id} className={`${cell} tabular-nums`}>{headline(key, plan.limits[key])}</td>)}
            </tr>
          ))}
          {FEATURE_GROUPS.map((group) => [
            <tr key={group.id}>
              <th colSpan={plans.length + 1} className="bg-muted/50 px-3 py-1.5 text-left text-xs font-semibold text-muted-foreground">
                {t(`groups.${group.id}`)}
              </th>
            </tr>,
            // A key no plan carries (a switched-off feature, plan-keys.ts) has no row.
            ...group.features.filter((feature) => plans.some((p) => feature in p.features)).map((feature) => (
              <tr key={feature} className="border-b border-border/60">
                <th scope="row" className="px-3 py-2 text-left font-normal">{names(feature)}</th>
                {plans.map((plan) => (
                  <td key={plan.id} className={cell} data-testid={`compare-${plan.id}-${feature}`} data-included={plan.features[feature] ? 'yes' : 'no'}>
                    {plan.features[feature]
                      ? <Check className="mx-auto size-4 text-emerald-500" role="img" aria-label={t('included')} />
                      : <Minus className="mx-auto size-4 text-muted-foreground" role="img" aria-label={t('notIncluded')} />}
                  </td>
                ))}
              </tr>
            )),
          ])}
        </tbody>
      </table>
    </div>
  );
}
