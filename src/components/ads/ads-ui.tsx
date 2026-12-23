'use client';

// Small shared pieces for the Ads tabs: the list row every tab uses, the status
// chip (Meta's delivery status in plain words), the loading placeholder and a
// row's "more" menu.

import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronRight, MoreHorizontal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';

export type StatusTone = 'active' | 'paused' | 'review' | 'rejected' | 'issues' | 'ended' | 'billing' | 'other';

/** Meta's status (effective_status or status) to a plain-word group. */
export function statusTone(status: string | null | undefined): StatusTone {
  switch (status) {
    case 'ACTIVE': return 'active';
    case 'PAUSED': case 'CAMPAIGN_PAUSED': case 'ADSET_PAUSED': return 'paused';
    case 'PENDING_REVIEW': case 'IN_PROCESS': case 'PREAPPROVED': return 'review';
    case 'DISAPPROVED': return 'rejected';
    case 'WITH_ISSUES': return 'issues';
    case 'ARCHIVED': case 'DELETED': case 'COMPLETED': return 'ended';
    case 'PENDING_BILLING_INFO': return 'billing';
    default: return 'other';
  }
}

const TONE_CLASS: Record<StatusTone, string> = {
  active: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  paused: 'bg-muted text-muted-foreground',
  review: 'bg-sky-500/10 text-sky-700 dark:text-sky-300',
  rejected: 'bg-destructive/10 text-destructive',
  issues: 'bg-amber-500/10 text-amber-800 dark:text-amber-200',
  ended: 'bg-muted text-muted-foreground',
  billing: 'bg-amber-500/10 text-amber-800 dark:text-amber-200',
  other: 'bg-muted text-muted-foreground',
};

/** A colored chip; the hover title keeps Meta's own status (and the rejection reason, when there is one). */
export function StatusChip({ status, reason }: { status: string | null | undefined; reason?: string | null }) {
  const t = useTranslations('Ads.statusChip');
  if (!status) return <span className="text-muted-foreground">-</span>;
  const tone = statusTone(status);
  const title = [status, reason].filter(Boolean).join(' · ');
  return (
    <span title={title} data-tone={tone}
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium', TONE_CLASS[tone])}>
      <span aria-hidden className="size-1.5 rounded-full bg-current opacity-70" />
      {tone === 'other' ? status.toLowerCase().replace(/_/g, ' ') : t(tone)}
    </span>
  );
}

/** Grey rows in place of a spinner, so the tab keeps its shape while it loads. */
export function LoadingRows({ rows = 5, label }: { rows?: number; label?: string }) {
  const t = useTranslations('Ads');
  return (
    <div role="status" aria-label={label ?? t('loading')} className="space-y-2 rounded-xl border border-border bg-card p-3" data-testid="ads-loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <div className="size-8 shrink-0 animate-pulse rounded-md bg-muted" />
          <div className="h-3 flex-1 animate-pulse rounded bg-muted" style={{ maxWidth: `${70 - i * 7}%` }} />
          <div className="hidden h-3 w-16 animate-pulse rounded bg-muted sm:block" />
          <div className="hidden h-3 w-16 animate-pulse rounded bg-muted sm:block" />
        </div>
      ))}
    </div>
  );
}

/** One line that opens what is under it. What is inside loads only once it is open. */
export function AdsFold({ icon, title, detail, defaultOpen = false, testId, children }: {
  icon: LucideIcon; title: string; detail?: string; defaultOpen?: boolean; testId?: string; children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <section data-testid={testId} className="space-y-3">
      <button type="button" aria-expanded={open} aria-controls={open ? id : undefined} onClick={() => setOpen(!open)}
        className={cn(GROUP_SURFACE, 'flex min-h-14 w-full items-center gap-3 px-4 py-2.5 text-start outline-none hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50')}>
        <AdsIcon icon={icon} />
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold text-foreground">{title}</span>
          {detail && <span className="block text-[13px] text-muted-foreground">{detail}</span>}
        </span>
        <ChevronRight aria-hidden className={cn('size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', open ? 'rotate-90' : 'rtl:-scale-x-100')} />
      </button>
      {open && <div id={id}>{children}</div>}
    </section>
  );
}

/** A table header with a plain-word explanation on hover and focus. */
export function MetricHeader({ label, help }: { label: string; help: string }) {
  return (
    <span title={help} tabIndex={0} className="cursor-help whitespace-nowrap underline decoration-dotted decoration-muted-foreground/60 underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {label}
    </span>
  );
}

export type RowAction = {
  label: string; icon?: ReactNode; onSelect: () => void; destructive?: boolean; disabled?: boolean;
  /** An on/off choice: the item shows a tick while it is on. */
  checked?: boolean;
  /** Leads to another site, in a new tab. */
  href?: string;
};

/** The "more" button at the end of a list row (44px target on touch), holding that row's actions. */
export function RowMoreMenu({ actions, label }: { actions: RowAction[]; label?: string }) {
  const t = useTranslations('UiKit');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button type="button" variant="ghost" size="icon" className="relative z-1 size-8 shrink-0 text-muted-foreground max-lg:size-11 pointer-coarse:size-11" aria-label={label ?? t('more')} />}>
        <MoreHorizontal className="size-4" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        {actions.map((a) => (a.checked !== undefined ? (
          <DropdownMenuCheckboxItem key={a.label} checked={a.checked} disabled={a.disabled} onCheckedChange={a.onSelect}>{a.label}</DropdownMenuCheckboxItem>
        ) : (
          <DropdownMenuItem key={a.label} variant={a.destructive ? 'destructive' : 'default'} disabled={a.disabled} onClick={a.onSelect}
            render={a.href ? <a href={a.href} target="_blank" rel="noopener noreferrer" /> : undefined}>
            {a.icon}
            {a.label}
          </DropdownMenuItem>
        )))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The plain grey round icon at the start of an Ads row. */
export function AdsIcon({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
      <Icon className="size-5" />
    </span>
  );
}

/** A person's round initials in their own soft colour, as in the Inbox list; the grey icon when they have no name. */
export function PersonAvatar({ name, icon }: { name?: string | null; icon: LucideIcon }) {
  if (!name?.trim()) return <AdsIcon icon={icon} />;
  return (
    <span aria-hidden className={cn('grid size-10 shrink-0 place-items-center rounded-full text-[13px] font-semibold', avatarTone(name))}>
      {initials(name)}
    </span>
  );
}

/** One white group of AdsRow rows, with an optional heading above it. */
export function AdsList({ title, children, ...rest }: { title?: string; children: ReactNode; 'data-testid'?: string }) {
  const list = <ul className={cn(GROUP_SURFACE, 'overflow-hidden')} {...rest}>{children}</ul>;
  if (!title) return list;
  return (
    <section className="space-y-2">
      <h2 className="px-4 text-[15px] font-semibold text-foreground">{title}</h2>
      {list}
    </section>
  );
}

/**
 * A row of an Ads list: what it is and one plain line on the left, its figure and at most one or two
 * buttons on the right, everything else in the "more" menu. With onOpen the whole row opens it.
 * On a phone the figure and the buttons go under the text.
 */
export function AdsRow({ leading, name, badge, detail, note, value, action, actions, actionsLabel, onOpen, ...rest }: {
  /** A picture, 40px. */
  leading?: ReactNode;
  name: string;
  /** Beside the name: a chip that says something is wrong or on its way. */
  badge?: ReactNode;
  detail?: ReactNode;
  /** Under the detail, for something that needs reading (why it failed). */
  note?: ReactNode;
  value?: ReactNode;
  /** The buttons that must stay in sight. */
  action?: ReactNode;
  /** The "more" menu; no button when empty. */
  actions?: RowAction[];
  actionsLabel?: string;
  onOpen?: () => void;
  'data-testid'?: string;
}) {
  return (
    <li
      className={cn(
        'relative flex min-h-14 min-w-0 items-center gap-3 px-4 py-2.5 transition-colors duration-150',
        'not-first:before:absolute not-first:before:start-4 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator',
        !!leading && 'not-first:before:start-17',
        onOpen && 'hover:bg-muted/60 active:bg-muted',
      )}
      {...rest}
    >
      {leading}
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1.5">
        <div className="min-w-0 flex-1 basis-60">
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            {onOpen ? (
              <button type="button" onClick={onOpen} className="max-w-full cursor-pointer rounded-sm text-start text-[15px] font-semibold wrap-break-word text-foreground outline-none after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 focus-visible:after:ring-inset">{name}</button>
            ) : <span className="max-w-full text-[15px] font-semibold wrap-break-word text-foreground">{name}</span>}
            {badge}
          </p>
          {detail && <div className="text-[13px] wrap-break-word text-muted-foreground">{detail}</div>}
          {note && <div className="mt-0.5 text-[13px]">{note}</div>}
        </div>
        {value != null && <div className="text-[13px] text-muted-foreground tabular-nums sm:text-end">{value}</div>}
        {action && <div className="relative z-1 flex flex-wrap items-center gap-2">{action}</div>}
      </div>
      {!!actions?.length && <RowMoreMenu actions={actions} label={actionsLabel} />}
    </li>
  );
}
