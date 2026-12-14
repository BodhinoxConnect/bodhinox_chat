'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';
import { useEdgeFade } from '@/components/ui/use-edge-fade';
import {
  isRailSection,
  railSection,
  RAIL_GROUPS,
  SETTINGS_SECTIONS,
  type SectionMeta,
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
  /** A count shown at the row's end (e.g. sends that need review). */
  badge?: ReactNode;
}

// Width at/above which the rail is a vertical column (already in view, so
// no auto-scroll needed). Mirrors the Tailwind `lg:` breakpoint that
// drives the row→column switch in the markup below — keep the two in sync.
const RAIL_DESKTOP_MIN_PX = 1024;

// One look for every rail entry, ManyChat's way: plain text, no icon. A quiet row on desktop, a soft
// pill in the horizontal scroller; the active one is in accent text (ManyChat's green, our blue).
const linkClass = (isActive: boolean) =>
  cn(
    'flex min-h-[34px] pointer-coarse:min-h-11 shrink-0 items-center gap-2.5 rounded-full border px-3 py-1.5 text-left text-sm whitespace-nowrap transition-colors duration-150',
    'lg:w-full lg:rounded-lg lg:border-0 lg:px-2.5',
    // An inset ring: the rail scrolls, so an outer outline would be cut off at its edges.
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50',
    isActive
      ? 'border-transparent bg-muted font-medium text-[color-mix(in_srgb,var(--primary)_80%,black)] dark:text-primary lg:bg-transparent'
      : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
  );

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
  const activeRef = useRef<HTMLButtonElement>(null);
  const fadeRef = useEdgeFade<HTMLElement>();
  const headingId = useId();

  // Keep the active entry in view: a chip in the strip on a phone, a row of the column on desktop
  // (the column is taller than a laptop screen and scrolls on its own, so scroll only that).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.matchMedia(`(min-width: ${RAIL_DESKTOP_MIN_PX}px)`).matches) {
      const row = activeRef.current;
      const nav = row?.closest('nav');
      if (!row || !nav) return;
      const r = row.getBoundingClientRect();
      const n = nav.getBoundingClientRect();
      if (r.bottom > n.bottom) nav.scrollTop += r.bottom - n.bottom + 8;
      else if (r.top < n.top) nav.scrollTop -= n.top - r.top + 8;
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
        'edge-fade-x flex gap-1 overflow-x-auto pb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden lg:[scrollbar-width:thin]',
        'border-b border-border',
        'lg:max-h-[calc(100dvh-8rem)] lg:flex-col lg:overflow-y-auto lg:border-b-0 lg:pb-4',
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
            className="flex shrink-0 gap-1 lg:flex-col lg:gap-0.5 lg:not-first:mt-5"
          >
            <div id={`${headingId}-${group}`} className="hidden px-2.5 pb-1 text-sm font-semibold text-foreground lg:block">{t(`groups.${group}`)}</div>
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
                  className={linkClass(isActive)}
                >
                  <span className="flex-1">{t(`sections.${s}`)}</span>
                  {isUnsaved ? (
                    <span className="size-2 shrink-0 rounded-full bg-primary" title={t('unsavedChanges')}>
                      <span className="sr-only">{t('unsavedChanges')}</span>
                    </span>
                  ) : null}
                  {hints?.[s] != null ? (
                    <span
                      className={cn(
                        'hidden items-center gap-1.5 text-xs lg:inline-flex',
                        'text-muted-foreground',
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
                    <span className="flex-1">{item.label}</span>
                    {item.badge != null ? (
                      <span className="min-w-5 shrink-0 rounded-full bg-destructive px-1.5 text-center text-xs font-semibold tabular-nums text-white">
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
