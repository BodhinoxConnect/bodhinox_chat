'use client';

/**
 * Titles that each open their own words: tabs beside each other on wide screens, rows that fold open on phones. Both are drawn, and the width
 * of the shop's own frame shows one of them, so they work the same in the builder's phone view. One is open at first on both.
 */
import { useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

export interface ShopTab { /** The field its title comes from, for the builder. */ field: string; title: string; words: ReactNode }
/** Where the keys of the usual tab pattern lead from tab `at`; null for every other key. */
export function nextTab(key: string, at: number, count: number): number | null {
  switch (key) {
    case 'ArrowRight': return (at + 1) % count;
    case 'ArrowLeft': return (at - 1 + count) % count;
    case 'Home': return 0;
    case 'End': return count - 1;
    default: return null;
  }
}

export function ShopTabs({ tabs, preview = false }: { tabs: ShopTab[]; preview?: boolean }) {
  const id = useId();
  const [picked, setPicked] = useState<number | null>(0);
  // A phone can fold all of them; a wide screen then shows the first.
  const open = picked !== null && picked >= tabs.length ? 0 : picked, wide = open ?? 0;
  // The builder types into the titles, which a button does not allow.
  const Press = preview ? 'div' : 'button', press = preview ? { 'data-preview-control': true } : { type: 'button' as const };
  const onKey = (e: KeyboardEvent<HTMLElement>, at: number) => {
    const next = nextTab(e.key, at, tabs.length);
    if (next === null) return;
    e.preventDefault();
    setPicked(next);
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  return (
    <>
      <div role="tablist" className="flex flex-wrap gap-x-6 border-b border-current/15 @max-3xl:hidden">
        {tabs.map(({ field, title }, i) => (
          <Press key={field} {...press} role="tab" id={`${id}-tab${i}`} aria-selected={i === wide} aria-controls={`${id}-panel${i}`} tabIndex={i === wide ? 0 : -1} onClick={() => setPicked(i)} onKeyDown={(e) => onKey(e, i)}
            className={`-mb-px flex min-h-11 min-w-11 max-w-full cursor-pointer items-center border-b-2 py-2 text-left font-medium ${i === wide ? 'border-current' : 'border-transparent opacity-80 hover:opacity-100'}`}>
            <span data-field={field} className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
          </Press>
        ))}
      </div>
      {tabs.map(({ field, title, words }, i) => (
        <div key={field} className="@max-3xl:border-b @max-3xl:border-current/15">
          <Press {...press} {...(preview && { role: 'button', tabIndex: 0 })} aria-expanded={i === open} aria-controls={`${id}-panel${i}`} onClick={() => setPicked(i === open ? null : i)}
            className="flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 py-2 text-left font-medium @3xl:hidden">
            <span data-field={field} className="min-w-0 [overflow-wrap:anywhere]">{title}</span><ChevronDown className={`size-4 shrink-0 transition ${i === open ? 'rotate-180' : ''}`} aria-hidden />
          </Press>
          <div role="tabpanel" id={`${id}-panel${i}`} aria-labelledby={`${id}-tab${i}`} tabIndex={0} hidden={i !== wide} className={`pb-4 @3xl:pt-4 ${i === open ? '' : '@max-3xl:hidden'}`}>{words}</div>
        </div>
      ))}
    </>
  );
}
