'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { LucideIcon } from 'lucide-react';

import { cn } from '@/lib/utils';
import { useEdgeFade } from '@/components/ui/use-edge-fade';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { useAuth } from '@/hooks/use-auth';
import { SettingsTile } from './settings-tile';
import {
  isRailSection,
  railSection,
  RAIL_GROUPS,
  SECTION_META,
  SECTION_TONE,
  SETTINGS_SECTIONS,
  type SectionMeta,
  type TileTone,
  type SettingsSection,
} from './settings-sections';

/**
 * A rail entry the page adds on its own (e.g. the admin-only AI assistant
 * section), shown after the group's built-in sections with a ready label.
 */
export interface RailExtraItem {
  id: string;
  label: string;
  group: SectionMeta['group'];
  /** Its macOS-style icon tile. */
  icon?: LucideIcon;
  tone?: TileTone;
  /** A count shown at the row's end (e.g. sends that need review). */
  badge?: ReactNode;
}

// Width at/above which the rail is a vertical column (already in view, so
// no auto-scroll needed). Mirrors the Tailwind `lg:` breakpoint that
// drives the row→column switch in the markup below — keep the two in sync.
const RAIL_DESKTOP_MIN_PX = 1024;

// macOS System Settings (27 Golden Gate): every entry is its small coloured icon tile and its name; the chosen one is
// filled with the accent colour. On a phone the entries are pills in a strip that scrolls sideways.
const linkClass = (isActive: boolean) =>
  cn(
    'group/rail flex min-h-9 pointer-coarse:min-h-11 shrink-0 items-center gap-2 rounded-full border py-1 ps-1.5 pe-3 text-start text-sm whitespace-nowrap transition-colors duration-150',
    'lg:min-h-8 lg:w-full lg:gap-2 lg:rounded-[8px] lg:border-0 lg:px-1.5',
    // An inset ring: the rail scrolls, so an outer outline would be cut off at its edges.
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50',
    isActive
      ? 'border-transparent bg-primary font-medium text-primary-foreground focus-visible:ring-primary-foreground/70'
      : 'border-border bg-grouped-surface text-foreground hover:bg-foreground/[0.06] lg:bg-transparent',
  );

/** A rail entry's icon: the channel's own logo, or the section's coloured tile. */
function RailIcon({ section }: { section: SettingsSection }) {
  if (section === 'whatsapp' || section === 'instagram') {
    return <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-[5px] bg-white shadow-[inset_0_0_0_0.5px_rgb(0_0_0/0.12)] [&_svg]:size-3.5"><ChannelGlyph channel={section} /></span>;
  }
  return <SettingsTile icon={SECTION_META[section].icon} tone={SECTION_TONE[section]} />;
}

/**
 * The settings left rail — grouped, vertical on desktop and a
 * horizontal scroller on narrow screens (mirrors the mockup's ≤920px
 * behaviour). The active item auto-scrolls into view when the rail is
 * horizontal so a deep-linked section is never off-screen.
 */
export function SettingsRail({
  active,
  onSelect,
  hints,
  extraItems = [],
  onSelectExtra,
  hidden,
  unsaved,
}: {
  active: SettingsSection | string;
  onSelect: (section: SettingsSection) => void;
  hints?: Partial<Record<SettingsSection, ReactNode>>;
  extraItems?: readonly RailExtraItem[];
  onSelectExtra?: (id: string) => void;
  /** Sections not shown, e.g. the tabs of a channel the workspace does not use (hiddenSections). */
  hidden?: ReadonlySet<SettingsSection>;
  /** Sections with unsaved changes; the rail marks them with a dot. */
  unsaved?: ReadonlySet<string>;
}) {
  const t = useTranslations('Settings');
  const { profile } = useAuth();
  const activeRef = useRef<HTMLButtonElement>(null);
  const fadeRef = useEdgeFade<HTMLElement>();
  const headingId = useId();

  // Keep the active entry in view: in the phone strip, and on desktop inside the sidebar's own scroll area (moving only
  // that area, never the page).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia(`(min-width: ${RAIL_DESKTOP_MIN_PX}px)`).matches) {
      const row = activeRef.current;
      const box = row?.closest<HTMLElement>('.settings-scroll');
      if (!row || !box) return;
      const r = row.getBoundingClientRect();
      const b = box.getBoundingClientRect();
      if (r.top < b.top + 48) box.scrollTop -= b.top + 48 - r.top;
      else if (r.bottom > b.bottom - 16) box.scrollTop += r.bottom - b.bottom + 16;
      return;
    }
    activeRef.current?.scrollIntoView({
      inline: 'center',
      block: 'nearest',
      behavior: 'smooth',
    });
  }, [active]);

  return (
    <nav
      ref={fadeRef}
      aria-label={t('sectionsNav')}
      className={cn(
        'edge-fade-x flex gap-1.5 overflow-x-auto pb-1 max-lg:[scrollbar-width:none] max-lg:[&::-webkit-scrollbar]:hidden',
        'lg:flex-col lg:gap-0 lg:overflow-visible lg:pb-0',
      )}
    >
      {RAIL_GROUPS.map(({ group, sections }) => {
        // A section shown inside another (Payments inside Integrations) has no entry of its own.
        const items = sections.filter((s) => !hidden?.has(s) && isRailSection(s));
        const activeEntry = (SETTINGS_SECTIONS as readonly string[]).includes(active)
          ? railSection(active as SettingsSection)
          : active;
        return (
          <div
            key={group}
            role="group"
            aria-labelledby={`${headingId}-${group}`}
            className="flex shrink-0 gap-1.5 lg:flex-col lg:gap-px lg:not-first:mt-4"
          >
            {/* macOS separates groups by space alone; the name stays for screen readers. */}
            <div id={`${headingId}-${group}`} className="sr-only">{t(`groups.${group}`)}</div>
            {items.map((s) => {
              const isActive = s === activeEntry;
              const isUnsaved = unsaved?.has(s) ?? false;
              return (
                <button
                  key={s}
                  ref={isActive ? activeRef : undefined}
                  type="button"
                  onClick={() => onSelect(s)}
                  aria-current={isActive ? 'page' : undefined}
                  className={cn(linkClass(isActive), s === 'profile' && 'lg:mb-3 lg:py-1.5')}
                >
                  {s === 'profile' ? (
                    // The account row at the top of the sidebar, like the Apple Account row.
                    <>
                      <Avatar className="size-6 lg:size-10">
                        {profile?.avatar_url ? <AvatarImage src={profile.avatar_url} alt="" /> : null}
                        <AvatarFallback className={cn('text-xs font-semibold text-white lg:text-base', profile ? 'bg-[var(--tile-blue)]' : 'animate-pulse bg-muted')}>
                          {(profile?.full_name || profile?.email || '').trim().charAt(0).toUpperCase()}
                        </AvatarFallback>
                      </Avatar>
                      <span className="min-w-0 flex-1">
                        {profile?.full_name ? <span className="hidden truncate font-semibold lg:block">{profile.full_name}</span> : null}
                        <span className={cn('block truncate', profile?.full_name && 'lg:text-xs', profile?.full_name && (isActive ? 'lg:text-primary-foreground/85' : 'lg:text-muted-foreground'))}>{t(`sections.${s}`)}</span>
                      </span>
                    </>
                  ) : (
                    <>
                      <RailIcon section={s} />
                      <span className="flex-1">{t(`sections.${s}`)}</span>
                    </>
                  )}
                  {isUnsaved ? (
                    <span className={cn('size-2 shrink-0 rounded-full', isActive ? 'bg-primary-foreground' : 'bg-primary')} title={t('unsavedChanges')}>
                      <span className="sr-only">{t('unsavedChanges')}</span>
                    </span>
                  ) : null}
                  {hints?.[s] != null ? (
                    <span
                      className={cn(
                        'hidden items-center gap-1.5 text-xs lg:inline-flex',
                        isActive ? 'text-primary-foreground/85' : 'text-muted-foreground',
                      )}
                    >
                      {hints[s]}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {extraItems
              .filter((item) => item.group === group)
              .map((item) => {
                const isActive = item.id === active;
                return (
                  <button
                    key={item.id}
                    ref={isActive ? activeRef : undefined}
                    type="button"
                    onClick={() => onSelectExtra?.(item.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={linkClass(isActive)}
                  >
                    {item.icon ? <SettingsTile icon={item.icon} tone={item.tone ?? 'gray'} /> : null}
                    <span className="flex-1">{item.label}</span>
                    {item.badge != null ? (
                      <span className={cn('min-w-5 shrink-0 rounded-full bg-destructive px-1.5 text-center text-xs font-semibold tabular-nums text-white', isActive && 'ring-2 ring-primary-foreground')}>
                        {item.badge}
                      </span>
                    ) : null}
                  </button>
                );
              })}
          </div>
        );
      })}
    </nav>
  );
}
