'use client';

// Platform console home: workspace counts by subscription state and lifecycle,
// sign-ups, what ends this week, workspaces by plan and connected channels.
// Counts only (GET /api/platform/overview); each count opens the Subscribers
// list filtered to it.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Camera, MessageCircle } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import type { PlatformOverview } from '@/types/platform';
import { platformApi } from '../_components/platform-api';
import {
  CardSkeleton, ConsoleError, ConsolePageHeader, ConsoleSection, planLabel, StatCard, StatsSkeleton,
} from '../_components/console-ui';

const list = (query: string) => `/platform/tenants?${query}`;

export default function PlatformHome() {
  const t = useTranslations('Platform');
  const format = useFormatter();
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    platformApi<{ overview: PlatformOverview }>('/api/platform/overview').then((data) => setOverview(data.overview), () => setFailed(true));
  }, [attempt]);

  const plans = overview ? Object.entries(overview.by_plan).sort(([a], [b]) => a.localeCompare(b)) : [];
  const planTotal = plans.reduce((sum, [, n]) => sum + n, 0);
  const share = (n: number) => (planTotal ? n / planTotal : 0);

  return (
    <div className="flex flex-col gap-8">
      <ConsolePageHeader title={t('overview.title')} description={t('overview.description')} />
      {failed && <ConsoleError message={t('overview.loadFailed')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />}
      {!overview && !failed && (
        <>
          <StatsSkeleton count={4} />
          <StatsSkeleton count={4} />
          <CardSkeleton count={2} lines={3} className="lg:grid lg:grid-cols-2" />
        </>
      )}
      {overview && (
        <>
          <section aria-labelledby="overview-key" className="flex flex-col gap-3">
            <h2 id="overview-key" className="sr-only">{t('overview.keyCounts')}</h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <StatCard size="lg" testId="overview-total" label={t('overview.allWorkspaces')} value={overview.total} href="/platform/tenants"
                sublabel={t('overview.newThisMonth', { count: overview.signups_30d })} />
              {(['paid', 'trial', 'past_due'] as const).map((state) => (
                <StatCard key={state} size="lg" label={t(`states.${state}`)} value={overview.states[state] ?? 0} href={list(`state=${state}`)}
                  sublabel={t('overview.ofAll', { share: format.number(overview.total ? (overview.states[state] ?? 0) / overview.total : 0, { style: 'percent', maximumFractionDigits: 0 }) })} />
              ))}
            </div>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              <StatCard size="sm" label={t('states.free')} value={overview.states.free ?? 0} href={list('state=free')} />
              <StatCard size="sm" label={t('states.billing_suspended')} value={overview.states.billing_suspended ?? 0} href={list('state=billing_suspended')} />
              <StatCard size="sm" label={t('states.cancelled')} value={overview.states.cancelled ?? 0} href={list('state=cancelled')} />
              <StatCard size="sm" label={t('states.admin_suspended')} value={overview.admin_suspended} href={list('state=admin_suspended')} />
              <StatCard size="sm" label={t('states.closing')} value={overview.closing} href={list('state=closing')} />
            </div>
          </section>

          <div className="grid gap-4 lg:grid-cols-2">
            <ConsoleSection title={t('overview.activity')}>
              <div className="grid grid-cols-2 gap-3">
                <StatCard tile size="sm" label={t('overview.signups7')} value={overview.signups_7d} />
                <StatCard tile size="sm" label={t('overview.signups30')} value={overview.signups_30d} />
                <StatCard tile size="sm" label={t('overview.trialsEnding')} value={overview.trials_ending_7d} href={list('state=trial')} />
                <StatCard tile size="sm" label={t('overview.paidEnding')} value={overview.paid_ending_7d} href={list('state=paid')} />
              </div>
            </ConsoleSection>
            <ConsoleSection title={t('overview.channels')}>
              <ul className="divide-border flex flex-col divide-y">
                {([[MessageCircle, t('overview.whatsappNumbers'), overview.whatsapp_numbers], [Camera, t('overview.instagramAccounts'), overview.instagram_accounts]] as const)
                  .map(([Icon, label, value]) => (
                    <li key={label} className="flex min-h-14 items-center gap-3 py-2">
                      <span className="bg-card-2 border-border text-muted-foreground flex size-9 items-center justify-center rounded-control border">
                        <Icon className="size-[18px]" aria-hidden />
                      </span>
                      <span className="text-callout text-foreground flex-1">{label}</span>
                      <span className="text-foreground text-[22px] leading-7 font-semibold tracking-tight tabular-nums">{format.number(value)}</span>
                    </li>
                  ))}
              </ul>
            </ConsoleSection>
          </div>

          <ConsoleSection title={t('overview.byPlan')} description={t('overview.byPlanHint')}>
            {plans.length === 0 ? <p className="text-callout text-muted-foreground">{t('overview.noPlans')}</p> : (
              <ul className="flex flex-col gap-1" data-testid="overview-plans">
                {plans.map(([plan, n]) => (
                  <li key={plan}>
                    <Link href={list(`plan=${encodeURIComponent(plan)}`)}
                      className="hover:bg-card-2 -mx-2 grid grid-cols-[minmax(6rem,9rem)_1fr_auto] items-center gap-4 rounded-control px-2 py-2.5 transition-colors duration-150">
                      <span className="text-callout text-foreground truncate font-medium">{planLabel(plan)}</span>
                      <span className="bg-muted h-2 overflow-hidden rounded-full" aria-hidden>
                        <span className="bg-primary block h-full rounded-full" style={{ width: `${Math.max(share(n) * 100, n > 0 ? 2 : 0)}%` }} />
                      </span>
                      <span className="text-callout min-w-20 text-right tabular-nums">
                        <span className="text-foreground font-semibold">{format.number(n)}</span>
                        <span className="text-muted-foreground ml-2">{format.number(share(n), { style: 'percent', maximumFractionDigits: 0 })}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </ConsoleSection>
        </>
      )}
    </div>
  );
}
