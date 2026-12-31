'use client';

/**
 * Home: where the workspace stands and what to do next. Under the greeting the
 * WhatsApp status and plan, then the next setup step, or once set up the
 * shortcuts and the large cards; channel status and starter templates. Right: the
 * business, plan usage and tools. Figures and charts live in Analytics.
 */

import { useEffect } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { BarChart3, BookOpen, LifeBuoy } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { ChannelPickerCard } from '@/components/dashboard/channel-picker-card';
import { PromoCards, usePromos } from '@/components/dashboard/home-promos';
import { BusinessCard, PlanUsageCard, ToolCards } from '@/components/dashboard/home-side';
import { HomeChecklist, setupOpen, useOnboardingProgress } from '@/components/dashboard/onboarding-checklist';
import { QuickActions } from '@/components/dashboard/quick-actions';
import { SetupGuideButton } from '@/components/dashboard/setup-guide';
import { HomeStatusLine, InstagramStatusRow, useWhatsAppHealth, WhatsAppHealthStripView } from '@/components/dashboard/whatsapp-health-strip';
import { buttonVariants } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useAuth } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { usePlanState } from '@/lib/billing/client';
import { cn } from '@/lib/utils';

export default function DashboardPage() {
  // A workspace switch starts the page afresh, so one workspace's number never shows on another.
  const { accountId } = useAuth();
  // v3.2-b: every sign-in leads here; a role with only Plan & billing goes on to that page.
  const router = useRouter();
  const leave = !useAreaAccess().isOpen('/dashboard');
  useEffect(() => { if (leave) router.replace('/settings?tab=plan'); }, [leave, router]);
  if (leave) return <PageLoading />;
  return <Home key={accountId ?? ''} accountId={accountId} />;
}

function Home({ accountId }: { accountId: string | null }) {
  const t = useTranslations('Dashboard.page');
  // Named like its sidebar entry until the member's name is known.
  const tNav = useTranslations('Sidebar');
  const { profile } = useAuth();
  const firstName = profile?.full_name?.trim().split(/\s+/)[0] ?? '';
  // v3.2-a: Home is open to every member; the cards of an area the role has no access to stay out.
  const { isOpen } = useAreaAccess();
  const canCreate = useCan('send-messages', 'automation');
  const canEdit = useCan('edit-settings', 'channels');
  const channelsOpen = isOpen('/settings?tab=whatsapp');
  const { data: channels } = useWorkspaceChannels();
  // Until the channel state loads, WhatsApp shows (the default channel).
  const whatsapp = channels ? channels.enabled.includes('whatsapp') : true;
  const instagram = channels?.enabled.includes('instagram') ? channels.channels.instagram : null;
  const progress = useOnboardingProgress();
  const { health, failed, retry } = useWhatsAppHealth(whatsapp && channelsOpen ? accountId : null);
  const { plan, reload } = usePlanState();
  const number = whatsapp ? (health?.displayPhoneNumber ?? null) : null;
  const setup = setupOpen(progress);
  // Until the steps are counted the shortcuts and the lead cards are placeholders, so nothing swaps under the pointer.
  const known = progress.done !== null;
  const promos = usePromos(plan ?? null, whatsapp);

  return (
    <div className="mx-auto w-full max-w-[1200px] space-y-6" data-support-area="home.page">
      <header data-slot="page-header" className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          {/* A greeting may take two lines on a phone; mobile.css keeps other titles on one. */}
          <h1 className="text-large-title text-foreground text-balance whitespace-normal! max-lg:mb-2">{firstName ? t('greeting', { name: firstName }) : tNav('home')}</h1>
          <HomeStatusLine whatsapp={whatsapp && channelsOpen} health={health} failed={failed} onRetry={retry} planName={plan?.planName ?? null} canEdit={canEdit} />
        </div>
        <nav aria-label={t('help')} className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <SetupGuideButton guide={whatsapp ? 'whatsapp' : 'instagram'} className={QUIET}><BookOpen aria-hidden className="size-4" />{t('setupGuide')}</SetupGuideButton>
          <Link href="/support" className={QUIET}><LifeBuoy aria-hidden className="size-4" />{tNav('support')}</Link>
          {isOpen('/analytics') && <Link href="/analytics" className={QUIET}><BarChart3 aria-hidden className="size-4" />{t('seeAnalytics')}</Link>}
          {/* The page's one filled button is the next setup step, else the first large card's; without either, the inbox. */}
          {known && !setup && !promos.length && isOpen('/inbox') && <Link href="/inbox" className={buttonVariants({ size: 'lg' })}>{t('openInbox')}</Link>}
        </nav>
      </header>
      {/* Once set up, the shortcuts come first, across the page. */}
      {!known ? <div aria-hidden className="@container"><div className="bg-muted rounded-group h-52 animate-pulse motion-reduce:animate-none @md:h-34 @min-[54rem]:h-15.5" /></div> : !setup && <QuickActions campaignShown={promos.includes('campaign')} />}
      <div className="grid items-start gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <ChannelPickerCard />
          {!known && <div aria-hidden className="bg-muted rounded-group h-96 animate-pulse motion-reduce:animate-none" />}
          {known && !setup && <PromoCards promos={promos} lead />}
          <HomeChecklist progress={progress} canCreate={canCreate}>
            {setup && <QuickActions campaignShown={promos.includes('campaign')} />}
            {setup ? <PromoCards promos={promos} lead={false} /> : channelsOpen && (whatsapp || instagram) && (
              <section aria-labelledby="home-channels">
                <h2 id="home-channels" className="text-headline text-foreground mb-2 px-4">{t('channels')}</h2>
                <div data-slot="grouped-list-group" className={cn(GROUP_SURFACE, 'overflow-hidden')}>
                  {whatsapp && <WhatsAppHealthStripView health={health} failed={failed} canEdit={canEdit} />}
                  {instagram && <InstagramStatusRow connection={instagram.connection} canEdit={canEdit} />}
                </div>
              </section>
            )}
          </HomeChecklist>
        </div>
        <aside aria-label={t('workspace')} className="grid min-w-0 items-start gap-6 sm:max-lg:grid-cols-2">
          <BusinessCard number={number} whatsapp={whatsapp} />
          <PlanUsageCard plan={plan} onRetry={reload} />
          <ToolCards plan={plan ?? null} whatsapp={whatsapp} number={number} />
        </aside>
      </div>
    </div>
  );
}

const QUIET = 'text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium outline-none transition-colors duration-150 focus-visible:ring-2 pointer-coarse:min-h-11';
