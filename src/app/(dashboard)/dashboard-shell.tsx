'use client';

import { useCallback, useEffect, useState } from 'react';
import dynamic from 'next/dynamic';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { AuthProvider, useAuth } from '@/hooks/use-auth';
import { WorkspaceTimeZoneProvider } from '@/hooks/use-workspace-time';
import { Sidebar } from '@/components/layout/sidebar';
import { Header } from '@/components/layout/header';
import { MobileTabBar } from '@/components/layout/mobile-tab-bar';
import { SectionTabs } from '@/components/layout/section-tabs';
import { AccountAccessAlert } from '@/components/layout/account-access-alert';
import { TermsBanner } from '@/components/settings/privacy/terms-banner';
import { TwoStepDueBanner } from '@/components/settings/two-step-due-banner';
import { DemoBanner } from '@/components/layout/demo-banner';
import { AnnouncementBanner } from '@/components/layout/announcement-banner';
import { TrialBanner } from '@/components/settings/billing/trial-notice';
import { PresenceHeartbeat } from '@/components/presence/presence-heartbeat';
import { BrowserNotificationsListener } from '@/components/notifications/browser-notifications-listener';
import { KhagaSupport } from '@/components/support/khaga-support';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { CallProvider } from '@/components/calls/call-provider';
import { TitleTooltips } from '@/components/ui/title-tooltips';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { pageLockForPath } from '@/components/layout/sections';
import { PageLoading } from '@/components/ui/page-loading';
import { isFlowEditorPath } from '@/lib/channels/routes';
import { planAllows, usePlanState } from '@/lib/billing/client';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import { areaOfPage } from '@/lib/auth/page-areas';
import { NoAccess } from '@/components/auth/no-access';
import { useCan } from '@/hooks/use-can';
import { useTuckBars } from '@/hooks/use-tuck-bars';

const ShopDomainCard = dynamic(() => import('@/components/commerce/store-site/shop-domain-card').then((m) => m.ShopDomainCard));

const SIDEBAR_COLLAPSED_KEY = 'bodhinox:sidebar-collapsed';

/** Which way the last move went, for the phone's page animation (mobile.css): deeper, back, or another tab. */
function useMoveDirection(pathname: string) {
  const [move, setMove] = useState<{ path: string; nav?: 'push' | 'pop' | 'tab' }>({ path: pathname });
  if (move.path !== pathname) {
    setMove({ path: pathname, nav: pathname.startsWith(`${move.path}/`) ? 'push' : move.path.startsWith(`${pathname}/`) ? 'pop' : 'tab' });
  }
  return move.nav;
}

// Auth-gated dashboard shell. Extracted from the layout so the layout
// itself can stay a server component and export metadata (noindex) —
// client components can't export Next's metadata object.

function DashboardShellInner({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  // The flow editor fills the screen in its legacy, per-channel and website chat locations.
  const flowEditor = isFlowEditorPath(pathname);
  const t = useTranslations('DashboardShell');
  const { plan } = usePlanState();
  const pageLock = pageLockForPath(pathname);
  // The store builder has the whole window: its own top bar and panels take the place of the sidebar and the header. A plan
  // without the store sees the notice in the normal page, so there is a way back.
  const { isOpen } = useAreaAccess();
  const storeBuilder = pathname === '/commerce/store/editor' && isOpen(pathname) && (!pageLock || plan === undefined || planAllows(plan, pageLock.feature));
  const canEditShop = useCan('edit-settings', 'shop');
  const nav = useMoveDirection(pathname);
  useTuckBars(pathname);

  // Sidebar drawer state — only used on mobile. On lg+ the sidebar is
  // always visible and this stays at `false` (ignored by the component).
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const openMenu = () => setSidebarOpen((previous) => !previous);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  // Desktop: the user can collapse the sidebar to its icon rail; remembered in this browser only.
  // Read once on the client; the shell shows its loading state first, so this never differs at hydration.
  const [collapsed, setCollapsed] = useState(() => {
    if (typeof window === 'undefined') return false;
    try { return window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  const toggleCompact = useCallback(() => {
    // The flow editor is always compact unless opened from its menu button, so toggle that instead.
    if (flowEditor) return setSidebarOpen((previous) => !previous);
    setCollapsed((previous) => {
      try { window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, previous ? '0' : '1'); } catch { /* storage blocked */ }
      return !previous;
    });
  }, [flowEditor]);

  useEffect(() => {
    if (!loading && !user) {
      router.push('/login');
    }
  }, [user, loading, router]);

  if (loading) {
    return (
      <div className="bg-background flex h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="border-primary h-8 w-8 animate-spin rounded-full border-2 border-t-transparent" />
          <p className="text-muted-foreground text-sm">{t('loading')}</p>
        </div>
      </div>
    );
  }

  if (!user) return null;

  return (
    <div className={`studio-shell bg-background flex h-dvh overflow-hidden${flowEditor ? ' studio-flow-shell' : ''}`}>
      {/* Reports this tab's online/away presence once we know a user is
          signed in. Headless — renders nothing. */}
      {/* Every title= hint shows as the app's own tooltip. Headless until hovered. */}
      <TitleTooltips />
      <PresenceHeartbeat />
      {/* Desktop alerts for new customer messages (opt-in via Settings →
          Your profile). Headless — renders nothing. */}
      <BrowserNotificationsListener />
      {!storeBuilder && <Sidebar open={sidebarOpen} onClose={closeSidebar} compact={(flowEditor || collapsed) && !sidebarOpen} onToggleCompact={toggleCompact} />}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {!storeBuilder && <Header showMenuToggle={flowEditor} menuExpanded={sidebarOpen} onOpenSidebar={() => setSidebarOpen(previous => !previous)} />}
        {/* Thinner horizontal padding on mobile so cards have room to breathe. */}
        {/* relative: absolutely positioned content (screen-reader-only labels, badges) is placed and
            clipped inside this scroll area; without it, one far down a long page made the whole
            browser window scroll and left an empty band under the app. */}
        <main data-nav={nav} className={storeBuilder ? 'relative min-h-0 flex-1 overflow-hidden' : 'studio-main relative flex-1 overflow-y-auto p-4 sm:p-6 xl:px-9 xl:py-8'}>
          {/* Above every page: writes are being rejected and here's why.
              Renders nothing unless the account/role failed to resolve. */}
          {!storeBuilder && <AccountAccessAlert />}
          {/* Nothing unless TERMS_VERSION is set and this user has not accepted it. */}
          {!storeBuilder && <><TermsBanner /><TwoStepDueBanner /></>}
          {/* Nothing unless this is the demo workspace, which never sends. */}
          {!storeBuilder && <DemoBanner />}
          {!storeBuilder && <AnnouncementBanner />}
          {/* Owners/admins on a no-card trial: days left, then that it ended. */}
          {!storeBuilder && <TrialBanner />}
          {/* The section's pages as tabs, below lg only: on desktop they sit in the toolbar (Header). */}
          {!flowEditor && !storeBuilder && <SectionTabs placement="page" />}
          {/* A gated page waits for the plan (no flash of a page that is about to lock); an unreadable
              plan shows the page (the server still refuses). Appointments keep the page under a notice. */}
          {/* v3.2-a: a custom role without access to the page's area sees why, not the page (and is not sent elsewhere). */}
          <AreaScope area={areaOfPage(pathname)} href={pathname} fallback={<NoAccess />}>
          {!pageLock || (plan !== undefined && planAllows(plan, pageLock.feature)) ? children
            : plan === undefined ? <PageLoading />
            : pageLock.mode === 'notice' ? <div className="space-y-4"><FeatureLocked feature={pageLock.feature} notice />{children}</div>
            : <div className="space-y-4">
                <FeatureLocked feature={pageLock.feature} />
                {/* A shop that still has its own web address can take it off (v1.4-f); nothing shows without one. */}
                {pathname === '/commerce/store' && <ShopDomainCard canEdit={canEditShop} locked />}
              </div>}
          </AreaScope>
        </main>
        {!storeBuilder && !flowEditor && <MobileTabBar menuOpen={sidebarOpen} onOpenMenu={openMenu} />}
      </div>
      {/* Khaga Support: the help and support panel, opened from the sidebar's Support row. */}
      <KhagaSupport />
    </div>
  );
}

export function DashboardShell({ children }: { children: React.ReactNode }) {
  return (
    <AuthProvider>
      {/* Dates and times render in the workspace time zone, not the browser's. */}
      <WorkspaceTimeZoneProvider>
        <ConfirmProvider>
          <CallProvider>
            <DashboardShellInner>{children}</DashboardShellInner>
          </CallProvider>
        </ConfirmProvider>
      </WorkspaceTimeZoneProvider>
    </AuthProvider>
  );
}
