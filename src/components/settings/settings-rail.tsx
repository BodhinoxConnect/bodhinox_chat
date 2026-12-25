'use client';

// The Settings sections. From lg they are the same side list as Contacts and Ads (contacts-shell.tsx): search on top,
// group names in plain words, grey icons with blue only for the open section, 200px open or folded to 44px and
// remembered in this browser. Below lg they are the iPhone's Settings list (SettingsList, styled in mobile.css).

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronRight, ChevronsLeft, ChevronsRight, Search, type LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { RAIL_ICON_ROW, RAIL_ROW, RAIL_SHEET, RAIL_TOGGLE } from '@/components/contacts/contacts-shell';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { RailTip } from '@/components/ui/rail-tip';
import { useAuth } from '@/hooks/use-auth';
import {
  isRailSection,
  RAIL_GROUPS,
  SECTION_META,
  SECTION_TONE,
  type SectionMeta,
  type TileTone,
  type SettingsSection,
} from './settings-sections';

/**
 * A rail entry the page adds on its own (e.g. the admin-only Needs
 * review), shown after the group's built-in sections with a ready label.
 */
export interface RailExtraItem {
  id: string;
  label: string;
  group: SectionMeta['group'];
  icon: LucideIcon;
  /** The colour of its tile in the phone's list. */
  tone?: TileTone;
  /** A count shown at the row's end (e.g. sends that need review). */
  badge?: ReactNode;
}

interface SettingsRailProps {
  /** The open entry (a child section's parent, see railSection). */
  active: string;
  onSelect: (section: SettingsSection) => void;
  extraItems?: readonly RailExtraItem[];
  onSelectExtra?: (id: string) => void;
  /** Sections not shown, e.g. the tabs of a channel the workspace does not use (hiddenSections). */
  hidden?: ReadonlySet<SettingsSection>;
  /** Entries with unsaved changes, marked with a dot. */
  unsaved?: ReadonlySet<string>;
}

interface Entry {
  id: string;
  label: string;
  icon: LucideIcon;
  tone: TileTone;
  badge?: ReactNode;
  open: () => void;
}

/** The groups and their entries, shared by the side list and the phone's list. */
function useEntries({ onSelect, extraItems = [], onSelectExtra, hidden }: SettingsRailProps) {
  const t = useTranslations('Settings');
  return RAIL_GROUPS.map(({ group, sections }) => ({
    group,
    label: t(`groups.${group}`),
    entries: [
      ...sections.filter((s) => !hidden?.has(s) && isRailSection(s)).map((s): Entry => (
        { id: s, label: t(`sections.${s}`), icon: SECTION_META[s].icon, tone: SECTION_TONE[s], open: () => onSelect(s) })),
      ...extraItems.filter((item) => item.group === group).map((item): Entry => (
        { id: item.id, label: item.label, icon: item.icon, tone: item.tone ?? 'gray', badge: item.badge, open: () => onSelectExtra?.(item.id) })),
    ],
  })).filter((g) => g.entries.length > 0);
}

/** The signed-in person's picture, on the Your profile row. */
function Me({ className, fallbackClassName }: { className?: string; fallbackClassName?: string }) {
  const { profile } = useAuth();
  return (
    <Avatar className={className}>
      {profile?.avatar_url ? <AvatarImage src={profile.avatar_url} alt="" /> : null}
      <AvatarFallback className={cn('font-semibold text-white', profile ? 'bg-[var(--tile-blue)]' : 'animate-pulse bg-muted', fallbackClassName)}>
        {(profile?.full_name || profile?.email || '').trim().charAt(0).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

function RailPicture({ entry, active }: { entry: Entry; active: boolean }) {
  const colour = active ? 'text-primary' : 'text-muted-foreground';
  if (entry.id === 'profile') return <Me className="size-6" fallbackClassName="text-xs" />;
  // A channel keeps the shape of its logo, in the list's own grey or blue.
  if (entry.id === 'whatsapp' || entry.id === 'instagram')
    return <ChannelGlyph channel={entry.id} className={cn('rounded-none bg-transparent bg-none [&_svg]:size-full', colour)} />;
  return <entry.icon aria-hidden className={cn('size-4 shrink-0', colour)} />;
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="ms-auto min-w-5 shrink-0 rounded-full bg-destructive px-1.5 text-center text-xs font-semibold tabular-nums text-white">{children}</span>;
}

function UnsavedDot({ className }: { className?: string }) {
  const t = useTranslations('Settings');
  return (
    <span className={cn('size-2 shrink-0 rounded-full bg-primary', className)} title={t('unsavedChanges')}>
      <span className="sr-only">{t('unsavedChanges')}</span>
    </span>
  );
}

const COLLAPSED_KEY = 'bodhinox.settings.rail-collapsed';

/** The side list, from lg. */
export function SettingsRail({ search, ...props }: SettingsRailProps & { search?: ReactNode }) {
  const { active, unsaved } = props;
  const t = useTranslations('Settings');
  const ts = useTranslations('Sidebar');
  const { profile } = useAuth();
  const groups = useEntries(props);
  const navRef = useRef<HTMLElement>(null);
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
  const rows = groups.reduce((n, g) => n + g.entries.length, 0);
  // A link can open a section far down the list: bring its row into view, moving only the list.
  // Again when rows arrive late (plan, role, name): the ones above push the open one out of view.
  useEffect(() => {
    const row = navRef.current?.querySelector<HTMLElement>('[aria-current="page"]');
    const box = row?.closest<HTMLElement>('.slim-scroll');
    if (!row || !box) return;
    const r = row.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top) box.scrollTop -= b.top + 32 - r.top;
    else if (r.bottom > b.bottom) box.scrollTop += r.bottom - b.bottom + 16;
  }, [active, collapsed, rows, profile?.full_name]);

  if (collapsed) return (
    <nav ref={navRef} aria-label={t('sectionsNav')} data-settings-rail="collapsed" className={cn(RAIL_SHEET, 'w-11 items-center py-2')}>
      {search ? (
        <RailTip label={t('searchSettings')}>
          <button type="button" aria-label={t('searchSettings')} className={cn(RAIL_ICON_ROW, 'mb-1 shrink-0 hover:bg-foreground/[0.05]')}
            onClick={() => {
              collapse(false);
              window.setTimeout(() => navRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus(), 50);
            }}>
            <Search aria-hidden className="size-4 text-muted-foreground" />
          </button>
        </RailTip>
      ) : null}
      <div className="slim-scroll flex min-h-0 w-full flex-1 flex-col items-center overflow-y-auto">
        {groups.map((g, i) => (
          <Fragment key={g.group}>
            {i > 0 && <span aria-hidden className="my-2 h-px w-5 shrink-0 bg-separator" />}
            <ul aria-label={g.label} className="flex w-full flex-col items-center gap-1">
              {g.entries.map((entry) => {
                const on = entry.id === active;
                return (
                  <li key={entry.id}>
                    <RailTip label={entry.label}>
                      <button type="button" onClick={entry.open} aria-current={on ? 'page' : undefined} aria-label={entry.label}
                        className={cn(RAIL_ICON_ROW, 'relative', on ? 'bg-foreground/[0.08] dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.05]')}>
                        <RailPicture entry={entry} active={on} />
                        {unsaved?.has(entry.id) ? <UnsavedDot className="absolute end-0.5 top-0.5" />
                          : entry.badge != null ? <span aria-hidden className="absolute end-0.5 top-0.5 size-2 rounded-full bg-destructive" /> : null}
                      </button>
                    </RailTip>
                  </li>
                );
              })}
            </ul>
          </Fragment>
        ))}
      </div>
      <RailTip label={ts('expandSidebar')}>
        <button type="button" onClick={() => collapse(false)} aria-label={ts('expandSidebar')} className={RAIL_TOGGLE}>
          <ChevronsRight className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </RailTip>
    </nav>
  );

  return (
    <nav ref={navRef} aria-label={t('sectionsNav')} data-settings-rail="" className={cn(RAIL_SHEET, 'w-[200px]')}>
      {search ? <div className="shrink-0 px-2 pt-3 pb-1">{search}</div> : null}
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2">
        {groups.map((g, i) => (
          <Fragment key={g.group}>
            {/* The first group is the person's own, under their name and picture. */}
            <p id={`settings-rail-${g.group}`} className={i > 0 ? 'mt-4 px-2 pb-1 text-xs font-semibold text-muted-foreground' : 'sr-only'}>{g.label}</p>
            <ul aria-labelledby={`settings-rail-${g.group}`} className="space-y-px">
              {g.entries.map((entry) => {
                const on = entry.id === active;
                const name = entry.id === 'profile' ? profile?.full_name : null;
                return (
                  <li key={entry.id}>
                    <button type="button" onClick={entry.open} aria-current={on ? 'page' : undefined}
                      className={cn(RAIL_ROW, name ? 'h-11' : 'h-auto min-h-8 py-1', on ? 'bg-foreground/[0.08] font-medium dark:bg-foreground/[0.12]' : 'hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06]')}>
                      <RailPicture entry={entry} active={on} />
                      {name ? (
                        <span className="min-w-0 flex-1 leading-tight">
                          <span className="block truncate font-medium">{name}</span>
                          <span className="block truncate text-xs font-normal text-muted-foreground">{entry.label}</span>
                        </span>
                      ) : (
                        // A long name goes on to a second line instead of being cut off.
                        <span className="min-w-0 flex-1 break-words">{entry.label}</span>
                      )}
                      {unsaved?.has(entry.id) ? <UnsavedDot /> : null}
                      {entry.badge != null ? <Badge>{entry.badge}</Badge> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
          </Fragment>
        ))}
      </div>
      <div className="flex shrink-0 justify-end px-2 py-1.5">
        <button type="button" onClick={() => collapse(true)} aria-label={ts('collapseSidebar')} title={ts('collapseSidebar')} className={RAIL_TOGGLE}>
          <ChevronsLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </div>
    </nav>
  );
}

/** The phone's and tablet's list: white cards of rows with a chevron, as in the iPhone's Settings. */
export function SettingsList(props: SettingsRailProps) {
  const t = useTranslations('Settings');
  const { profile } = useAuth();
  const groups = useEntries(props);
  return (
    <nav aria-label={t('sectionsNav')} className="flex flex-col gap-6">
      {groups.map((g) => (
        <div key={g.group} role="group" aria-label={g.label} className="settings-group flex flex-col">
          {g.entries.map((entry) => (
            <button key={entry.id} type="button" onClick={entry.open}
              className="flex w-full items-center gap-2 text-start text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
              {entry.id === 'profile' ? (
                // The account row at the top, like the Apple Account row.
                <>
                  <Me className="size-15" fallbackClassName="text-2xl" />
                  <span className="min-w-0 flex-1">
                    {profile?.full_name ? <span className="block truncate text-xl font-semibold">{profile.full_name}</span> : null}
                    <span className={cn('block truncate', profile?.full_name && 'text-xs text-muted-foreground')}>{entry.label}</span>
                  </span>
                </>
              ) : (
                <>
                  {entry.id === 'whatsapp' || entry.id === 'instagram'
                    ? <span aria-hidden className="grid size-5 shrink-0 place-items-center"><ChannelGlyph channel={entry.id} /></span>
                    : <entry.icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />}
                  <span className="min-w-0 flex-1">{entry.label}</span>
                </>
              )}
              {props.unsaved?.has(entry.id) ? <UnsavedDot /> : null}
              {entry.badge != null ? <Badge>{entry.badge}</Badge> : null}
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60 rtl:-scale-x-100" />
            </button>
          ))}
        </div>
      ))}
    </nav>
  );
}
