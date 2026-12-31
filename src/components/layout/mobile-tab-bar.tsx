'use client';

/**
 * The tab bar at the bottom of the screen on phones and tablets (below lg), as in an iPhone app: a
 * floating Liquid Glass capsule with the places used most, and More for every other section (it opens
 * the sidebar as a sheet). The glass and the motion live in mobile.css.
 */

import type { MouseEvent } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Ellipsis, House, MessageCircle, Send, UsersRound, Zap, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { buildSections, openSections, sectionFor, type SectionId } from '@/components/layout/sections';
import { useAreaAccess } from '@/hooks/use-area';
import { showBars } from '@/hooks/use-tuck-bars';
import { useTotalUnread } from '@/hooks/use-total-unread';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { allViewInUse } from '@/lib/inbox/inbox-scope';
import { cn } from '@/lib/utils';

const ICONS: Partial<Record<SectionId, LucideIcon>> = { home: House, inbox: MessageCircle, contacts: UsersRound, campaigns: Send, automation: Zap };
/** Campaigns needs WhatsApp; without it Automation takes the place. */
const PLACES: SectionId[] = ['home', 'inbox', 'contacts', 'campaigns', 'automation'];

const ITEM = 'mobile-tab relative z-1 flex h-full w-full min-w-0 flex-col items-center justify-center gap-0.5 rounded-full text-[11px] leading-[14px] font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50';

export function MobileTabBar({ menuOpen, onOpenMenu }: { menuOpen: boolean; onOpenMenu: () => void }) {
  const t = useTranslations('Sidebar');
  const tHeader = useTranslations('Header');
  const pathname = usePathname();
  const unread = useTotalUnread();
  const { data: channels } = useWorkspaceChannels();
  const { isOpen } = useAreaAccess();
  const sections = openSections(buildSections(channels?.enabled, { allView: allViewInUse(channels), tasks: channels?.tasks === true, sales: channels?.salesReports === true, spend: channels?.spendReport === true }), isOpen);
  const tabs = PLACES.flatMap((id) => sections.filter((s) => s.id === id)).slice(0, 4);
  const open = tabs.findIndex((s) => s.id === sectionFor(pathname, sections)?.id);
  // Everything that has no tab of its own lives under More.
  const selected = menuOpen || open < 0 ? tabs.length : open;
  const tint = (index: number) => (index === selected ? 'text-(--ios-blue)' : 'text-foreground');

  // Shrunk to one circle while the reader scrolls down (useTuckBars): a press opens the bar again and goes nowhere.
  const openShrunk = (event: MouseEvent) => {
    if (!document.querySelector('.studio-shell[data-tucked]')) return;
    event.preventDefault();
    event.stopPropagation();
    showBars();
  };

  return (
    <nav onClickCapture={openShrunk} aria-label={t('primaryNav')} data-testid="mobile-tab-bar" className="mobile-tab-bar glass lg:hidden">
      <span aria-hidden className="absolute inset-1">
        <span className="mobile-tab-lozenge" style={{ width: `${100 / (tabs.length + 1)}%`, insetInlineStart: `${(100 / (tabs.length + 1)) * selected}%` }} />
      </span>
      <ul className="flex h-full">
        {tabs.map((section, index) => {
          const Icon = ICONS[section.id] ?? House;
          const count = section.unread ? unread[section.unread] : 0;
          return (
            <li key={section.id} data-selected={index === selected || undefined} className="min-w-0 flex-1">
              <Link href={section.href} aria-current={index === open ? 'page' : undefined} className={cn(ITEM, tint(index))}>
                <span className="relative">
                  <Icon aria-hidden strokeWidth={1.9} className={cn('size-6', index === selected && 'fill-current')} />
                  {count > 0 && (
                    <span aria-label={t('unreadConversations', { count })} className="absolute -top-1 start-3.5 flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-(--ios-red) px-1 text-[11px] font-semibold text-white tabular-nums">
                      {count > 99 ? '99+' : count}
                    </span>
                  )}
                </span>
                <span className="mobile-tab-name sr-only">{t(section.labelKey)}</span>
              </Link>
            </li>
          );
        })}
        <li data-selected={selected === tabs.length || undefined} className="min-w-0 flex-1">
          <button type="button" aria-label={tHeader('openMenu')} aria-expanded={menuOpen} onClick={onOpenMenu} className={cn(ITEM, tint(tabs.length))}>
            <Ellipsis aria-hidden strokeWidth={2.4} className="size-6" />
            <span className="mobile-tab-name sr-only">{t('more')}</span>
          </button>
        </li>
      </ul>
    </nav>
  );
}
