'use client';

// Plan limits and how much of each is used, with what happens at each limit
// (LIMIT_POLICY) and a short "How limits work" note. Monthly meters (AI
// credits and tokens, active contacts, messages sent) reset at the start of
// each month, India time; storage and the knowledge base are shown in KB/MB/GB; AI credits
// (plan credits plus unspent AI packs) with one decimal at most. Display only: the
// server enforces every limit.

import { useFormatter, useTranslations } from 'next-intl';

import { BYTE_LIMITS, LIMIT_POLICY, LIMITS, MONTHLY_LIMITS, type LimitKey } from '@/lib/billing/entitlements-catalogue';
import type { PlanView } from '@/lib/billing/client';
import { splitBytes } from '@/lib/format/bytes';
import { SettingsBlock, SettingsGroup } from '../settings-row';

const HOW_ITEMS = ['hard', 'inbound', 'monthly', 'warnings', 'expiry'] as const;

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

  return (
    <SettingsGroup testId="usage-meters" title={t('limitsTitle')}>
      <SettingsBlock className="space-y-3">
        {/* A key absent from the payload (a switched-off limit, plan-keys.ts) has no meter. */}
        {LIMITS.filter((key) => key in plan.limits).map((key) => {
          const limit = plan.limits[key];
          const used = plan.usage[key];
          const pct = usedPercent(used, limit);
          const level = LIMIT_POLICY[key] === 'soft' ? 0 : pct; // an allowance that is used up stops nothing: no warning
          return (
            <div key={key} className="space-y-1" data-testid={`meter-${key}`}>
              <div className="flex justify-between gap-3 text-sm">
                <span className="text-foreground">
                  {key === 'storage_bytes' ? t('meters.storage') : t(`limits.${key}`)}
                  {MONTHLY_LIMITS.includes(key) && <span className="ml-1 text-xs text-muted-foreground">{t('meters.monthly')}</span>}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {used !== undefined ? `${amount(key, used)} / ` : ''}
                  {limit === null ? t('unlimited') : amount(key, limit)}
                </span>
              </div>
              {limit !== null && used !== undefined && (
                <div className="h-1.5 rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                  aria-label={key === 'storage_bytes' ? t('meters.storage') : t(`limits.${key}`)}>
                  <div className={`h-1.5 rounded-full ${level >= 100 ? 'bg-red-500' : level >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
                </div>
              )}
              {limit !== null && used !== undefined && level >= 100 && (
                <p className="text-xs text-red-600 dark:text-red-400">{t('meters.reached')}</p>
              )}
              {plan.overridden?.limits.includes(key) && (
                <p className="text-xs text-muted-foreground" data-testid={`adjusted-${key}`}>{t('adjusted')}</p>
              )}
              {key === 'monthly_active_contacts' && (
                <p className="text-xs text-muted-foreground">{tIg('activeContactsNote')}</p>
              )}
              {limit !== null && (
                <p className="text-xs text-muted-foreground" data-testid={`policy-${key}`}>{t(`policies.${LIMIT_POLICY[key]}`)}</p>
              )}
            </div>
          );
        })}
        <details className="rounded-md border border-border p-3 text-sm" data-testid="how-limits-work">
          <summary className="cursor-pointer font-medium text-foreground">{t('meters.howTitle')}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            {HOW_ITEMS.map((item) => <li key={item}>{t(`meters.how.${item}`)}</li>)}
          </ul>
        </details>
      </SettingsBlock>
    </SettingsGroup>
  );
}
