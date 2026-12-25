'use client';

// Settings → Plan & usage → Usage: the headline limits (team members, numbers, accounts,
// contacts, AI credits, storage) as rows, a bar under each one with a limit, plus any other
// limit that is 80% used or more; the rest and "How limits work" fold under "See all limits".
// Each finite limit says behind its info button what happens when it is reached (LIMIT_POLICY).
// Monthly meters (AI credits and tokens, active contacts, messages sent)
// reset at the start of each month, India time; storage and the knowledge base are shown
// in KB/MB/GB; AI credits (plan credits plus unspent AI packs) with one decimal at most.
// Display only: the server enforces every limit.

import { useFormatter, useTranslations } from 'next-intl';

import { InfoHint } from '@/components/ui/info-hint';
import { BYTE_LIMITS, HEADLINE_LIMITS, LIMIT_POLICY, LIMITS, MONTHLY_LIMITS, type LimitKey } from '@/lib/billing/entitlements-catalogue';
import type { PlanView } from '@/lib/billing/client';
import { splitBytes } from '@/lib/format/bytes';
import { SETTINGS_ROW_HAIRLINE, SettingsAdvanced, SettingsBlock, SettingsGroup } from '../settings-row';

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
    const level = LIMIT_POLICY[key] === 'soft' ? 0 : pct; // an allowance that is used up stops nothing: no warning
    const max = limit === null ? t('unlimited') : amount(key, limit);
    // What happens at the limit, and the Instagram note for active contacts.
    const notes = [
      MONTHLY_LIMITS.includes(key) && t('meters.resets'),
      limit !== null && t(`policies.${LIMIT_POLICY[key]}`),
      key === 'monthly_active_contacts' && tIg('activeContactsNote'),
    ].filter((note): note is string => !!note).map((note) => (note.endsWith('.') ? note : `${note}.`));
    const hint = notes.length > 0 && (
      <span data-testid={limit !== null ? `policy-${key}` : undefined} className="-my-1 shrink-0"><InfoHint text={notes.join(' ')} /></span>
    );
    const below = (
      <>
        {limit !== null && used !== undefined && (
          <div className="h-2 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
            aria-valuetext={`${amount(key, used)} / ${max}`} aria-label={label(key)}>
            <div className={`h-full rounded-full ${level >= 100 ? 'bg-red-500' : level >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        {limit !== null && used !== undefined && level >= 100 && <p className="text-xs text-red-600 dark:text-red-400">{t('meters.reached')}</p>}
        {plan.overridden?.limits.includes(key) && <p className="text-xs text-muted-foreground" data-testid={`adjusted-${key}`}>{t('adjusted')}</p>}
      </>
    );
    return (
        <div key={key} className={`${SETTINGS_ROW_HAIRLINE} space-y-2 px-4 py-3`} data-testid={`meter-${key}`}>
          <div className="flex items-center gap-1 text-sm">
            <span className="min-w-0 text-foreground">{label(key)}</span>
            {hint}
            <span className="ms-auto shrink-0 ps-3 text-muted-foreground tabular-nums">{used === undefined ? max : limit === null ? amount(key, used) : `${amount(key, used)} / ${max}`}</span>
          </div>
          {below}
        </div>
      );
  };

  // A limit that is nearly full (or full) never hides in the fold.
  // A key absent from the payload (a switched-off limit, plan-keys.ts) has no meter.
  const shown = [...HEADLINE.filter((key) => key in plan.limits), ...LIMITS.filter((key) => key in plan.limits && !HEADLINE.includes(key) && usedPercent(plan.usage[key], plan.limits[key]) >= 80)];

  const rest = LIMITS.filter((key) => key in plan.limits && !shown.includes(key));
  // Said once instead of "Unlimited" on every row.
  const noLimit = shown.some((key) => plan.limits[key] === null && plan.usage[key] !== undefined);

  return (
    <section data-testid="usage-meters" className="space-y-8">
      <SettingsGroup title={t('usageTitle')} footer={noLimit ? <span className="text-[13px]">{t('noLimitNote')}</span> : undefined}>
        {shown.map((key) => meter(key))}
      </SettingsGroup>
      {/* The rest stays in the page (and its search) but folded, so the page leads with what most people check. */}
      <div data-testid="all-limits">
        <SettingsAdvanced title={t('allLimits')}>
          <SettingsGroup>{rest.map((key) => meter(key))}</SettingsGroup>
          <div data-testid="how-limits-work">
            <SettingsGroup title={t('meters.howTitle')}>
              <SettingsBlock>
                <ul className="list-disc space-y-1 ps-5 text-[13px] text-muted-foreground">
                  {HOW_ITEMS.map((item) => <li key={item}>{t(`meters.how.${item}`)}</li>)}
                </ul>
              </SettingsBlock>
            </SettingsGroup>
          </div>
        </SettingsAdvanced>
      </div>
    </section>
  );
}
