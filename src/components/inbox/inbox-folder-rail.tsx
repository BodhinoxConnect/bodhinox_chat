'use client';

// The inbox folder rail (ManyChat's left column, desktop xl+): the main folders,
// then labels, tags, saved views and the team, each a filter the list already has.
// Presentational only: the list builds the sections from its own state and counts.
import { Fragment, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  ChevronDown,
  ChevronsLeft,
  ChevronsRight,
  Ellipsis,
  Keyboard,
  LayoutList,
  Plus,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { RailTip } from '@/components/ui/rail-tip';
import type { PanelTone } from './panel-icon';

export interface RailItem {
  key: string;
  label: string;
  count?: number;
  /** A small blue dot beside the count (Unassigned with chats waiting). */
  dot?: boolean;
  /** Leading mark: a label or tag colour dot. */
  mark?: ReactNode;
  /** The folder's icon: leads the row, and is the whole button when the rail is folded. */
  icon?: LucideIcon;
  title?: string;
  selected: boolean;
  onPick?: () => void;
  /** A page of its own (Call history): the row is a link instead of a filter button. */
  href?: string;
  /** Offered on hover (a label or tag the member may delete); the caller confirms first. */
  onDelete?: () => void;
  /** The delete button's accessible name ("Delete label Urgent"). */
  deleteLabel?: string;
  /** In place of delete: a window with everything the member may do with it (a saved view, A03). */
  onOptions?: () => void;
  optionsLabel?: string;
  /** A small heading above this item and those after it with the same one (a folder of saved views). */
  group?: string;
}

export interface RailSection {
  key: string;
  /** Untitled sections (the main folders) always show; titled ones fold. */
  title?: string;
  /** Titled sections start folded until the member opens one; false starts it open. */
  defaultFolded?: boolean;
  /** The heading's icon; also the section's button on the folded rail. */
  icon?: LucideIcon;
  /** The heading icon's tile colour. */
  tone?: PanelTone;
  items: RailItem[];
  /** A "+" on the heading (create a label or tag); the section then shows even while empty. */
  add?: { label: string; onAdd: () => void };
}

const COLLAPSED_KEY = 'wacrm:inbox:folder-rail-collapsed';
const FOLDED_KEY = 'wacrm:inbox:folder-rail-folded';

/** Each titled section's fold, remembered in this browser: section key → folded. */
function useSectionFolds(): [
  Readonly<Record<string, boolean>>,
  (key: string, folded: boolean) => void,
] {
  const [folds, setFolds] = useState<Readonly<Record<string, boolean>>>({});
  useEffect(() => {
    try {
      const stored = JSON.parse(
        window.localStorage.getItem(FOLDED_KEY) ?? '{}'
      ) as unknown;
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const valid = Object.fromEntries(
          Object.entries(stored).filter(
            ([, value]) => typeof value === 'boolean'
          )
        );
        // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored folds are known only in the browser
        setFolds(valid as Record<string, boolean>);
      }
    } catch {
      // Storage blocked or unreadable: the defaults hold.
    }
  }, []);
  const set = (key: string, folded: boolean) => {
    const next = { ...folds, [key]: folded };
    setFolds(next);
    try {
      window.localStorage.setItem(FOLDED_KEY, JSON.stringify(next));
    } catch {
      // Not remembered; the fold still holds for this visit.
    }
  };
  return [folds, set];
}

/** Widths where the open rail still leaves the chat 480px (see useRailCollapsed). */
const ROOMY_FOR_OPEN_RAIL = '(min-width: 1280px) and (max-width: 1365px), (min-width: 1536px)';

/**
 * The rail's folded state, remembered in this browser. Without a stored choice it
 * starts open from 1280px, except from 1366px to 1535px where the contact panel
 * opens beside the chat too: there the open rail would squeeze the chat below
 * 480px, so it starts folded to icons. Narrower than 1280px it starts folded too.
 */
export function useRailCollapsed(): [boolean, (next: boolean) => void] {
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(COLLAPSED_KEY);
    } catch {
      // Storage blocked: the screen width decides.
    }
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the stored choice and screen are known only in the browser
    setCollapsed(
      stored === null
        ? !window.matchMedia(ROOMY_FOR_OPEN_RAIL).matches
        : stored === '1'
    );
  }, []);
  const set = (next: boolean) => {
    setCollapsed(next);
    try {
      window.localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
    } catch {
      // Not remembered; the choice still holds for this visit.
    }
  };
  return [collapsed, set];
}

export function InboxFolderRail({
  sections,
  collapsed,
  onCollapsedChange,
  label,
  collapseLabel,
  expandLabel,
  arrange,
  shortcuts,
}: {
  sections: readonly RailSection[];
  collapsed: boolean;
  onCollapsedChange: (next: boolean) => void;
  label: string;
  collapseLabel: string;
  expandLabel: string;
  /** A03: opens "Arrange inbox"; the button sits beside the one that folds the rail. */
  arrange?: { label: string; onOpen: () => void };
  /** A03 (205): opens the window of the keyboard shortcuts. */
  shortcuts?: { label: string; onOpen: () => void };
}) {
  const [folds, setFold] = useSectionFolds();
  const toggle =
    'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150';
  const arrangeButton = arrange && (
    <RailTip label={arrange.label}>
      <button type="button" onClick={arrange.onOpen} aria-label={arrange.label} data-arrange-open className={cn(toggle, 'focus-visible:outline-2')}>
        <LayoutList className="size-4" aria-hidden />
      </button>
    </RailTip>
  );
  const shortcutsButton = shortcuts && (
    <RailTip label={shortcuts.label}>
      <button type="button" onClick={shortcuts.onOpen} aria-label={shortcuts.label} data-shortcuts-open className={cn(toggle, 'focus-visible:outline-2')}>
        <Keyboard className="size-4" aria-hidden />
      </button>
    </RailTip>
  );

  if (collapsed) {
    return (
      <nav
        aria-label={label}
        data-inbox-rail="collapsed"
        data-support-area="inbox.folder-rail"
        className="border-separator bg-[color-mix(in_srgb,var(--foreground)_3%,var(--card))] flex h-full w-11 shrink-0 flex-col items-center border-e py-2"
      >
        {/* Folded: the main folders stay one click away as icons, the label in the tooltip. */}
        <ul className="flex w-full shrink-0 flex-col items-center gap-1">
          {(sections.find((section) => !section.title)?.items ?? [])
            .filter((item) => item.icon)
            .map((item) => {
              const Icon = item.icon!;
              const name =
                item.count !== undefined
                  ? `${item.label} (${item.count})`
                  : item.label;
              if (item.href)
                return (
                  <li key={item.key}>
                    <RailTip label={name}>
                      <Link
                        href={item.href}
                        aria-label={name}
                        data-rail-item={item.key}
                        className="text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2"
                      >
                        <Icon className="size-4" aria-hidden />
                      </Link>
                    </RailTip>
                  </li>
                );
              return (
                <li key={item.key}>
                  <RailTip label={name}>
                    <button
                      type="button"
                      aria-pressed={item.selected}
                      aria-label={name}
                      onClick={item.onPick}
                      data-rail-item={item.key}
                      className={cn(
                        'relative inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2',
                        item.selected
                          ? 'bg-foreground/[0.08] text-primary dark:bg-foreground/[0.12]'
                          : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground'
                      )}
                    >
                      <Icon className="size-4" aria-hidden />
                      {item.dot && (
                        <span
                          className="ring-card absolute top-1 end-1 size-1.5 rounded-full bg-blue-500 ring-2"
                          aria-hidden
                        />
                      )}
                    </button>
                  </RailTip>
                </li>
              );
            })}
        </ul>
        {/* Labels, tags, views and team: a tap opens the rail with that section unfolded. */}
        {sections.some(
          (section) => section.title && section.icon && section.items.length > 0
        ) && (
          <ul className="border-separator mt-2 flex w-full shrink-0 flex-col items-center gap-1 border-t pt-2">
            {sections
              .filter(
                (section) =>
                  section.title && section.icon && section.items.length > 0
              )
              .map((section) => {
                const Icon = section.icon!;
                const active = section.items.some((item) => item.selected);
                return (
                  <li key={section.key}>
                    <RailTip label={section.title!}>
                      <button
                        type="button"
                        aria-label={section.title}
                        data-rail-section-button={section.key}
                        onClick={() => {
                          setFold(section.key, false);
                          onCollapsedChange(false);
                        }}
                        className={cn(
                          'relative inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150 focus-visible:outline-2',
                          active
                            ? 'bg-foreground/[0.08] text-primary dark:bg-foreground/[0.12]'
                            : 'text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground'
                        )}
                      >
                        <Icon className="size-4" aria-hidden />
                      </button>
                    </RailTip>
                  </li>
                );
              })}
          </ul>
        )}
        <div className="min-h-0 flex-1" />
        {arrangeButton}
        {shortcutsButton}
        <RailTip label={expandLabel}>
          <button
            type="button"
            onClick={() => onCollapsedChange(false)}
            aria-label={expandLabel}
            className={toggle}
          >
            <ChevronsRight className="size-4 rtl:-scale-x-100" aria-hidden />
          </button>
        </RailTip>
      </nav>
    );
  }

  return (
    <nav
      aria-label={label}
      data-inbox-rail
      data-support-area="inbox.folder-rail"
      className="border-separator bg-[color-mix(in_srgb,var(--foreground)_3%,var(--card))] flex h-full w-[200px] shrink-0 flex-col border-e"
    >
      <div className="min-h-0 flex-1 slim-scroll overflow-y-auto px-2 py-2">
        {/* The main folders, then Labels, Tags, Views and Team grouped on one soft card. */}
        {[
          sections.filter((s) => !s.title),
          sections.filter((s) => s.title),
        ].map((group, index) => (
          <div
            key={index}
            className={cn(
              index === 1 &&
                'mt-3 space-y-px empty:hidden'
            )}
            data-rail-group={index === 1 ? '' : undefined}
          >
            {group.map((section) => {
              if (section.items.length === 0 && !section.add) return null;
              const open =
                !section.title ||
                !(folds[section.key] ?? section.defaultFolded ?? true);
              return (
                <div
                  key={section.key}
                  className={cn(section.title && 'rounded-lg')}
                  data-rail-section={section.key}
                >
                  {section.title && (
                    <div className="group/heading relative">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setFold(section.key, open)}
                      className={cn(
                        'flex h-7 w-full items-center gap-2 rounded-[8px] px-2 text-xs font-semibold transition-colors duration-150 hover:bg-foreground/[0.04] focus-visible:outline-2',
                        section.add && 'pe-8',
                        !open && section.items.some((item) => item.selected)
                          ? 'text-primary'
                          : 'text-muted-foreground'
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate text-start">
                        {section.title}
                      </span>
                      <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                        {section.items.length}
                      </span>
                      <ChevronDown
                        className={cn(
                          'text-muted-foreground size-3.5 shrink-0 transition-transform duration-150',
                          !open && '-rotate-90'
                        )}
                        aria-hidden
                      />
                    </button>
                    {section.add && (
                      <RailTip label={section.add.label}>
                        <button
                          type="button"
                          onClick={() => {
                            if (!open) setFold(section.key, false);
                            section.add?.onAdd();
                          }}
                          aria-label={section.add.label}
                          data-rail-add={section.key}
                          className="text-muted-foreground hover:bg-muted hover:text-foreground absolute top-1/2 end-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md transition-colors duration-150 focus-visible:outline-2"
                        >
                          <Plus className="size-3.5" aria-hidden />
                        </button>
                      </RailTip>
                    )}
                    </div>
                  )}
                  {open && (
                    <ul
                      className={cn('space-y-px', section.title && 'pb-1 ps-2')}
                    >
                      {section.items.map((item, at) => (
                      <Fragment key={item.key}>
                      {item.group && item.group !== section.items[at - 1]?.group && (
                        <li data-rail-group-title className="text-muted-foreground truncate px-2 pt-2 pb-0.5 text-[11px] font-semibold">{item.group}</li>
                      )}
                      {item.href ? (
                        <li key={item.key}>
                          <Link
                            href={item.href}
                            title={item.title ?? item.label}
                            data-rail-item={item.key}
                            className="text-foreground hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06] flex h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 text-[13px] transition-colors duration-150 focus-visible:outline-2"
                          >
                            {item.icon && <item.icon className="text-muted-foreground size-4 shrink-0" aria-hidden />}
                            <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          </Link>
                        </li>
                      ) : (
                        <li key={item.key} className="group/item relative">
                          <button
                            type="button"
                            aria-pressed={item.selected}
                            onClick={item.onPick}
                            title={item.title ?? item.label}
                            data-rail-item={item.key}
                            className={cn(
                              // Grey icons, text in the text colour; the open folder has a blue icon on a soft grey pill.
                              'text-foreground flex h-8 w-full min-w-0 items-center gap-2 rounded-[8px] px-2 text-start text-[13px] transition-colors duration-150 focus-visible:outline-2',
                              item.onOptions && 'pe-8',
                              item.selected
                                ? 'bg-foreground/[0.08] font-medium dark:bg-foreground/[0.12]'
                                : 'hover:bg-foreground/[0.04] dark:hover:bg-foreground/[0.06]'
                            )}
                          >
                            {item.icon ? (
                              <item.icon
                                className={cn('size-4 shrink-0', item.selected ? 'text-primary' : 'text-muted-foreground')}
                                aria-hidden
                              />
                            ) : (
                              item.mark
                            )}
                            <span className="min-w-0 flex-1 truncate">
                              {item.label}
                            </span>
                            {item.dot && (
                              <span
                                className="size-1.5 shrink-0 rounded-full bg-blue-500"
                                aria-hidden
                              />
                            )}
                            {item.count !== undefined && (
                              <span
                                className={cn(
                                  'text-muted-foreground shrink-0 text-xs tabular-nums',
                                  item.onDelete && 'group-hover/item:invisible group-focus-within/item:invisible pointer-coarse:invisible'
                                )}
                              >
                                {item.count}
                              </span>
                            )}
                          </button>
                          {item.onDelete && (
                            <button
                              type="button"
                              onClick={item.onDelete}
                              aria-label={item.deleteLabel}
                              title={item.deleteLabel}
                              data-rail-delete={item.key}
                              className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive absolute top-1/2 end-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md opacity-0 transition-[opacity,color,background-color] duration-150 group-hover/item:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 pointer-coarse:opacity-100"
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </button>
                          )}
                          {item.onOptions && (
                            <button
                              type="button"
                              onClick={item.onOptions}
                              aria-label={item.optionsLabel}
                              title={item.optionsLabel}
                              data-rail-options={item.key}
                              className="text-muted-foreground hover:bg-muted hover:text-foreground absolute top-1/2 end-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md opacity-0 transition-[opacity,color,background-color] duration-150 group-hover/item:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 pointer-coarse:opacity-100"
                            >
                              <Ellipsis className="size-3.5" aria-hidden />
                            </button>
                          )}
                        </li>
                      )}
                      </Fragment>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="border-separator flex shrink-0 justify-end border-t px-2 py-1.5">
        {arrangeButton && <span className="me-auto inline-flex">{arrangeButton}{shortcutsButton}</span>}
        <button
          type="button"
          onClick={() => onCollapsedChange(true)}
          aria-label={collapseLabel}
          title={collapseLabel}
          className={toggle}
        >
          <ChevronsLeft className="size-4 rtl:-scale-x-100" aria-hidden />
        </button>
      </div>
    </nav>
  );
}
