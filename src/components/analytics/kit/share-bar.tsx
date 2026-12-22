'use client';

import { useState } from 'react';

import { usePercent } from '@/components/analytics/insights/format';
import { cn } from '@/lib/utils';

export interface SharePart {
  key: string;
  name: string;
  value: number;
  /** A CSS colour that belongs to this part in every chart. */
  color: string;
  /** Never a button, even with onPick (website chat is not in the channel filter). */
  fixed?: boolean;
}

/** What one whole is made of: a single bar, and a list that names every colour with its number and share. */
export function ShareBar({ label, parts, format, onPick, picked }: {
  label: string;
  parts: SharePart[];
  format: (value: number) => string;
  /** Makes each row of the list a button. */
  onPick?: (key: string) => void;
  picked?: string;
}) {
  const percent = usePercent();
  const [over, setOver] = useState<string | null>(null);
  const total = parts.reduce((sum, p) => sum + p.value, 0);
  const lit = over ?? (picked || null);
  return (
    <div className="space-y-3" onPointerLeave={() => setOver(null)}>
      <div aria-hidden className="h-7 overflow-hidden rounded-lg bg-muted">
        {total > 0 && (
          <div className="viz-grow-x flex h-full gap-[2px] bg-grouped-surface">
            {parts.filter((p) => p.value > 0).map((p) => (
              <span key={p.key} onPointerEnter={() => setOver(p.key)}
                className={cn('h-full min-w-1 transition-[flex-grow,opacity] duration-(--motion-base)', lit && lit !== p.key && 'opacity-35')}
                style={{ flexGrow: p.value, flexBasis: 0, background: p.color }} />
            ))}
          </div>
        )}
      </div>
      <ul aria-label={label} className="-mx-2 grid grid-cols-1">
        {parts.map((p) => {
          const body = (
            <>
              <i aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ background: p.color }} />
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <b className="font-semibold tabular-nums">{format(p.value)}</b>
              <span className="w-12 text-end text-xs text-muted-foreground tabular-nums">{percent(p.value, total)}</span>
            </>
          );
          const cls = 'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-start text-[13px]';
          return (
            <li key={p.key} onPointerEnter={() => setOver(p.key)}>
              {onPick && !p.fixed
                ? <button type="button" aria-pressed={picked === p.key} onClick={() => onPick(p.key)}
                    className={cn(cls, 'outline-none transition-colors duration-150 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11', picked === p.key && 'bg-primary-soft')}>{body}</button>
                : <div className={cls}>{body}</div>}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
