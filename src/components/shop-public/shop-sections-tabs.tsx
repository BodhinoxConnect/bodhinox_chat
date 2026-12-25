'use client';

/**
 * The tabs of a "content tabs" section: one is open at a time. The tab list is one stop for the Tab key; the arrow keys, Home and End move
 * between its tabs (the arrows follow the reading direction).
 */
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface ContentTab { label: string; /** The block's place in the section, for the builder. */ index: number | null; panel: ReactNode }

/** Where a key leads from tab `at` of `count`; null for a key that does nothing here. */
export function tabAfter(key: string, at: number, count: number, rtl = false): number | null {
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  const step = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
  return step ? (at + (rtl ? -step : step) + count) % count : null;
}

export function ContentTabs({ tabs, label }: { tabs: ContentTab[]; label: string }) {
  const uid = useId();
  const [open, setOpen] = useState(0);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  // A tab that was removed in the builder leaves the last one open.
  const at = Math.min(open, tabs.length - 1);
  const move = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = tabAfter(e.key, at, tabs.length, getComputedStyle(e.currentTarget).direction === 'rtl');
    if (next === null) return;
    e.preventDefault();
    setOpen(next);
    buttons.current[next]?.focus();
  };
  return (
    <div className="flex flex-col gap-4">
      <div role="tablist" aria-label={label} onKeyDown={move} className="flex gap-1 overflow-x-auto border-b border-current/15">
        {tabs.map((tab, i) => (
          <button key={i} ref={(node) => { buttons.current[i] = node; }} type="button" role="tab" data-preview-control id={`${uid}-tab-${i}`} aria-controls={`${uid}-panel-${i}`}
            aria-selected={i === at} tabIndex={i === at ? 0 : -1} onClick={() => setOpen(i)}
            className={`min-h-11 shrink-0 border-b-2 px-4 text-sm font-semibold focus-visible:!-outline-offset-4 ${i === at ? 'border-[var(--shop-primary)]' : 'border-transparent opacity-70'}`}>
            {tab.label}
          </button>
        ))}
      </div>
      {tabs.map((tab, i) => (
        <div key={i} role="tabpanel" id={`${uid}-panel-${i}`} aria-labelledby={`${uid}-tab-${i}`} data-item={tab.index ?? undefined} hidden={i !== at}>{tab.panel}</div>
      ))}
    </div>
  );
}
