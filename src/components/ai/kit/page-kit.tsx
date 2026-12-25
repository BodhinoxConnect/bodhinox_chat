import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

/** The hairline above every row of a grouped list but the first, for rows built by hand (`start-14` clears a leading AppIcon). */
export const ROW_HAIRLINE = 'relative not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-4 not-first:before:h-px not-first:before:bg-separator';

/** The white rounded group of GroupedList, for a block that is not made of rows (a chart, a big number). */
export const GROUP_SURFACE = 'min-w-0 rounded-group border border-separator bg-grouped-surface';

/** The top of a Khaga AI section: its name, one plain line, and at most one action. */
export function SectionHead({ id, title, body, action, className }: { id?: string; title: ReactNode; body?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-x-4 gap-y-3 px-4', className)}>
      <div className="min-w-0 flex-1 basis-64">
        <h2 id={id} className="text-title-3">{title}</h2>
        {body ? <p className="mt-0.5 max-w-prose text-subhead text-muted-foreground">{body}</p> : null}
      </div>
      {action}
    </div>
  );
}

/** One "used of limit" bar. Amber from 80%, red at 100%. */
export function Meter({ pct, label }: { pct: number; label: string }) {
  const width = Math.min(100, Math.max(0, pct));
  return (
    <div role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={width} aria-label={label} className="h-2 overflow-hidden rounded-full bg-muted">
      <span className={cn('block h-full rounded-full transition-[width] duration-300', pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary')} style={{ width: `${width}%` }} />
    </div>
  );
}

export type SplitPart = { key: string; label: ReactNode; value: number; /** A CSS colour, e.g. var(--tile-blue). */ color: string; /** Shown after the label in the legend. */ text?: ReactNode };

/** iPhone Storage's bar: what one whole is made of, with a legend that names every colour. */
export function SplitBar({ parts, className }: { parts: SplitPart[]; className?: string }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div className={cn('space-y-3', className)}>
      <div aria-hidden className="flex h-5 gap-[2px] overflow-hidden rounded-[6px] bg-muted">
        {total > 0 && parts.filter((p) => p.value > 0).map((p) => (
          <span key={p.key} className="h-full min-w-1 transition-[flex-grow] duration-300" style={{ flexGrow: p.value, flexBasis: 0, backgroundColor: p.color }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-5 gap-y-1.5">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-1.5 text-subhead">
            <span aria-hidden className="size-2 rounded-full" style={{ backgroundColor: p.color }} />
            <span>{p.label}</span>
            {p.text !== undefined ? <span className="text-muted-foreground tabular-nums">{p.text}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
