'use client';

// Small presentational pieces shared by the Campaigns screens (broadcasts,
// templates, ads, forms) so they read as one calm, consistent system: the
// row of status or tab pills with "More", empty state (a thin wrapper over the
// shared EmptyState), search box, soft status pill. Markup only — no data, no handlers of their own.

import { SlidingPill } from '@/components/ui/sliding-pill';
import { useEffect, useRef, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { nextIndex } from '@/components/ui/segmented-control';
import { useEdgeFade } from '@/components/ui/use-edge-fade';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

/** The Campaigns screens' large title: the shared PageHeader, `actions` as its primary action. */
export function CampaignHeader({
  title,
  description,
  actions,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return <PageHeader title={title} subtitle={description} primaryAction={actions} className={cn('mb-0', className)} />;
}

export type PillTab<T extends string> = { value: T; label: string; count?: number };

/** The pill look of the section tabs (src/components/layout/section-tabs.tsx). */
const pill = (active: boolean) =>
  cn(
    'flex h-8 items-center gap-1.5 rounded-[9px] px-3.5 text-[13px] font-medium whitespace-nowrap outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:h-11',
    active
      ? 'bg-card text-foreground shadow-[0_1px_3px_rgb(0_0_0/0.12)] dark:bg-[#3a3a3e]'
      : 'text-muted-foreground hover:text-foreground',
  );

function PillCount({ count }: { count?: number }) {
  return count === undefined ? null : <span className="text-xs tabular-nums text-muted-foreground">{count.toLocaleString()}</span>;
}

/**
 * One row of choices for a Campaigns page (at most four, then "More"): the
 * pills of the section tabs, with counts, and a "More" menu for the rest. A
 * choice from More shows its own name on the More pill while it is picked.
 * Arrow keys, Home and End move between the pills; it scrolls sideways on a phone.
 */
export function PillTabs<T extends string>({
  value,
  onValueChange,
  options,
  more = [],
  'aria-label': ariaLabel,
  className,
}: {
  value: T;
  onValueChange: (value: T) => void;
  options: PillTab<T>[];
  more?: PillTab<T>[];
  'aria-label': string;
  className?: string;
}) {
  const t = useTranslations('UiKit');
  const fadeRef = useEdgeFade<HTMLDivElement>();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const groupRef = useRef<HTMLDivElement>(null);
  const picked = more.find((option) => option.value === value);
  const selected = options.findIndex((option) => option.value === value);
  // On a phone the row scrolls sideways: the picked pill is brought into it (only the row moves, never the page).
  useEffect(() => {
    const row = groupRef.current?.parentElement;
    const pill = groupRef.current?.querySelector('[aria-checked="true"], [data-pill-on="true"]')?.getBoundingClientRect();
    if (!row || !pill) return;
    const view = row.getBoundingClientRect();
    if (pill.left < view.left) row.scrollLeft -= view.left - pill.left + 24;
    else if (pill.right > view.right) row.scrollLeft += pill.right - view.right + 24;
  }, [value]);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const target = nextIndex(index, event.key, options.map(() => false));
    if (target === null) return;
    event.preventDefault();
    refs.current[target]?.focus();
    onValueChange(options[target].value);
  };
  return (
    <div ref={fadeRef} className={cn('pill-tabs edge-fade-x min-w-0 max-w-full overflow-x-auto [scrollbar-width:none]', className)}>
      <div ref={groupRef} role="radiogroup" aria-label={ariaLabel} className="relative inline-flex min-w-max gap-0.5 rounded-xl bg-muted p-[3px]">
        <SlidingPill />
        {options.map((option, index) => {
          const checked = index === selected;
          return (
            <button
              key={option.value}
              ref={(node) => { refs.current[index] = node; }}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked || (selected < 0 && index === 0) ? 0 : -1}
              onClick={() => { if (!checked) onValueChange(option.value); }}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={pill(checked)}
            >
              {option.label}
              <PillCount count={option.count} />
            </button>
          );
        })}
        {more.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger render={<button type="button" data-pill-on={!!picked} className={cn(pill(!!picked), 'gap-1')} />}>
              {picked ? (
                <>
                  {picked.label}
                  <PillCount count={picked.count} />
                </>
              ) : (
                t('more')
              )}
              <ChevronDown className="size-3.5" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44 border-border bg-popover">
              {more.map((option) => (
                <DropdownMenuItem
                  key={option.value}
                  aria-current={option.value === value ? 'true' : undefined}
                  onClick={() => onValueChange(option.value)}
                  className="justify-between gap-4"
                >
                  {option.label}
                  <PillCount count={option.count} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder,
  ariaLabel,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <label
      className={cn(
        'flex h-9 w-full items-center gap-2 rounded-xl bg-muted px-3 text-muted-foreground transition-shadow duration-150 focus-within:ring-2 focus-within:ring-ring sm:w-64',
        className,
      )}
    >
      <Search className="size-4 shrink-0" aria-hidden />
      <input
        type="search"
        aria-label={ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
    </label>
  );
}

export type PillTone = 'neutral' | 'ok' | 'warn' | 'bad' | 'accent';

export const PILL_TONES: Record<PillTone, string> = {
  neutral: 'bg-muted text-foreground/80 dark:text-muted-foreground',
  ok: 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-400',
  warn: 'bg-amber-500/12 text-amber-800 dark:text-amber-400',
  bad: 'bg-red-500/12 text-red-700 dark:text-red-400',
  accent: 'bg-primary/10 text-blue-800 dark:text-primary',
};

export function StatusPill({
  tone = 'neutral',
  pulse,
  children,
  className,
}: {
  tone?: PillTone;
  pulse?: boolean;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-medium',
        PILL_TONES[tone],
        className,
      )}
    >
      {pulse && <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />}
      {children}
    </span>
  );
}

export function IconTile({ icon: Icon, className }: { icon: ComponentType<{ className?: string }>; className?: string }) {
  return (
    <span className={cn('inline-flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-primary/10 text-primary', className)} aria-hidden>
      <Icon className="size-[18px]" />
    </span>
  );
}

/** The Campaigns screens' empty state: the shared EmptyState (one icon, one line, one action). */
export function CampaignEmpty({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return <EmptyState icon={icon} title={title} body={description} action={action} className={className} />;
}

/** Soft pill tone per broadcast status (presentation only; labels come from the shared status config). */
export const BROADCAST_STATUS_TONE: Record<string, PillTone> = {
  draft: 'neutral',
  scheduled: 'accent',
  sending: 'warn',
  sent: 'ok',
  failed: 'bad',
  cancelled: 'neutral',
  paused: 'warn',
};
