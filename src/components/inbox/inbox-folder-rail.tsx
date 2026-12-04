'use client';

// The inbox folder rail (ManyChat's left column, desktop xl+): the main folders,
// then labels, tags, saved views and the team, each a filter the list already has.
// Presentational only: the list builds the sections from its own state and counts.
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface RailItem {
  key: string;
  label: string;
  count?: number;
  /** A small blue dot beside the count (Unassigned with chats waiting). */
  dot?: boolean;
  /** Leading mark: a label or tag colour dot. */
  mark?: ReactNode;
  title?: string;
  selected: boolean;
  onPick: () => void;
}

export interface RailSection {
  key: string;
  /** Untitled sections (the main folders) always show; titled ones fold. */
  title?: string;
  items: RailItem[];
}

const COLLAPSED_KEY = 'wacrm:inbox:folder-rail-collapsed';

/**
 * The rail's folded state, remembered in this browser. Without a stored choice it
 * starts open only from 1536px: narrower, the rail beside the list and the contact
 * panel would squeeze the chat.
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
    setCollapsed(stored === null ? !window.matchMedia('(min-width: 1536px)').matches : stored === '1');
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
}: {
  sections: readonly RailSection[];
  collapsed: boolean;
  onCollapsedChange: (next: boolean) => void;
  label: string;
  collapseLabel: string;
  expandLabel: string;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle =
    'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 items-center justify-center rounded-lg transition-colors duration-150';

  if (collapsed) {
    return (
      <nav aria-label={label} data-inbox-rail="collapsed" className="border-border bg-card flex h-full w-11 shrink-0 flex-col items-center border-r py-2">
        <div className="flex-1" />
        <button type="button" onClick={() => onCollapsedChange(false)} aria-label={expandLabel} title={expandLabel} className={toggle}>
          <ChevronsRight className="size-4" aria-hidden />
        </button>
      </nav>
    );
  }

  return (
    <nav aria-label={label} data-inbox-rail className="border-border bg-card flex h-full w-[200px] shrink-0 flex-col border-r">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 [scrollbar-width:thin]">
        {sections.map((section) => {
          if (section.items.length === 0) return null;
          const open = !section.title || !folded.has(section.key);
          return (
            <div key={section.key} className={cn(section.title && 'mt-3')} data-rail-section={section.key}>
              {section.title && (
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() =>
                    setFolded((prev) => {
                      const next = new Set(prev);
                      if (next.has(section.key)) next.delete(section.key);
                      else next.add(section.key);
                      return next;
                    })
                  }
                  className="text-muted-foreground hover:text-foreground flex h-7 w-full items-center gap-1 rounded-md px-2 text-[11px] font-semibold tracking-wide uppercase transition-colors duration-150"
                >
                  <span className="min-w-0 flex-1 truncate text-left">{section.title}</span>
                  <ChevronDown className={cn('size-3.5 shrink-0 transition-transform duration-150', !open && '-rotate-90')} aria-hidden />
                </button>
              )}
              {open && (
                <ul className="space-y-px">
                  {section.items.map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        aria-pressed={item.selected}
                        onClick={item.onPick}
                        title={item.title ?? item.label}
                        data-rail-item={item.key}
                        className={cn(
                          'flex h-8 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-[13px] transition-colors duration-150 focus-visible:outline-2',
                          item.selected ? 'bg-muted text-foreground font-semibold' : 'text-foreground/85 hover:bg-muted/60'
                        )}
                      >
                        {item.mark}
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        {item.dot && <span className="size-1.5 shrink-0 rounded-full bg-blue-500" aria-hidden />}
                        {item.count !== undefined && (
                          <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{item.count}</span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        })}
      </div>
      <div className="border-border flex shrink-0 justify-end border-t px-2 py-1.5">
        <button type="button" onClick={() => onCollapsedChange(true)} aria-label={collapseLabel} title={collapseLabel} className={toggle}>
          <ChevronsLeft className="size-4" aria-hidden />
        </button>
      </div>
    </nav>
  );
}
