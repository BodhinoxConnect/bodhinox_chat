'use client';

import Link from 'next/link';
import { useAreaAccess } from '@/hooks/use-area';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';

import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import type { Delta } from '@/components/analytics/insights/format';
import { Skeleton } from '@/components/dashboard/skeleton';
import { InlineError } from '@/components/ui/inline-error';
import { cn } from '@/lib/utils';
import { Sparkline } from './sparkline';

export interface Metric {
  key: string;
  label: string;
  value: string;
  delta?: Delta | null;
  /** A short plain line under the value ("Target: 15 min"). */
  note?: string;
  spark?: (number | null)[];
  href?: string;
}

const TONE = { good: 'text-emerald-700 dark:text-emerald-300', bad: 'text-destructive', neutral: 'text-muted-foreground' };

/** The change against the period before: arrow, sign and a spoken word, never colour alone. */
export function DeltaText({ delta }: { delta: Delta }) {
  const t = useTranslations('Analytics.kit.delta');
  const Arrow = delta.dir === 'up' ? ArrowUp : ArrowDown;
  return (
    <em className={cn('relative inline-flex items-center gap-0.5 text-xs font-semibold not-italic tabular-nums', TONE[delta.tone])}>
      {delta.dir && <Arrow aria-hidden className="size-3" strokeWidth={2.5} />}
      <bdi>{delta.text}</bdi>
      {delta.dir && <span className="sr-only">{t(delta.dir === 'up' ? 'higher' : 'lower')}</span>}
    </em>
  );
}

function columns(count: number) {
  if (count === 1) return 'min-[360px]:grid-cols-1';
  // Seven: one row when wide, else four and three with the last filling the gap.
  if (count === 7) return 'lg:max-xl:grid-cols-4 lg:max-xl:[&>*:last-child]:col-span-2 xl:grid-cols-7';
  if (count % 3 === 0 && count !== 12) return 'lg:grid-cols-3';
  return count === 5 ? 'lg:grid-cols-5' : count === 2 ? 'lg:grid-cols-2' : 'lg:grid-cols-4';
}

/**
 * The headline figures as one panel split by hairlines. With `onSelect` it is a radio group: the picked
 * figure is the one the chart under it shows.
 */
export function MetricStrip({ items, loading, refreshing, selected, onSelect, label, footer, error, onRetry, bare, className }: {
  items: Metric[];
  loading?: boolean;
  refreshing?: boolean;
  selected?: string;
  onSelect?: (key: string) => void;
  /** Name of the group for assistive technology. */
  label?: string;
  footer?: ReactNode;
  error?: boolean;
  onRetry?: () => void;
  /** Inside a dialog or another group: no surface of its own. */
  bare?: boolean;
  className?: string;
}) {
  const { isOpen } = useAreaAccess();
  const ref = useRef<HTMLDivElement>(null);
  const onKey = (event: KeyboardEvent, index: number) => {
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl' ? -1 : 1;
    const step = ({ ArrowRight: rtl, ArrowLeft: -rtl, ArrowDown: 1, ArrowUp: -1 } as Record<string, number>)[event.key];
    if (!step || !onSelect) return;
    event.preventDefault();
    const next = (index + step + items.length) % items.length;
    onSelect(items[next].key);
    ref.current?.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  };
  return (
    <div data-refreshing={refreshing || undefined} aria-busy={loading || refreshing || undefined}
      className={cn(bare ? 'overflow-hidden rounded-group border border-separator' : GROUP_SURFACE, 'overflow-hidden', className)}>
      <div ref={ref} role={onSelect ? 'radiogroup' : label ? 'group' : undefined} aria-label={label}
        className={cn('grid grid-cols-1 gap-px bg-separator min-[360px]:grid-cols-2', columns(items.length))}>
        {items.map((m, i) => {
          const on = selected === m.key;
          const body = (
            <>
              <span className="text-[13px] font-medium text-muted-foreground">{m.label}</span>
              {loading
                ? <Skeleton className="my-1 h-7 w-20" />
                : <strong key={m.value} className="viz-fade text-[21px] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere] text-foreground tabular-nums sm:text-2xl lg:text-[28px]">{m.value}</strong>}
              {!loading && m.delta && <DeltaText delta={m.delta} />}
              {!loading && m.note && <span className="text-xs text-muted-foreground">{m.note}</span>}
              {m.spark && (loading ? <span aria-hidden className="mt-1 hidden h-7 lg:block" /> : <Sparkline key={m.spark.join()} values={m.spark} className="mt-1 hidden lg:block" />)}
            </>
          );
          // The last of an odd number fills its row where the panel has two columns.
          const cls = cn('relative flex min-w-0 flex-col items-start gap-1 bg-grouped-surface p-4 text-start',
            items.length % 2 === 1 && i === items.length - 1 && 'min-[360px]:max-lg:col-span-2');
          const press = 'outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50';
          if (onSelect) return (
            <button key={m.key} type="button" role="radio" aria-checked={on} tabIndex={on || (!selected && i === 0) ? 0 : -1}
              onClick={() => onSelect(m.key)} onKeyDown={(e) => onKey(e, i)} className={cn(cls, press)}>
              {body}
              <span aria-hidden className={cn('absolute inset-x-4 bottom-0 h-[3px] rounded-t-full bg-primary transition-opacity duration-(--motion-base)', !on && 'opacity-0')} />
            </button>
          );
          return m.href && isOpen(m.href)
            ? <Link key={m.key} href={m.href} className={cn(cls, press)}>{body}</Link>
            : <div key={m.key} className={cls}>{body}</div>;
        })}
      </div>
      {error && <InlineError onRetry={onRetry} className="border-t border-separator py-5" />}
      {footer && <div className="border-t border-separator px-4 py-2.5 text-[13px] text-muted-foreground">{footer}</div>}
    </div>
  );
}
