'use client';

// Settings → Plan & usage → Usage, laid out like ManyChat's subscription page: the
// headline limits (team members, numbers, accounts, contacts, AI credits, storage) as
// rows with "used / limit" and a bar, plus any other limit that is 80% used or more; the rest
// and "How limits work" fold under "See all limits". Each finite limit says what happens when it is reached
// (LIMIT_POLICY). Monthly meters (AI credits and tokens, active contacts, messages sent)
// reset at the start of each month, India time; storage and the knowledge base are shown
// in KB/MB/GB; AI credits (plan credits plus unspent AI packs) with one decimal at most.
// Display only: the server enforces every limit.

import { ChevronDown } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { BYTE_LIMITS, HEADLINE_LIMITS, LIMIT_POLICY, LIMITS, MONTHLY_LIMITS, type LimitKey } from '@/lib/billing/entitlements-catalogue';
import type { PlanView } from '@/lib/billing/client';
import { splitBytes } from '@/lib/format/bytes';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsRow } from '../settings-row';

const HOW_ITEMS = ['hard', 'inbound', 'monthly', 'warnings', 'expiry'] as const;
const HEADLINE: readonly LimitKey[] = HEADLINE_LIMITS;

export { splitBytes };

/** Percent of a limit used, 0–100 (0 when unlimited or unknown). */
export function usedPercent(used: number | undefined, limit: number | null): number {
  if (limit === null || used === undefined) return 0;
  if (limit <= 0) return used > 0 ? 100 : 0;
  return Math.min(100, Math.round((used / limit) * 100));
}

export function UsageMeters({ plan }: { plan: PlanView }) {
  const t = useTranslations('Settings.plan');
  const tIg = useTranslations('Billing.instagram');
  const format = useFormatter();
  const amount = (key: LimitKey, n: number) => {
    if (!BYTE_LIMITS.includes(key)) return format.number(n, { maximumFractionDigits: 1 });
    const { value, unit } = splitBytes(n);
    return `${format.number(value)} ${unit}`;
  };
  const label = (key: LimitKey) => (key === 'storage_bytes' ? t('meters.storage') : t(`limits.${key}`));

  const meter = (key: LimitKey) => {
    const limit = plan.limits[key];
    const used = plan.usage[key];
    const pct = usedPercent(used, limit);
    // What happens at the limit; the Instagram note for active contacts; "adjusted" for an override.
    const notes = [
      MONTHLY_LIMITS.includes(key) && <span key="monthly" className="block">{t('meters.resets')}</span>,
      limit !== null && <span key="policy" className="block" data-testid={`policy-${key}`}>{t(`policies.${LIMIT_POLICY[key]}`)}</span>,
      key === 'monthly_active_contacts' && <span key="ig" className="block">{tIg('activeContactsNote')}</span>,
      plan.overridden?.limits.includes(key) && <span key="adjusted" className="block" data-testid={`adjusted-${key}`}>{t('adjusted')}</span>,
    ].filter(Boolean);
    return (
      <div key={key} className={SETTINGS_ROW_HAIRLINE} data-testid={`meter-${key}`}>
        <SettingsRow label={label(key)} hint={notes.length ? <>{notes}</> : undefined}>
          <div className="space-y-1.5">
            <p className="text-sm text-foreground @2xl:text-base">
              {used !== undefined ? `${amount(key, used)} / ` : ''}
              {limit === null ? t('unlimited') : amount(key, limit)}
            </p>
            {limit !== null && used !== undefined && (
              <div className="h-1.5 rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} aria-label={label(key)}>
                <div className={`h-1.5 rounded-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
              </div>
            )}
            {limit !== null && used !== undefined && pct >= 100 && (
              <p className="text-xs text-red-600 dark:text-red-400">{t('meters.reached')}</p>
            )}
          </div>
        </SettingsRow>
      </div>
    );
  };

  // A limit that is nearly full (or full) never hides in the fold.
  const shown = [...HEADLINE, ...LIMITS.filter((key) => !HEADLINE.includes(key) && usedPercent(plan.usage[key], plan.limits[key]) >= 80)];

  return (
    <SettingsGroup testId="usage-meters" title={t('usageTitle')}>
      {shown.map(meter)}
      {/* The rest stays in the page (and its search) but folded, so the page leads with what most people check. */}
      <details className={`group ${SETTINGS_ROW_HAIRLINE}`} data-testid="all-limits">
        <summary className="flex min-h-11 cursor-pointer list-none items-center gap-1.5 px-4 py-3 text-sm font-medium text-[color-mix(in_srgb,var(--primary)_80%,black)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary @2xl:px-6 dark:text-primary [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-4 transition-transform group-open:rotate-180" aria-hidden />
          {t('allLimits')}
        </summary>
        {LIMITS.filter((key) => !shown.includes(key)).map(meter)}
        <SettingsBlock className="@2xl:px-6">
          <details className="rounded-md border border-border p-3 text-sm" data-testid="how-limits-work">
            <summary className="cursor-pointer font-medium text-foreground">{t('meters.howTitle')}</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {HOW_ITEMS.map((item) => <li key={item}>{t(`meters.how.${item}`)}</li>)}
            </ul>
          </details>
        </SettingsBlock>
      </details>
    </SettingsGroup>
  );
}
