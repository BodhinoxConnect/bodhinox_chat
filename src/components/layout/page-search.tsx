'use client';
// The one global search (Ctrl/Cmd+K): pages (client side, from the nav
// model), then contacts, orders, products and bookings from GET /api/search
// (debounced, stale requests cancelled), then "Create new" shortcuts. Arrow
// keys move across every group; Enter in the box opens the first result.

import { useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useFormatter } from '@/lib/format/use-formatter';
import { ArrowUpRight, CalendarDays, LayoutGrid, Package, Plus, Search, ShoppingBag, User, type LucideIcon } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { useInstagramPostsVisible } from '@/components/instagram/use-instagram-accounts';
import { atLeast } from '@/lib/auth/member-access';
import { areaOfPage } from '@/lib/auth/page-areas';
import { cn } from '@/lib/utils';
import { Bdi } from '@/components/ui/bdi';
import type { GlobalSearchItem, GlobalSearchResult } from '@/lib/search/global';
import { useRemoteSearch } from '@/lib/search/use-remote-search';
import { UpgradePill } from '@/components/ui/upgrade-badge';
import { planAllows, usePlan } from '@/lib/billing/client';
import { allViewInUse } from '@/lib/inbox/inbox-scope';
import { filterPages, type NavPage } from './page-search-navigation';
import { featureForPath } from './sections';
import { useSupport } from '@/components/support/support-store';

/** Shortest term the server is asked about (GET /api/search returns nothing below it). */
export const SERVER_SEARCH_MIN_LENGTH = 2;
export const RECORD_GROUPS = ['contacts', 'orders', 'products', 'bookings'] as const;

/**
 * "Create new" entries. None of these pages opens its create form from the
 * URL yet, so each links to the page whose "New" button creates the record
 * (broadcasts have their own /broadcasts/new page).
 */
export const CREATE_ENTRIES = [
  { key: 'contact', href: '/contacts' },
  { key: 'order', href: '/commerce/orders' },
  { key: 'product', href: '/commerce/catalogue' },
  { key: 'booking', href: '/appointments' },
  { key: 'broadcast', href: '/broadcasts/new' },
] as const;

/** The create entries whose label matches the query; all of them for an empty query. */
export function filterCreateEntries(query: string, label: (key: string) => string) {
  const search = query.trim().toLocaleLowerCase();
  return CREATE_ENTRIES.filter((entry) => label(entry.key).toLocaleLowerCase().includes(search));
}

/** The /api/search URL for a query, or null when it is too short to ask. */
export function globalSearchUrl(query: string): string | null {
  const q = query.trim();
  return q.length >= SERVER_SEARCH_MIN_LENGTH ? `/api/search?q=${encodeURIComponent(q)}` : null;
}

// Spotlight-style rows: a coloured icon tile, the name (and its detail), an arrow that shows on the row in focus.
const rowClass =
  'group/row hover:bg-muted/70 focus-visible:bg-primary/10 flex min-h-11 items-center gap-3 rounded-[10px] px-2.5 py-1.5 text-[13px] transition-colors duration-100 focus-visible:outline-none';
const rowArrow = 'text-muted-foreground size-3.5 rtl:-scale-x-100 shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100';

const GROUP_TILE: Record<'pages' | (typeof RECORD_GROUPS)[number] | 'create', { icon: LucideIcon; tone: string }> = {
  pages: { icon: LayoutGrid, tone: 'bg-muted text-muted-foreground' },
  contacts: { icon: User, tone: 'bg-blue-500/12 text-blue-600 dark:text-blue-400' },
  orders: { icon: ShoppingBag, tone: 'bg-orange-500/12 text-orange-600 dark:text-orange-400' },
  products: { icon: Package, tone: 'bg-violet-500/12 text-violet-600 dark:text-violet-400' },
  bookings: { icon: CalendarDays, tone: 'bg-sky-500/12 text-sky-600 dark:text-sky-400' },
  create: { icon: Plus, tone: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400' },
};

function Tile({ kind }: { kind: keyof typeof GROUP_TILE }) {
  const { icon: Icon, tone } = GROUP_TILE[kind];
  return (
    <span aria-hidden className={cn('grid size-7 shrink-0 place-items-center rounded-lg', tone)}>
      <Icon className="size-3.5" />
    </span>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li>
      <p className="text-muted-foreground px-2.5 pt-3 pb-1 text-xs font-semibold">{label}</p>
      <ul className="space-y-px">{children}</ul>
    </li>
  );
}

/** `hideTrigger`: "mobile" on phones where the page has its own search box (the inbox, the Automation lists),
 *  "desktop" where its bar needs the room (the flow editor); Cmd/Ctrl+K still opens this one. */
export function PageSearch({ hideTrigger = false }: { hideTrigger?: boolean | 'desktop' | 'mobile' } = {}) {
  const t = useTranslations('PageSearch');
  const plan = usePlan();
  const locked = (href: string) => {
    const feature = featureForPath(href);
    return feature !== null && !planAllows(plan, feature);
  };
  const nav = useTranslations('Sidebar');
  const format = useFormatter();
  const pathname = usePathname();
  const { isOpen, roleFor } = useAreaAccess();
  const { data: channels } = useWorkspaceChannels();
  const postsVisible = useInstagramPostsVisible();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLUListElement>(null);
  // Channel pages carry their channel's name ("Instagram · Inbox"), so two inboxes stay distinguishable.
  const groupLabel = (group: NavPage['group']) => (group === 'workspace' ? '' : nav(`groups.${group}`));
  // The Support page is listed only while Khaga Support is on for this workspace.
  const supportOn = useSupport().enabled === true;
  const pages = filterPages(query, (key) => nav(key), channels?.enabled, groupLabel, { allView: allViewInUse(channels), tasks: channels?.tasks === true, tickets: channels?.tickets === true, sales: channels?.salesReports === true, spend: channels?.spendReport === true, posts: postsVisible }).filter((p) => (supportOn || p.href !== '/support') && isOpen(p.href));
  const server = useRemoteSearch<GlobalSearchResult>(open ? globalSearchUrl(query) : null, 250);
  const records = RECORD_GROUPS.filter((group) => server.data?.[group].length);
  const creates = filterCreateEntries(query, (key) => t(`create.${key}`)).filter((entry) => isOpen(entry.href) && atLeast(roleFor(areaOfPage(entry.href)), 'agent'));
  const nothing = pages.length === 0 && records.length === 0 && creates.length === 0 && !server.loading && !server.error;

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setQuery('');
        setOpen((current) => !current);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  function changeOpen(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) setQuery('');
  }

  const close = () => setOpen(false);
  const itemMeta = (group: (typeof RECORD_GROUPS)[number], item: GlobalSearchItem) => {
    if (!item.at) return item.subtitle;
    const when = format.dateTime(new Date(item.at), group === 'bookings' ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' });
    return item.subtitle ? `${item.subtitle} · ${when}` : when;
  };

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger
        className={cn(
          'border-border bg-muted/70 text-muted-foreground hover:bg-muted flex h-9 pointer-coarse:h-11 items-center gap-2 rounded-[10px] border px-3 text-xs transition-colors',
          hideTrigger === 'desktop' ? 'lg:hidden' : hideTrigger === 'mobile' ? 'max-lg:hidden' : hideTrigger && 'hidden'
        )}
        aria-label={t('trigger')}
      >
        <Search className="size-3.5" />
        <span className="header-word hidden 2xl:inline">{t('trigger')}</span>
        <kbd className="header-word border-border ms-5 hidden rounded border px-1.5 py-0.5 text-xs font-medium 2xl:inline">
          ⌘ / Ctrl K
        </kbd>
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="top-[14vh] translate-y-0 gap-0 overflow-hidden rounded-[20px] p-0 sm:max-w-xl" initialFocus={input}>
        <DialogTitle className="sr-only">{t('title')}</DialogTitle>
        <DialogDescription className="sr-only">{t('description')}</DialogDescription>
        {/* One large search field across the top, Spotlight style. */}
        <div className="border-border/70 flex items-center gap-3 border-b px-4">
          <Search className="text-muted-foreground size-5 shrink-0" aria-hidden />
          <Input
          ref={input}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('placeholder')}
          aria-label={t('trigger')}
          className="h-14 flex-1 rounded-none border-0 bg-transparent! px-0 text-[17px] shadow-none focus-visible:ring-0 md:text-[17px]"
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'Enter') {
              const first = results.current?.querySelector<HTMLAnchorElement>('a');
              if (first) {
                event.preventDefault();
                if (event.key === 'Enter') first.click();
                else first.focus();
              }
            }
          }}
          />
          <kbd className="text-muted-foreground border-border hidden shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold sm:inline">esc</kbd>
        </div>
        <ul
          ref={results}
          aria-label={t('results')}
          aria-busy={server.loading}
          className="max-h-[min(56dvh,420px)] overflow-y-auto px-2 pb-2 slim-scroll"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const links = Array.from(results.current?.querySelectorAll<HTMLAnchorElement>('a') ?? []);
            const current = links.indexOf(event.target as HTMLAnchorElement);
            if (current < 0) return;
            event.preventDefault();
            if (event.key === 'ArrowUp' && current === 0) input.current?.focus();
            else links[(current + (event.key === 'ArrowDown' ? 1 : -1)) % links.length]?.focus();
          }}
        >
          {pages.length > 0 && (
            <Group label={t('groups.pages')}>
              {pages.map((page) => (
                <li key={page.href}>
                  <Link href={page.href} aria-current={pathname === page.href ? 'page' : undefined} onClick={close} className={rowClass}>
                    <Tile kind="pages" />
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {nav(page.labelKey)}
                      {page.group !== 'workspace' && <span className="text-muted-foreground font-normal"> · {groupLabel(page.group)}</span>}
                      {locked(page.href) && <span className="ms-2"><UpgradePill /></span>}
                    </span>
                    <ArrowUpRight className={rowArrow} />
                  </Link>
                </li>
              ))}
            </Group>
          )}
          {records.map((group) => (
            <Group key={group} label={t(`groups.${group}`)}>
              {server.data![group].map((item) => (
                <li key={item.id}>
                  <Link href={item.href} onClick={close} className={rowClass}>
                    <Tile kind={group} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{item.title ? <Bdi>{item.title}</Bdi> : t('noName')}</span>
                      {itemMeta(group, item) && (
                        <span className="text-muted-foreground block truncate text-[11px]">{itemMeta(group, item)}</span>
                      )}
                    </span>
                    <ArrowUpRight className={rowArrow} />
                  </Link>
                </li>
              ))}
            </Group>
          ))}
          {server.loading && (
            <li role="status" aria-label={t('searching')} className="space-y-1 pt-3">
              {[0, 1, 2].map((n) => (
                <div key={n} className="flex min-h-11 items-center gap-3 px-2.5 motion-safe:animate-pulse">
                  <div className="bg-muted h-3 flex-1 rounded" />
                  <div className="bg-muted h-3 w-12 rounded" />
                </div>
              ))}
            </li>
          )}
          {server.error && (
            <li role="alert" className="text-muted-foreground flex min-h-11 items-center justify-between gap-3 px-3 pt-3 text-sm">
              <span>{t('error')}</span>
              <button type="button" onClick={server.retry} className="text-primary hover:bg-accent min-h-11 rounded-lg px-3 font-medium">
                {t('retry')}
              </button>
            </li>
          )}
          {creates.length > 0 && (
            <Group label={t('groups.create')}>
              {creates.map((entry) => (
                <li key={entry.key}>
                  <Link href={entry.href} onClick={close} className={rowClass}>
                    <Tile kind="create" />
                    <span className="min-w-0 flex-1 truncate font-medium">{t(`create.${entry.key}`)}</span>
                    <ArrowUpRight className={rowArrow} />
                  </Link>
                </li>
              ))}
            </Group>
          )}
          {nothing && (
            <li role="status" className="text-muted-foreground px-3 py-6 text-center text-sm">
              {t('empty')}
            </li>
          )}
        </ul>
        <div aria-hidden className="border-border/70 text-muted-foreground bg-muted/40 hidden items-center gap-4 border-t px-4 py-2 text-[11px] sm:flex">
          <span className="inline-flex items-center gap-1"><kbd className="bg-card border-border min-w-5 rounded border px-1 text-center font-semibold shadow-xs">↑</kbd><kbd className="bg-card border-border min-w-5 rounded border px-1 text-center font-semibold shadow-xs">↓</kbd></span>
          <span className="inline-flex items-center gap-1"><kbd className="bg-card border-border min-w-5 rounded border px-1 text-center font-semibold shadow-xs">↵</kbd></span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
