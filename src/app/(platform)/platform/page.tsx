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
import { NearLimitsSection } from '../_components/near-limits-section';
import {
  CardSkeleton, ConsoleError, ConsolePageHeader, ConsoleSection, StatCard, StatsSkeleton, usePlanLabel,
} from '../_components/console-ui';
import { DemoNotCounted, RevenueSection } from './overview-revenue';
import { SupportTicketsCard } from '../_components/support-tickets-summary';

const list = (query: string) => `/platform/tenants?${query}`;

export default function PlatformHome() {
  const t = useTranslations('Platform');
  const format = useFormatter();
  const planLabel = usePlanLabel();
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
    <div className="flex flex-col gap-8" data-support-area="platform.overview">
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
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <StatCard size="sm" label={t('states.free')} value={overview.states.free ?? 0} href={list('state=free')} />
              <StatCard size="sm" label={t('states.legacy')} value={overview.states.legacy ?? 0} href={list('state=legacy')} />
              <StatCard size="sm" label={t('states.billing_suspended')} value={overview.states.billing_suspended ?? 0} href={list('state=billing_suspended')} />
              <StatCard size="sm" label={t('states.cancelled')} value={overview.states.cancelled ?? 0} href={list('state=cancelled')} />
              <StatCard size="sm" label={t('states.admin_suspended')} value={overview.admin_suspended} href={list('state=admin_suspended')} />
              <StatCard size="sm" label={t('states.closing')} value={overview.closing} href={list('state=closing')} />
            </div>
            <DemoNotCounted />
          </section>

          <RevenueSection />

          <SupportTicketsCard />

          <div className="grid gap-4 lg:grid-cols-2">
            <ConsoleSection title={t('overview.activity')} bodyClassName="flex-1">
              <div className="grid grid-cols-2 gap-3">
                <StatCard tile size="sm" label={t('overview.signups7')} value={overview.signups_7d} />
                <StatCard tile size="sm" label={t('overview.signups30')} value={overview.signups_30d} />
                {/* No link: the workspace list cannot filter by end date, and all trials or all paid would mislead. */}
                <StatCard tile size="sm" label={t('overview.trialsEnding')} value={overview.trials_ending_7d} />
                <StatCard tile size="sm" label={t('overview.paidEnding')} value={overview.paid_ending_7d} />
              </div>
            </ConsoleSection>
            {/* Two tiles stacked to the height of the sign-up card beside it. */}
            <ConsoleSection title={t('overview.channels')} bodyClassName="flex-1">
              <div className="grid h-full grid-cols-2 gap-3 lg:grid-cols-1 lg:grid-rows-2">
                {([[MessageCircle, t('overview.whatsappNumbers'), overview.whatsapp_numbers], [Camera, t('overview.instagramAccounts'), overview.instagram_accounts]] as const)
                  .map(([Icon, label, value]) => (
                    <StatCard key={label} tile size="sm" value={value}
                      label={<span className="flex items-center gap-1.5"><Icon className="size-3.5 shrink-0" aria-hidden />{label}</span>} />
                  ))}
              </div>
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
      <NearLimitsSection />
    </div>
  );
}
