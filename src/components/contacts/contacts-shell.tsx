'use client';

// The Contacts frame, laid out like the Inbox: a quiet left list of the contact views (All contacts,
// Segments, Lists, Tags, Custom fields, Companies), then the page. All contacts is itself list + detail
// (see app/(dashboard)/contacts/page.tsx); the other pages scroll in their own padded area.
// From lg the list is here and the header's tab row is hidden (section-tabs.tsx); below lg the tabs stay.
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Building2, ChevronsLeft, ChevronsRight, Hash, Layers, ListChecks, Phone, SlidersHorizontal, UsersRound, UserRound } from 'lucide-react';
import { cn } from '@/lib/utils';
import { callingPublicEnabled } from '@/lib/whatsapp/calling/flag';
import { useCan } from '@/hooks/use-can';
import { PreviewPill } from '@/components/preview/preview-kit';
import { ShopStatsSwitch } from '@/components/contacts/contact-shop-stats';
import { RailTip } from '@/components/ui/rail-tip';

// Folded or open, remembered in this browser like the Inbox's folder list.
const COLLAPSED_KEY = 'wacrm:contacts:rail-collapsed';
// The list's look, shared with the Ads page's list (ads-rail.tsx).
export const RAIL_SHEET = 'border-separator hidden h-full shrink-0 flex-col border-e bg-[color-mix(in_srgb,var(--foreground)_3%,var(--card))] lg:flex';
export const RAIL_TOGGLE = 'text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';

// Grey icons, text in the text colour; the open view has a blue icon on a soft grey pill,
// no boxes. The list sits on a sheet a step darker than the page beside it.
export const RAIL_ROW = 'flex h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 text-start text-[13px] text-foreground transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';
export const RAIL_ICON_ROW = 'text-primary inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50';

export function ContactsShell({ children, shopStats = false }: { children: ReactNode; shopStats?: boolean }) {
  const pathname = usePathname();
  const ts = useTranslations('Sidebar');
  const tc = useTranslations('P4Preview.sales.companies');
  const td = useTranslations('Contacts.duplicates');
  const canEditSettings = useCan('edit-settings');
  const people = pathname === '/contacts';
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored choice is known only in the browser
      setCollapsed(window.localStorage.getItem(COLLAPSED_KEY) === '1');
    } catch {
      // Storage blocked: the list stays open.
    }
  }, []);
  const collapse = (next: boolean) => {
    setCollapsed(next);
    try { window.localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0'); } catch { /* not remembered */ }
  };

  const items = [
    { href: '/contacts', label: ts('people'), icon: UserRound, match: (p: string) => p === '/contacts' || /^\/contacts\/[0-9a-f-]{20,}/.test(p) },
    { href: '/contacts/segments', label: ts('segments'), icon: Layers },
    { href: '/contacts/lists', label: ts('lists'), icon: ListChecks },
    { href: '/contacts/tags', label: ts('tags'), icon: Hash },
    { href: '/contacts/fields', label: ts('customFields'), icon: SlidersHorizontal },
    ...(callingPublicEnabled() ? [{ href: '/contacts/calls', label: ts('callHistory'), icon: Phone }] : []),
  ];
  const more = [
    { href: '/contacts/companies', label: tc('menu'), icon: Building2, preview: true },
    ...(canEditSettings ? [{ href: '/contacts/duplicates', label: td('findDuplicates'), icon: UsersRound }] : []),
  ];
  type Item = { href: string; label: string; icon: typeof UserRound; match?: (p: string) => boolean; preview?: boolean };
  const isActive = (item: Item) => (item.match ? item.match(pathname) : pathname === item.href || pathname.startsWith(`${item.href}/`));
  // Folded: each view stays one click away as its icon, the name in the tooltip.
  const iconRow = (item: Item) => {
    const active = isActive(item);
    return (
      <li key={item.href}>
        <RailTip label={item.label}>
          <Link
            href={item.href}
            aria-label={item.label}
            aria-current={active ? 'page' : undefined}
            className={cn(RAIL_ICON_ROW, active ? 'bg-foreground/[0.08] dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.05]')}
          >
            <item.icon className={cn('size-4', active ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
          </Link>
        </RailTip>
      </li>
    );
  };
  const row = (item: Item) => {
    const active = isActive(item);
    return (
      <li key={item.href}>
        <Link
          href={item.href}
          aria-current={active ? 'page' : undefined}
          className={cn(RAIL_ROW, item.preview && 'gap-1.5', active ? 'bg-foreground/[0.08] font-medium dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06]')}
        >
          <item.icon className={cn('size-4 shrink-0', active ? 'text-primary' : 'text-muted-foreground')} aria-hidden />
          <span className="truncate">{item.label}</span>
          {item.preview && <PreviewPill className="ms-auto bg-foreground/[0.06] px-1.5 text-muted-foreground dark:text-muted-foreground" />}
        </Link>
      </li>
    );
  };

  return (
    <ShopStatsSwitch.Provider value={shopStats}>
    <div className="studio-fill bg-card flex min-h-0 min-w-0 flex-1" data-testid="contacts-shell">
      {collapsed ? (
        <nav aria-label={ts('contacts')} data-contacts-rail="collapsed" className={cn(RAIL_SHEET, 'w-11 items-center py-2')}>
          <ul className="flex w-full flex-col items-center gap-1">{items.map(iconRow)}</ul>
          {more.length > 0 && <ul className="border-separator mt-2 flex w-full flex-col items-center gap-1 border-t pt-2">{more.map(iconRow)}</ul>}
          <div className="min-h-0 flex-1" />
          <RailTip label={ts('expandSidebar')}>
            <button type="button" onClick={() => collapse(false)} aria-label={ts('expandSidebar')} className={RAIL_TOGGLE}>
              <ChevronsRight className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
          </RailTip>
        </nav>
      ) : (
        <nav aria-label={ts('contacts')} data-contacts-rail className={cn(RAIL_SHEET, 'w-[200px]')}>
          <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
            <ul className="space-y-px">{items.map(row)}</ul>
            {more.length > 0 && (
              <>
                <p aria-hidden className="text-muted-foreground mt-4 px-2 pb-1 text-xs font-semibold">{ts('more')}</p>
                <ul className="space-y-px">{more.map(row)}</ul>
              </>
            )}
          </div>
          <div className="border-separator flex shrink-0 justify-end border-t px-2 py-1.5">
            <button type="button" onClick={() => collapse(true)} aria-label={ts('collapseSidebar')} title={ts('collapseSidebar')} className={RAIL_TOGGLE}>
              <ChevronsLeft className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
          </div>
        </nav>
      )}
      {people ? (
        <div className="flex min-h-0 min-w-0 flex-1">{children}</div>
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      )}
    </div>
    </ShopStatsSwitch.Provider>
  );
}
