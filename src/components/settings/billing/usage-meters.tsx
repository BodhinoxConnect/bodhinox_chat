'use client';

// Settings → Plan & usage → Usage: the headline limits (team members, numbers, accounts,
// contacts, AI credits, storage) as tiles with the used amount large and a bar, plus any other
// limit that is 80% used or more; the rest and "How limits work" fold under "See all limits".
// Each finite limit says behind its info button what happens when it is reached (LIMIT_POLICY).
// Monthly meters (AI credits and tokens, active contacts, messages sent)
// reset at the start of each month, India time; storage and the knowledge base are shown
// in KB/MB/GB; AI credits (plan credits plus unspent AI packs) with one decimal at most.
// Display only: the server enforces every limit.

import { ChevronDown, Contact, Gauge, HardDrive, Sparkles, Users, type LucideIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { InfoHint } from '@/components/ui/info-hint';
import { BYTE_LIMITS, HEADLINE_LIMITS, LIMIT_POLICY, LIMITS, MONTHLY_LIMITS, type LimitKey } from '@/lib/billing/entitlements-catalogue';
import type { PlanView } from '@/lib/billing/client';
import { splitBytes } from '@/lib/format/bytes';
import { SETTINGS_ROW_HAIRLINE, SettingsIcon } from '../settings-row';

/** A limit not named here (one that joined the tiles because it is nearly full) shows a gauge. */
const ICONS: Partial<Record<LimitKey, LucideIcon>> = {
  seats: Users, contacts: Contact, ai_messages: Sparkles, storage_bytes: HardDrive,
};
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

  const meter = (key: LimitKey, tile: boolean) => {
    const limit = plan.limits[key];
    const used = plan.usage[key];
    const pct = usedPercent(used, limit);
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
            <div className={`h-full rounded-full ${pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`} style={{ width: `${pct}%` }} />
          </div>
        )}
        {limit !== null && used !== undefined && pct >= 100 && <p className="text-xs text-red-600 dark:text-red-400">{t('meters.reached')}</p>}
        {plan.overridden?.limits.includes(key) && <p className="text-xs text-muted-foreground" data-testid={`adjusted-${key}`}>{t('adjusted')}</p>}
      </>
    );
    if (!tile)
      return (
        <div key={key} className={`${SETTINGS_ROW_HAIRLINE} space-y-2 px-4 py-3 sm:px-6`} data-testid={`meter-${key}`}>
          <div className="flex items-center gap-1 text-sm">
            <span className="min-w-0 text-foreground">{label(key)}</span>
            {hint}
            <span className="ml-auto shrink-0 pl-3 font-medium text-foreground tabular-nums">{used !== undefined ? `${amount(key, used)} / ` : ''}{max}</span>
          </div>
          {below}
        </div>
      );
    return (
      <div key={key} className="flex flex-col gap-3 rounded-group border border-separator bg-grouped-surface p-4 sm:p-5" data-testid={`meter-${key}`}>
        <div className="flex items-start justify-between gap-2">
          {key === 'whatsapp_numbers' || key === 'instagram_accounts' ? (
            <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-muted"><ChannelGlyph channel={key === 'whatsapp_numbers' ? 'whatsapp' : 'instagram'} /></span>
          ) : <SettingsIcon icon={ICONS[key] ?? Gauge} />}
          {hint}
        </div>
        <p className="text-sm text-muted-foreground">{label(key)}</p>
        <p className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="text-3xl font-semibold tracking-tight text-foreground tabular-nums">{used !== undefined ? amount(key, used) : max}</span>
          {used !== undefined && <span className="text-sm text-muted-foreground">/ {max}</span>}
        </p>
        {below}
      </div>
    );
  };

  // A limit that is nearly full (or full) never hides in the fold.
  // A key absent from the payload (a switched-off limit, plan-keys.ts) has no meter.
  const shown = [...HEADLINE.filter((key) => key in plan.limits), ...LIMITS.filter((key) => key in plan.limits && !HEADLINE.includes(key) && usedPercent(plan.usage[key], plan.limits[key]) >= 80)];

  return (
    <section data-testid="usage-meters" className="space-y-3">
      <h3 className="px-1 text-lg font-semibold text-foreground">{t('usageTitle')}</h3>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{shown.map((key) => meter(key, true))}</div>
      {/* The rest stays in the page (and its search) but folded, so the page leads with what most people check. */}
      <details className="group overflow-hidden rounded-group border border-separator bg-grouped-surface" data-testid="all-limits">
        <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-2 px-4 py-3 text-sm font-medium text-foreground hover:bg-muted/60 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary sm:px-6 [&::-webkit-details-marker]:hidden">
          {t('allLimits')}
          <ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
        </summary>
        <div className="border-t border-separator">{LIMITS.filter((key) => key in plan.limits && !shown.includes(key)).map((key) => meter(key, false))}</div>
        <div className="border-t border-separator px-4 py-4 text-sm sm:px-6" data-testid="how-limits-work">
          <p className="font-medium text-foreground">{t('meters.howTitle')}</p>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-muted-foreground">
            {HOW_ITEMS.map((item) => <li key={item}>{t(`meters.how.${item}`)}</li>)}
          </ul>
        </div>
      </details>
    </section>
  );
}
