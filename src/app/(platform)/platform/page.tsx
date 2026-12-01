'use client';

// Platform console home: workspace counts by subscription state and lifecycle,
// sign-ups, what ends this week, workspaces by plan and connected channels.
// Counts only (GET /api/platform/overview); each count opens the Subscribers
// list filtered to it.

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { SUBSCRIPTION_STATES, type PlatformOverview } from '@/types/platform';
import { platformApi } from '../_components/platform-api';

function Stat({ label, value, href }: { label: string; value: number; href?: string }) {
  const format = useFormatter();
  const body = (
    <div className="flex h-full flex-col gap-1 rounded-lg border p-3">
      <span className="text-muted-foreground text-xs">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{format.number(value)}</span>
    </div>
  );
  return href ? <Link href={href} className="hover:bg-muted/50 block rounded-lg transition-colors">{body}</Link> : body;
}

export default function PlatformHome() {
  const t = useTranslations('Platform');
  const [overview, setOverview] = useState<PlatformOverview | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    platformApi<{ overview: PlatformOverview }>('/api/platform/overview').then((data) => setOverview(data.overview), () => setFailed(true));
  }, [attempt]);

  const list = (query: string) => `/platform/tenants?${query}`;
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={t('title')} subtitle={t('overview.intro')} className="mb-0" />
      {failed && <InlineError message={t('overview.loadFailed')} onRetry={() => { setFailed(false); setAttempt((n) => n + 1); }} />}
      {!overview && !failed && <PageLoading />}
      {overview && (
        <>
          <Card>
            <CardHeader><CardTitle>{t('overview.workspaces', { count: overview.total })}</CardTitle></CardHeader>
            <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {SUBSCRIPTION_STATES.map((state) => (
                <Stat key={state} label={t(`states.${state}`)} value={overview.states[state] ?? 0} href={list(`state=${state}`)} />
              ))}
              <Stat label={t('states.admin_suspended')} value={overview.admin_suspended} href={list('state=admin_suspended')} />
              <Stat label={t('states.closing')} value={overview.closing} href={list('state=closing')} />
            </CardContent>
          </Card>
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle>{t('overview.activity')}</CardTitle></CardHeader>
              <CardContent className="grid grid-cols-2 gap-3">
                <Stat label={t('overview.signups7')} value={overview.signups_7d} />
                <Stat label={t('overview.signups30')} value={overview.signups_30d} />
                <Stat label={t('overview.trialsEnding')} value={overview.trials_ending_7d} href={list('state=trial')} />
                <Stat label={t('overview.paidEnding')} value={overview.paid_ending_7d} href={list('state=paid')} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle>{t('overview.channels')}</CardTitle></CardHeader>
              <CardContent className="grid grid-cols-2 gap-3">
                <Stat label={t('overview.whatsappNumbers')} value={overview.whatsapp_numbers} />
                <Stat label={t('overview.instagramAccounts')} value={overview.instagram_accounts} />
              </CardContent>
            </Card>
          </div>
          <Card>
            <CardHeader><CardTitle>{t('overview.byPlan')}</CardTitle></CardHeader>
            <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {Object.entries(overview.by_plan).sort(([a], [b]) => a.localeCompare(b)).map(([plan, n]) => (
                <Stat key={plan} label={plan} value={n} href={list(`plan=${encodeURIComponent(plan)}`)} />
              ))}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
