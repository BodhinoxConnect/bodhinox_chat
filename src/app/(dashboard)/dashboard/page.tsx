'use client';

/**
 * Home: where the workspace stands and what to do next. The WhatsApp status and
 * plan on one line, then the next setup step, or once set up the large cards;
 * quick actions, channel status and starter templates. Right: the business,
 * plan usage and tools. Figures and charts live in Analytics.
 */

import Link from 'next/link';
import { BarChart3, BookOpen, LifeBuoy } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { ChannelPickerCard } from '@/components/dashboard/channel-picker-card';
import { PromoCards, usePromos } from '@/components/dashboard/home-promos';
import { BusinessCard, PlanUsageCard, ToolCards } from '@/components/dashboard/home-side';
import { HomeChecklist, setupOpen, useOnboardingProgress } from '@/components/dashboard/onboarding-checklist';
import { QuickActions } from '@/components/dashboard/quick-actions';
import { SetupGuideButton } from '@/components/dashboard/setup-guide';
import { HomeStatusLine, InstagramStatusRow, useWhatsAppHealth, WhatsAppHealthStripView } from '@/components/dashboard/whatsapp-health-strip';
import { buttonVariants } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { usePlanState } from '@/lib/billing/client';

export default function DashboardPage() {
  // A workspace switch starts the page afresh, so one workspace's number never shows on another.
  const { accountId } = useAuth();
  return <Home key={accountId ?? ''} accountId={accountId} />;
}

function Home({ accountId }: { accountId: string | null }) {
  const t = useTranslations('Dashboard.page');
  // Named like its sidebar entry until the member's name is known.
  const tNav = useTranslations('Sidebar');
  const { profile } = useAuth();
  const firstName = profile?.full_name?.trim().split(/\s+/)[0] ?? '';
  const canCreate = useCan('send-messages');
  const canEdit = useCan('edit-settings');
  const { data: channels } = useWorkspaceChannels();
  // Until the channel state loads, WhatsApp shows (the default channel).
  const whatsapp = channels ? channels.enabled.includes('whatsapp') : true;
  const instagram = channels?.enabled.includes('instagram') ? channels.channels.instagram : null;
  const progress = useOnboardingProgress();
  const { health, failed, retry } = useWhatsAppHealth(whatsapp ? accountId : null);
  const { plan, reload } = usePlanState();
  const number = whatsapp ? (health?.displayPhoneNumber ?? null) : null;
  const setup = setupOpen(progress);
  // Until the steps are counted the lead card is a placeholder, so no card swaps under the pointer.
  const known = progress.done !== null;
  const promos = usePromos(plan ?? null, whatsapp);

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5" data-support-area="home.page">
      <HomeStatusLine whatsapp={whatsapp} health={health} failed={failed} onRetry={retry} planName={plan?.planName ?? null} canEdit={canEdit} />
      <header data-slot="page-header" className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h1 className="text-large-title text-foreground text-balance">{firstName ? t('greeting', { name: firstName }) : tNav('home')}</h1>
        <nav aria-label={t('help')} className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <SetupGuideButton guide={whatsapp ? 'whatsapp' : 'instagram'} className={QUIET}><BookOpen aria-hidden className="size-4" />{t('setupGuide')}</SetupGuideButton>
          <Link href="/support" className={QUIET}><LifeBuoy aria-hidden className="size-4" />{tNav('support')}</Link>
          <Link href="/analytics" className={QUIET}><BarChart3 aria-hidden className="size-4" />{t('seeAnalytics')}</Link>
          {/* The page's one filled button is the next setup step, else the first large card's; without either, the inbox. */}
          {known && !setup && !promos.length && <Link href="/inbox" className={buttonVariants({ size: 'lg' })}>{t('openInbox')}</Link>}
        </nav>
      </header>
      <div className="grid items-start gap-5 lg:grid-cols-3">
        <div className="min-w-0 space-y-5 lg:col-span-2">
          <ChannelPickerCard />
          {!known && <div aria-hidden className="bg-muted h-96 animate-pulse rounded-xl" />}
          {/* Once set up, the shortcuts come first so the channel status shows without scrolling. */}
          {known && !setup && <QuickActions campaignShown={promos.includes('campaign')} />}
          {known && !setup && <PromoCards promos={promos} lead />}
          <HomeChecklist progress={progress} canCreate={canCreate}>
            {(!known || setup) && <QuickActions campaignShown={promos.includes('campaign')} />}
            {setup ? <PromoCards promos={promos} lead={false} /> : (whatsapp || instagram) && (
              <section aria-label={t('channels')} className="border-border bg-card divide-border divide-y overflow-hidden rounded-xl border">
                {whatsapp && <WhatsAppHealthStripView health={health} failed={failed} canEdit={canEdit} />}
                {instagram && <InstagramStatusRow connection={instagram.connection} canEdit={canEdit} />}
              </section>
            )}
          </HomeChecklist>
        </div>
        <aside aria-label={t('workspace')} className="grid min-w-0 gap-5 sm:max-lg:grid-cols-2">
          <BusinessCard number={number} whatsapp={whatsapp} />
          <PlanUsageCard plan={plan} onRetry={reload} />
          <ToolCards plan={plan ?? null} whatsapp={whatsapp} number={number} />
        </aside>
      </div>
    </div>
  );
}

const QUIET = 'text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium outline-none transition-colors duration-150 focus-visible:ring-2 pointer-coarse:min-h-11';
