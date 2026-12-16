'use client';

// The contact panel's record lists (orders, payments, deals, bookings) as one
// Apple-style inset card: rows split by hairlines, each with its title and
// amount on top and a coloured status pill and date below, then "See all" as
// the card's last row. One look for every section that lists records.

import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';

export type PillTone = 'green' | 'blue' | 'amber' | 'red' | 'violet' | 'grey';

const PILL: Record<PillTone, string> = {
  green: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  blue: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  amber: 'bg-amber-500/14 text-amber-800 dark:text-amber-300',
  red: 'bg-red-500/10 text-red-700 dark:text-red-300',
  violet: 'bg-violet-500/12 text-violet-700 dark:text-violet-300',
  grey: 'bg-muted text-muted-foreground',
};

const DOT: Record<PillTone, string> = {
  green: 'bg-emerald-500',
  blue: 'bg-sky-500',
  amber: 'bg-amber-500',
  red: 'bg-red-500',
  violet: 'bg-violet-500',
  grey: 'bg-muted-foreground/60',
};

/** A small status pill with a dot: "● Dispatched". */
export function StatusPill({ tone, children }: { tone: PillTone; children: React.ReactNode }) {
  return (
    <span data-pill={tone} className={cn('inline-flex h-5 max-w-full min-w-0 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium', PILL[tone])}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', DOT[tone])} />
      <span className="truncate">{children}</span>
    </span>
  );
}

/** "₹2,499.00" → "₹2,499": whole amounts drop their zero decimals. */
export function tidyMoney(text: string): string {
  return text.replace(/([.,]0{2,3})(?=\D*$)/, '');
}

/** The inset card that holds a section's rows. */
export function PanelCard({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <ul data-panel-card className={cn('bg-card ring-border/80 divide-border/70 divide-y overflow-hidden rounded-xl ring-1', className)}>
      {children}
    </ul>
  );
}

/** One record: title and amount, then a status pill and the date; the whole row opens it. */
export function PanelRow({ href, title, amount, pill, meta }: {
  href: string;
  title: React.ReactNode;
  amount?: React.ReactNode;
  pill?: React.ReactNode;
  meta?: React.ReactNode;
}) {
  return (
    <li>
      <Link
        href={href}
        className="group/rec hover:bg-muted/50 focus-visible:bg-muted/50 block px-3 py-2.5 transition-colors duration-150 focus-visible:outline-none"
      >
        <span className="flex items-baseline gap-2">
          <span className="text-foreground min-w-0 flex-1 truncate text-[13px] font-medium">{title}</span>
          {amount != null && <span className="text-foreground shrink-0 text-[13px] font-semibold tabular-nums">{amount}</span>}
        </span>
        {(pill || meta) && (
          <span className="mt-1 flex items-center gap-2">
            <span className="min-w-0 flex-1">{pill}</span>
            {meta && <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">{meta}</span>}
          </span>
        )}
      </Link>
    </li>
  );
}

/** The card's last row: "See all 3 ›". */
export function PanelSeeAll({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <li>
      <Link
        href={href}
        className="text-primary hover:bg-muted/50 flex h-9 items-center gap-1 px-3 text-[12px] font-semibold transition-colors duration-150"
      >
        <span className="flex-1">{children}</span>
        <ChevronRight className="size-3.5 opacity-70 rtl:-scale-x-100" aria-hidden />
      </Link>
    </li>
  );
}
