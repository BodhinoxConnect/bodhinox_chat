'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import { ChevronLeft, ChevronRight, Menu } from 'lucide-react';
import { NotificationsBell } from '@/components/notifications/notifications-panel';
import { AccountMenu } from '@/components/layout/account-menu';
import { EditorSlot, HeaderActions, HeaderSlot, hasHeaderActions, hasHeaderSlot } from '@/components/layout/header-slot';
import { ModeToggle } from '@/components/layout/mode-toggle';
import { PageSearch } from '@/components/layout/page-search';
import { SectionTabs } from '@/components/layout/section-tabs';
import { breadcrumbFor, buildSections, openSections } from '@/components/layout/sections';
import { useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useInstagramPostsVisible } from '@/components/instagram/use-instagram-accounts';
import { allViewInUse } from '@/lib/inbox/inbox-scope';
import { cn } from '@/lib/utils';

interface HeaderProps {
  showMenuToggle?: boolean;
  menuExpanded?: boolean;
  /** Opens the sidebar over the full-screen flow editor; elsewhere phones use the tab bar's More. */
  onOpenSidebar?: () => void;
}

import { useTranslations } from 'next-intl';

export function Header({ onOpenSidebar, showMenuToggle = false, menuExpanded }: HeaderProps) {
  const t = useTranslations('Header');
  const nav = useTranslations('Sidebar');
  const tSettings = useTranslations('Settings');
  const pathname = usePathname();
  const settingsTab = useSearchParams().get('tab');
  const settingsPane = pathname === '/settings' && !!settingsTab;
  const unreadNotifications = useUnreadNotifications();
  const { data: channels } = useWorkspaceChannels();
  const postsVisible = useInstagramPostsVisible();
  // Where the page sits (Sales › Orders); the page itself shows the one large title.
  const { isOpen } = useAreaAccess();
  const sections = buildSections(channels?.enabled, { allView: allViewInUse(channels), tasks: channels?.tasks === true, tickets: channels?.tickets === true, sales: channels?.salesReports === true, spend: channels?.spendReport === true, posts: postsVisible });
  // A page without access keeps its name here; on an open page no crumb leads to a closed one.
  const crumbs = breadcrumbFor(pathname, isOpen(pathname) ? openSections(sections, isOpen) : sections);
  // The tabs (in this bar on desktop, right under it on phones) already name the open tab, so the breadcrumb stops at the section.
  // The flow editor has no tabs, but names the flow itself.
  const tabNamed = crumbs.length === 2;
  const shownCrumbs = tabNamed ? crumbs.slice(0, 1) : crumbs;
  // Automation lists and Ads: one bar, with the page's New or Add button at the right.
  const withActions = !showMenuToggle && hasHeaderActions(pathname);
  // Every page has its tabs in the middle of the bar: both sides take the same room, whatever is in them.
  const tabsCentred = !showMenuToggle && !hasHeaderSlot(pathname);
  // Automation (the lists, and a rule's or sequence's own pages) keeps its lone section name.
  const inAutomation = !showMenuToggle && (/^\/automation(\/|$)/.test(pathname) || crumbs[0]?.labelKey === 'automation');
  // A lone current-page crumb (Home, Settings, AI, Notifications, Workspaces) only repeats the page's own
  // large title, so it is left out. Inbox and Automation keep theirs (ui-pattern.md: not changed). Settings keeps its
  // too: like macOS System Settings it has no large title of its own, so the header names it. Ads keeps its too: the
  // page's title is the open view (Leads, Results).
  const showCrumbs = crumbs.length > 0
    && !(crumbs.length === 1 && !crumbs[0].href && !hasHeaderSlot(pathname) && crumbs[0].labelKey !== 'inbox' && crumbs[0].labelKey !== 'settings' && crumbs[0].labelKey !== 'ads' && !inAutomation);

  // Phones: the page's name comes into the bar once the large title has scrolled under it (mobile.css).
  const [scrolledOn, setScrolledOn] = useState<string | null>(null);
  useEffect(() => {
    const onScroll = (event: Event) => {
      const main = event.target;
      if (main instanceof HTMLElement && main.classList.contains('studio-main')) setScrolledOn(main.scrollTop > 72 ? pathname : null);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', onScroll, { capture: true });
  }, [pathname]);
  // A record's page (its last crumb is still a link): phones get a round back button.
  // A Settings pane goes back to the list of settings.
  const back = settingsPane ? '/settings' : !showMenuToggle ? crumbs[crumbs.length - 1]?.href : undefined;

  return (
    <header data-scrolled={scrolledOn === pathname || undefined} className="studio-header material-chrome border-border flex h-[60px] shrink-0 items-center justify-between gap-3 border-b px-4 lg:px-6" data-support-area="shell.header">
      <div className={cn('group/left flex min-w-0 items-center gap-2', showMenuToggle && 'flex-1', tabsCentred && 'lg:min-w-max lg:flex-1')}>
        {back && (
          <Link href={back} aria-label={tSettings('paneBack')} className="mobile-back mobile-bar-circle glass grid size-11 shrink-0 place-items-center rounded-full outline-none focus-visible:ring-3 focus-visible:ring-ring/50 lg:hidden">
            <ChevronLeft className="size-6 rtl:-scale-x-100" aria-hidden />
          </Link>
        )}
        {/* The full-screen flow editor below lg only: everywhere else the sidebar, or the phone's tab bar, is on screen. */}
        {showMenuToggle && <button
          type="button"
          onClick={onOpenSidebar}
          aria-label={t('openMenu')}
          aria-expanded={menuExpanded}
          className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-10 w-10 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors lg:hidden"
        >
          <Menu className="h-5 w-5" />
        </button>}
        {showCrumbs && (
          // Once the flow editor's bar fills the slot beside this (lg+), it names the flow and links back;
          // until then (loading, a load error) the breadcrumb stays.
          <nav aria-label={nav('breadcrumb')} className={cn('mobile-bar-title min-w-0', inAutomation && 'lg:max-xl:hidden', showMenuToggle && 'lg:group-has-[[data-header-editor]>*]/left:hidden')}>
            <ol className="flex min-w-0 items-center gap-1.5 text-[13px]">
              {shownCrumbs.map((crumb, i) => {
                const last = i === shownCrumbs.length - 1;
                return (
                  // Phones show only the last crumb.
                  <li key={crumb.labelKey} className={cn('min-w-0 items-center gap-1.5', last ? 'flex' : 'hidden sm:flex')}>
                    {i > 0 && <ChevronRight aria-hidden className="text-muted-foreground/60 hidden size-3.5 shrink-0 sm:block rtl:-scale-x-100" />}
                    {crumb.href ? (
                      <Link href={crumb.href} className={cn('hover:text-foreground truncate rounded transition-colors focus-visible:outline-2 focus-visible:outline-primary', tabNamed ? 'text-foreground font-semibold' : 'text-muted-foreground')}>
                        {nav(crumb.labelKey)}
                      </Link>
                    ) : (
                      // The sidebar calls the section by its agent, Khaga Ads Manager; the bar says Ads Manager.
                      <span aria-current="page" className="text-foreground truncate font-semibold">{nav(crumb.labelKey === 'ads' ? 'adsBar' : crumb.labelKey)}</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        )}
        {showMenuToggle && <EditorSlot />}
      </div>

      {/* Desktop inbox: the open-windows strip sits in the middle (see header-slot.tsx). */}
      {hasHeaderSlot(pathname) ? <HeaderSlot /> : !showMenuToggle && <SectionTabs placement="toolbar" />}

      <div className={cn('flex shrink-0 items-center gap-1 sm:gap-1.5', tabsCentred && 'lg:min-w-max lg:flex-1 lg:justify-end',
        // Automation's New button needs the room: search and the account show without their words, so the tabs stay centred.
        inAutomation && 'lg:max-[1800px]:[&_.header-word]:hidden')}>
        {withActions && <HeaderActions />}
        {/* Search sits just left of the bell on every desktop page. On phones the Inbox and the Automation lists
            keep the room for their own search box; Cmd/Ctrl+K opens this one everywhere. */}
        <div className="mobile-bar-group glass lg:contents">
        <PageSearch hideTrigger={showMenuToggle ? 'desktop' : hasHeaderSlot(pathname) || (inAutomation && withActions) ? 'mobile' : false} />
        <NotificationsBell
          ariaLabel={unreadNotifications ? t('notificationsUnread', { count: unreadNotifications }) : t('notifications')}
          title={t('notifications')}
        />
        </div>
        {/* Light / dark sits here on desktop; phones have it in the account menu. */}
        <ModeToggle className="max-lg:hidden" />

        <AccountMenu />
      </div>
    </header>
  );
}
