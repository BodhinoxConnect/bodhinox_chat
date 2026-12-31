'use client';

/**
 * The sidebar: Home, Inbox and Contacts on top, then quiet groups (Grow: Campaigns, Ads, Automation,
 * Khaga AI; Sell: Leads, Orders, Products, Online store; Insights: Analytics), Support and Settings at the bottom. Each section's
 * pages appear as tabs above the page (SectionTabs), so the sidebar stays short. See-through,
 * Apple-style; collapses to an icon rail on desktop and is a drawer on phones.
 */

import Link from 'next/link';
import { SlidingPill } from '@/components/ui/sliding-pill';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { usePathname } from 'next/navigation';
import { useCallback, useEffect, useRef } from 'react';
import { cn } from '@/lib/utils';
import { RailTip } from '@/components/ui/rail-tip';
import { useEdgeFade } from '@/components/ui/use-edge-fade';
import { useAreaAccess } from '@/hooks/use-area';
import { useCan } from '@/hooks/use-can';
import { useAppBadge } from '@/components/pwa/use-app-badge';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useTabUnread } from '@/hooks/use-tab-unread';
import { useUnreadBookingNotifications, useUnreadNotifications } from '@/hooks/use-unread-notifications';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { CHANNELS_SETTINGS_PATH } from '@/lib/channels/routes';
import { addChannelPrompt } from '@/components/layout/page-search-navigation';
import { buildSections, featureForPath, openSections, sectionFor, sidebarGroups, type Section, type SectionId } from '@/components/layout/sections';
import { UpgradePill } from '@/components/ui/upgrade-badge';
import { SupportLauncher } from '@/components/support/support-button';
import { planAllows, usePlan } from '@/lib/billing/client';
import { allViewInUse } from '@/lib/inbox/inbox-scope';
import {
  Boxes,
  ChartPie,
  House,
  Megaphone,
  MessageCircle,
  Send,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  ShoppingCart,
  SquareKanban,
  Store,
  UsersRound,
  X,
  Zap,
} from 'lucide-react';
import { useTranslations } from 'next-intl';

const brandSrcSet = (name: string) =>
  `/brand/${name}@1x.webp 1x, /brand/${name}@2x.webp 2x, /brand/${name}@3x.webp 3x`;

const SECTION_ICONS: Record<SectionId, typeof House> = {
  home: House,
  inbox: MessageCircle,
  contacts: UsersRound,
  automation: Zap,
  campaigns: Send,
  ads: Megaphone,
  sales: SquareKanban,
  orders: ShoppingCart,
  products: Boxes,
  store: Store,
  // Drawn with KhagaIcon instead.
  ai: House,
  analytics: ChartPie,
  settings: Settings,
};

interface SidebarProps {
  compact?: boolean;
  /** Desktop: collapse the sidebar to its icon rail, or expand it. Shows the toggle when given. */
  onToggleCompact?: () => void;
  /** Controlled on mobile by the Header's menu button. Ignored on lg+. */
  open?: boolean;
  onClose?: () => void;
}

export function Sidebar({ open = false, onClose, compact = false, onToggleCompact }: SidebarProps) {
  const t = useTranslations('Sidebar');
  const pathname = usePathname();
  const unread = useTotalUnread();
  useAppBadge(unread.all);
  const bookingAlerts = useUnreadBookingNotifications();
  const { data: channels } = useWorkspaceChannels();
  const alerts = useUnreadNotifications();
  useTabUnread(channels?.findTools ? alerts : 0);
  const isAdmin = useCan('edit-settings');
  // Until the channel state loads (or if it cannot), the sections assume WhatsApp, the no-row default.
  const { isOpen } = useAreaAccess();
  const sections = openSections(buildSections(channels?.enabled, { allView: allViewInUse(channels), tasks: channels?.tasks === true, tickets: channels?.tickets === true, sales: channels?.salesReports === true, spend: channels?.spendReport === true }), isOpen);
  const current = sectionFor(pathname, sections);
  const addChannel = addChannelPrompt(channels, isAdmin);
  const groups = sidebarGroups(sections);
  const settings = sections.find((s) => s.id === 'settings')!;

  // On a short window the list scrolls: a faded edge shows there is more, and the open section is brought into view.
  const fade = useEdgeFade<HTMLElement>('y');
  const navRef = useRef<HTMLElement | null>(null);
  const setNav = useCallback((el: HTMLElement | null) => { navRef.current = el; return fade(el); }, [fade]);
  const currentId = current?.id;
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const show = () => {
      const link = nav.querySelector('[aria-current="page"]');
      if (!link) return;
      const [a, b] = [link.getBoundingClientRect(), nav.getBoundingClientRect()];
      // 28px: the height of the fade.
      if (a.top < b.top + 28) nav.scrollTop += a.top - b.top - 28;
      else if (a.bottom > b.bottom - 28) nav.scrollTop += a.bottom - b.bottom + 28;
    };
    show();
    // The list gets shorter when the rows below it load, or the window does.
    const sizes = new ResizeObserver(show);
    sizes.observe(nav);
    return () => sizes.disconnect();
  }, [currentId]);

  // Close the drawer when the route changes: the user opened it to navigate.
  useEffect(() => {
    onClose?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Lock body scroll and close on Escape while the drawer is open on phones.
  useEffect(() => {
    if (!open) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  return (
    <>
      {/* Phone backdrop: closes the drawer. */}
      <button
        type="button"
        aria-label={t('closeMenu')}
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        onClick={onClose}
        className={cn(
          'fixed inset-0 z-30 bg-black/30 backdrop-blur-[2px] transition-opacity duration-200 lg:hidden',
          open ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
        )}
      />

      <aside
        className={cn(
          'studio-sidebar material-chrome bg-sidebar text-sidebar-foreground fixed inset-y-0 start-0 z-40 flex h-full w-64 shrink-0 flex-col',
          compact && 'studio-sidebar-compact',
          'transition-transform duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] will-change-transform',
          open ? 'visible translate-x-0 shadow-2xl' : 'invisible -translate-x-full max-lg:rtl:translate-x-full',
          'lg:visible lg:static lg:z-0 lg:w-[232px] lg:translate-x-0 lg:shadow-none lg:transition-none'
        )}
        aria-label={t('primaryNav')}
        data-support-area="shell.sidebar"
        data-open={open}
      >
        <div className="flex h-16 shrink-0 items-center justify-between gap-2 px-5">
          {/* Full logo (dark text in light mode, light text in dark mode); the collapsed rail shows only the mark.
              Exported at exactly 1x/2x/3x of the shown size with a high-quality filter: letting the browser
              shrink a large image several times over (or re-encoding it) left the edges jagged. */}
          {/* eslint-disable @next/next/no-img-element -- fixed-size lossless srcset, no optimizer needed */}
          <Link href={sections[0].href} aria-label={t('title')} className="flex items-center rounded-lg focus-visible:outline-2 focus-visible:outline-primary">
            <img src="/brand/bodhinox-connect-light@2x.webp" srcSet={brandSrcSet('bodhinox-connect-light')} alt="" width={139} height={44} data-brand-full className="h-11 w-auto dark:hidden" />
            <img src="/brand/bodhinox-connect-dark@2x.webp" srcSet={brandSrcSet('bodhinox-connect-dark')} alt="" width={139} height={44} data-brand-full className="hidden h-11 w-auto dark:block" />
            <img src="/brand/bodhinox-mark@2x.webp" srcSet={brandSrcSet('bodhinox-mark')} alt="" width={36} height={36} data-brand-mark className="hidden size-9" />
          {/* eslint-enable @next/next/no-img-element */}
          </Link>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('closeMenu')}
            className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground flex h-9 w-9 items-center justify-center rounded-lg lg:hidden"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <nav ref={setNav} className="edge-fade-y relative flex-1 overflow-y-auto px-3 pb-3">
          <SlidingPill />
          {/* Group labels are direct <p> children of the nav: the icon rail hides them. */}
          {groups.map((group) => [
            group.labelKey && (
              <p key={`${group.labelKey}-label`} data-nav-group={group.labelKey}
                className="text-muted-foreground mt-4 mb-1 px-3 text-xs font-semibold tracking-[0.02em]">
                {t(group.labelKey)}
              </p>
            ),
            <ul key={group.labelKey ?? 'top'} className="flex flex-col gap-0.5">
              {group.sections.map((section) => (
                <SectionLink key={section.id} section={section} active={current?.id === section.id} compact={compact}
                  unread={section.unread ? unread[section.unread] : 0} attention={section.id === 'sales' && bookingAlerts > 0} />
              ))}
            </ul>,
          ])}
          {addChannel && (
            <RailTip label={t('addInstagram')} enabled={compact}>
            <Link
              href={CHANNELS_SETTINGS_PATH}
              title={compact ? undefined : t('addInstagram')}
              data-nav-add-channel={addChannel.channel}
              className="studio-sidebar-link text-muted-foreground hover:bg-sidebar-accent hover:text-foreground mt-4 flex min-h-10 items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150"
            >
              <Plus className="h-4 w-4" />
              <span className="flex-1">{t('addInstagram')}</span>
              {addChannel.upgrade && (
                <span data-nav-upgrade="" className="rounded-full bg-amber-500/12 px-1.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                  {t('upgrade')}
                </span>
              )}
            </Link>
            </RailTip>
          )}
        </nav>

        <div className="shrink-0 px-3 pb-3">
          <ul className="flex flex-col gap-0.5">
            {/* A channel that needs attention (a lost connection) shows as a dot on Settings, where it is fixed. */}
            <SectionLink section={settings} active={current?.id === 'settings'} unread={0} compact={compact}
              attention={(['whatsapp', 'instagram'] as const).some((c) => channels?.channels[c]?.enabled && channels.channels[c].state === 'attention')} />
            {/* Khaga Support, below Settings on every page: opens the help panel beside the sidebar. */}
            <li><SupportLauncher compact={compact} onOpen={onClose} /></li>
          </ul>
          {onToggleCompact && (
            <RailTip label={t('expandSidebar')} enabled={compact}>
            <button
              type="button"
              data-testid="sidebar-collapse"
              aria-expanded={!compact}
              onClick={onToggleCompact}
              title={compact ? undefined : t('collapseSidebar')}
              className="studio-sidebar-link text-muted-foreground hover:bg-sidebar-accent hover:text-foreground mt-0.5 hidden min-h-10 w-full items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150 lg:flex"
            >
              {compact ? <PanelLeftOpen className="h-4 w-4 rtl:-scale-x-100" /> : <PanelLeftClose className="h-4 w-4 rtl:-scale-x-100" />}
              <span className="flex-1 text-start">{compact ? t('expandSidebar') : t('collapseSidebar')}</span>
            </button>
            </RailTip>
          )}

        </div>
      </aside>
    </>
  );
}

/** One section row: icon, label and the unread dot (Inbox). */
function SectionLink({ section, active, unread, attention = false, compact = false }: { section: Section; active: boolean; unread: number; attention?: boolean; compact?: boolean }) {
  const t = useTranslations('Sidebar');
  const Icon = SECTION_ICONS[section.id];
  const label = t(section.labelKey);
  const plan = usePlan();
  const feature = featureForPath(section.href);
  const locked = feature !== null && !planAllows(plan, feature);
  return (
    <li>
      <RailTip label={unread > 0 && !active ? `${label} · ${unread > 99 ? '99+' : unread}` : label} enabled={compact}>
      <Link
        href={section.href}
        title={compact ? undefined : label}
        data-nav-section={section.id}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'studio-sidebar-link group flex min-h-11 items-center gap-3 rounded-lg px-3 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 lg:min-h-10',
          active
            ? 'bg-sidebar-accent text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.06),0_4px_14px_rgb(0_0_0/0.05)] dark:shadow-none'
            : 'text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground'
        )}
      >
        {section.id === 'ai'
          ? <KhagaIcon className={cn('-mx-1 h-6 w-6', active && 'text-primary')} />
          // The open section's icon is softly filled, like the selected tab on iPhone.
          : <Icon strokeWidth={1.75} className={cn('size-5', active && 'text-primary fill-primary/25')} />}
        <span className="flex-1">{label}</span>
        {locked && <UpgradePill />}
        {attention && (
          <span data-nav-attention="" role="img" aria-label={t('groups.needsAttention')} title={t('groups.needsAttention')}
            className="h-2 w-2 rounded-full bg-amber-500" />
        )}
        {/* Hidden while the inbox is open: the list itself shows what is unread. */}
        {unread > 0 && !active && (
          <span
            data-nav-unread={section.unread}
            aria-label={t('unreadConversations', { count: unread })}
            className="bg-primary text-primary-foreground flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-xs font-semibold tabular-nums"
          >
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </Link>
      </RailTip>
    </li>
  );
}
