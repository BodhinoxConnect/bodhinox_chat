'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useUnreadNotifications } from '@/hooks/use-unread-notifications';
import { ChevronRight, Menu } from 'lucide-react';
import { NotificationsBell } from '@/components/notifications/notifications-panel';
import { AccountMenu } from '@/components/layout/account-menu';
import { EditorSlot, HeaderActions, HeaderSlot, hasHeaderActions, hasHeaderSlot } from '@/components/layout/header-slot';
import { ModeToggle } from '@/components/layout/mode-toggle';
import { PageSearch } from '@/components/layout/page-search';
import { SectionTabs } from '@/components/layout/section-tabs';
import { breadcrumbFor, buildSections } from '@/components/layout/sections';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { cn } from '@/lib/utils';

interface HeaderProps {
  showMenuToggle?: boolean;
  menuExpanded?: boolean;
  /** Wired to the shell's drawer state. Used only on mobile — the
   *  hamburger button is hidden on lg+. */
  onOpenSidebar?: () => void;
}

import { useTranslations } from 'next-intl';

export function Header({ onOpenSidebar, showMenuToggle = false, menuExpanded }: HeaderProps) {
  const t = useTranslations('Header');
  const nav = useTranslations('Sidebar');
  const pathname = usePathname();
  const unreadNotifications = useUnreadNotifications();
  const { data: channels } = useWorkspaceChannels();
  // Where the page sits (Sales › Orders); the page itself shows the one large title.
  const crumbs = breadcrumbFor(pathname, buildSections(channels?.enabled, { webchat: channels?.webchat?.inUse === true, tasks: channels?.tasks === true }));
  // On desktop the toolbar's tabs already name the open tab, so the breadcrumb stops at the section.
  const tabInToolbar = !showMenuToggle && crumbs.length === 2 && !crumbs[1].href;
  // Automation lists: one bar — tabs beside the title, the list's search and New at the right.
  const withActions = !showMenuToggle && hasHeaderActions(pathname);
  // Every Automation tab keeps the tabs in the same place, so they don't jump between tabs.
  // (the lists, and a rule's or sequence's own pages, which sit in the Automation section too).
  const tabsLeft = !showMenuToggle && (/^\/automation(\/|$)/.test(pathname) || crumbs[0]?.labelKey === 'automation');
  // A lone current-page crumb (Home, Settings, AI, Notifications, Workspaces) only repeats the page's own
  // large title, so it is left out. Inbox and Automation keep theirs (ui-pattern.md: not changed). Settings keeps its
  // too: like macOS System Settings it has no large title of its own, so the header names it.
  const showCrumbs = crumbs.length > 0
    && !(crumbs.length === 1 && !crumbs[0].href && !hasHeaderSlot(pathname) && crumbs[0].labelKey !== 'inbox' && crumbs[0].labelKey !== 'settings' && !tabsLeft);

  return (
    <header className="studio-header material-chrome border-border flex h-[60px] shrink-0 items-center justify-between gap-3 border-b px-4 lg:px-6" data-support-area="shell.header">
      <div className={cn('group/left flex min-w-0 items-center gap-2', showMenuToggle && 'flex-1')}>
        {/* Menu: phones only (and the full-screen flow editor). 44×44 hit target per Apple HIG. */}
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label={t('openMenu')}
          aria-expanded={showMenuToggle ? menuExpanded : undefined}
          className={`text-muted-foreground hover:bg-muted hover:text-foreground flex h-10 w-10 pointer-coarse:size-11 items-center justify-center rounded-lg transition-colors${showMenuToggle ? '' : ' lg:hidden'}`}
        >
          <Menu className="h-5 w-5" />
        </button>
        {showCrumbs && (
          // Once the flow editor's bar fills the slot beside this (lg+), it names the flow and links back;
          // until then (loading, a load error) the breadcrumb stays.
          <nav aria-label={nav('breadcrumb')} className={cn('min-w-0', tabsLeft && 'lg:max-xl:hidden', showMenuToggle && 'lg:group-has-[[data-header-editor]>*]/left:hidden')}>
            <ol className="flex min-w-0 items-center gap-1.5 text-[13px]">
              {crumbs.map((crumb, i) => {
                const last = i === crumbs.length - 1;
                return (
                  // Phones show only the last crumb.
                  <li key={crumb.labelKey} className={cn('min-w-0 items-center gap-1.5', last ? 'flex' : 'hidden sm:flex', tabInToolbar && last && 'lg:hidden')}>
                    {i > 0 && <ChevronRight aria-hidden className="text-muted-foreground/60 hidden size-3.5 shrink-0 sm:block rtl:-scale-x-100" />}
                    {crumb.href ? (
                      <Link href={crumb.href} className={cn('text-muted-foreground hover:text-foreground truncate rounded transition-colors focus-visible:outline-2 focus-visible:outline-primary', tabInToolbar && 'lg:text-foreground lg:font-semibold')}>
                        {nav(crumb.labelKey)}
                      </Link>
                    ) : (
                      <span aria-current="page" className="text-foreground truncate font-semibold">{nav(crumb.labelKey)}</span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
        )}
        {tabsLeft && <div className="min-w-0 xl:ms-3"><SectionTabs placement="toolbar" /></div>}
        {showMenuToggle && <EditorSlot />}
      </div>

      {/* Desktop inbox: the open-windows strip sits in the middle (see header-slot.tsx). */}
      {hasHeaderSlot(pathname) ? <HeaderSlot /> : !showMenuToggle && !tabsLeft && <SectionTabs placement="toolbar" />}

      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
        {withActions && <HeaderActions />}
        {/* Search sits just left of the bell on every desktop page. On phones the Inbox and the Automation lists
            keep the room for their own search box; Cmd/Ctrl+K opens this one everywhere. */}
        <PageSearch hideTrigger={showMenuToggle ? 'desktop' : hasHeaderSlot(pathname) || withActions ? 'mobile' : false} />
        <NotificationsBell
          ariaLabel={unreadNotifications ? t('notificationsUnread', { count: unreadNotifications }) : t('notifications')}
          title={t('notifications')}
        />
        {/* Light / dark and the account menu sit in the top bar at every size. */}
        <ModeToggle />

        <AccountMenu />
      </div>
    </header>
  );
}
