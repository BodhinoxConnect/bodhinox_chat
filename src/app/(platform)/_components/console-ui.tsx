'use client';

// The console's shared building blocks, on the app's own tokens (cards on --card with the
// --border hairline, rounded-group radius, the text-* type scale): page header, stat card,
// status pill, plan badge, table, section card, facts grid, empty / loading / error states and
// dates. Presentation only; no data loading here.

import type { ComponentType, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';
import { useFormatter, useNow, useTranslations } from 'next-intl';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { cn } from '@/lib/utils';
import type { LifecycleStatus, SubscriptionState, SupportGrantStatus } from '@/types/platform';
import { isForbidden, platformApi } from './platform-api';

// ---------------------------------------------------------------------------
// Page header

/** One h1 per page, a one-line description, actions on the right, and the quiet audit reminder. */
export function ConsolePageHeader({ title, description, actions, children, audited = true }: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** A toolbar row under the header (filters, a segmented control). */
  children?: ReactNode;
  /** Show the "every action is audited" line (pages without actions can turn it off). */
  audited?: boolean;
}) {
  const t = useTranslations('Platform');
  return (
    <header data-slot="console-page-header" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-[1_1_20rem]">
          <h1 className="text-large-title text-foreground text-balance">{title}</h1>
          {description ? <div className="text-subhead text-muted-foreground mt-1.5 max-w-[68ch]">{description}</div> : null}
          {audited ? (
            <p className="text-footnote text-muted-foreground/90 mt-2 flex items-center gap-1.5">
              <ShieldCheck className="size-3.5 shrink-0" aria-hidden />
              {t('audited')}
            </p>
          ) : null}
        </div>
        {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </header>
  );
}

// ---------------------------------------------------------------------------
// Cards

const CARD = 'rounded-group border border-border bg-card';

/** A card with a heading (h2), an optional description and an action on the right. */
export function ConsoleSection({ title, description, action, children, className, bodyClassName, testId }: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  testId?: string;
}) {
  return (
    <section data-testid={testId} className={cn(CARD, 'flex min-w-0 flex-col', className)}>
      {title || action ? (
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-5 pt-4 pb-3">
          <div className="min-w-0 flex-1">
            {title ? <h2 className="text-headline text-foreground flex flex-wrap items-center gap-2">{title}</h2> : null}
            {description ? <div className="text-footnote text-muted-foreground mt-1">{description}</div> : null}
          </div>
          {action ? <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      <div className={cn('px-5 pb-5', !title && !action && 'pt-5', bodyClassName)}>{children}</div>
    </section>
  );
}

/** Label/value pairs in a grid: label above value, two columns from 640px. */
export function Facts({ items, columns = 2, className }: {
  items: ([ReactNode, ReactNode] | false | null | undefined)[];
  columns?: 1 | 2 | 3;
  className?: string;
}) {
  return (
    <dl className={cn('grid gap-x-6 gap-y-4', columns >= 2 && 'sm:grid-cols-2', columns === 3 && 'lg:grid-cols-3', className)}>
      {items.filter((x): x is [ReactNode, ReactNode] => !!x).map(([label, value], i) => (
        <div key={i} className="min-w-0">
          <dt className="text-footnote text-muted-foreground">{label}</dt>
          <dd className="text-callout text-foreground mt-0.5 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A count tile. With `href` the whole card is the link (hover lift, focus ring). */
export function StatCard({ label, value, sublabel, href, size = 'md', tile = false, testId }: {
  label: ReactNode;
  value: number;
  sublabel?: ReactNode;
  href?: string;
  size?: 'lg' | 'md' | 'sm';
  /** A borderless tile for use inside a card (never a card inside a card). */
  tile?: boolean;
  testId?: string;
}) {
  const format = useFormatter();
  const body = (
    <>
      <span className="text-footnote text-muted-foreground font-medium">{label}</span>
      <span className={cn('text-foreground font-semibold tracking-tight tabular-nums',
        size === 'lg' ? 'text-[34px] leading-10' : size === 'md' ? 'text-[26px] leading-8' : 'text-[20px] leading-7')}>
        {format.number(value)}
      </span>
      {sublabel ? <span className="text-footnote text-muted-foreground">{sublabel}</span> : null}
    </>
  );
  const base = cn(tile ? 'rounded-control bg-card-2 justify-center' : CARD, 'flex h-full min-w-0 flex-col gap-1', size === 'sm' ? 'px-4 py-3' : 'p-4 sm:p-5');
  if (!href) return <div data-testid={testId} className={base}>{body}</div>;
  return (
    <Link data-testid={testId} href={href}
      className={cn(base, 'transition-[background-color,border-color,transform] duration-150 hover:-translate-y-px',
        tile ? 'hover:bg-accent' : 'hover:border-input hover:bg-card-2',
        'focus-visible:outline-ring focus-visible:outline-2 focus-visible:outline-offset-2')}>
      {body}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// Pills and badges

export type Tone = 'green' | 'blue' | 'amber' | 'red' | 'neutral';

// The app's chip style (see the sidebar's role chip): a 12% tint and a deep text colour, lighter in dark mode.
const TONES: Record<Tone, { pill: string; dot: string }> = {
  green: { pill: 'bg-emerald-500/12 text-emerald-800 dark:text-emerald-300', dot: 'bg-emerald-500' },
  blue: { pill: 'bg-blue-500/12 text-blue-800 dark:text-blue-300', dot: 'bg-blue-500' },
  amber: { pill: 'bg-amber-500/14 text-amber-800 dark:text-amber-300', dot: 'bg-amber-500' },
  red: { pill: 'bg-red-500/12 text-red-800 dark:text-red-300', dot: 'bg-red-500' },
  neutral: { pill: 'bg-muted text-muted-foreground', dot: 'bg-muted-foreground/60' },
};

/** A status with a fixed colour meaning; the text always says it, so colour is never the only signal. */
export function StatusPill({ tone, children, className, title }: { tone: Tone; children: ReactNode; className?: string; title?: string }) {
  return (
    <span data-slot="status-pill" data-tone={tone} title={title}
      className={cn('inline-flex h-6 w-fit max-w-full shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap', TONES[tone].pill, className)}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', TONES[tone].dot)} />
      <span className="truncate">{children}</span>
    </span>
  );
}

export const subscriptionStateTone = (state: SubscriptionState | 'admin_suspended' | 'closing'): Tone =>
  ({ paid: 'green', trial: 'blue', past_due: 'amber', billing_suspended: 'red', cancelled: 'red', free: 'neutral', legacy: 'neutral',
    admin_suspended: 'red', closing: 'amber' } as const)[state] ?? 'neutral';

/**
 * Which label a subscription state shows. The server reports a workspace without any subscription row
 * as 'legacy'; an older server reported it as 'free' on another plan, which reads the same.
 */
export const subscriptionLabel = (state: SubscriptionState, planId: string): SubscriptionState =>
  (state === 'free' && planId !== 'free' ? 'legacy' : state);

export const subscriptionStatusTone = (status: string): Tone =>
  ({ active: 'green', trialing: 'blue', past_due: 'amber', grace: 'amber', suspended: 'red', cancelled: 'red', incomplete: 'neutral' } as Record<string, Tone>)[status] ?? 'neutral';

export const lifecycleTone = (status: LifecycleStatus): Tone => (status === 'active' ? 'green' : status === 'closing' ? 'amber' : 'red');

export const grantTone = (status: SupportGrantStatus): Tone =>
  ({ requested: 'amber', approved: 'green', denied: 'red', revoked: 'red', expired: 'neutral' } as const)[status];

/** A stored key as words: "campaign_recipients" -> "Campaign recipients". */
const ACRONYMS: Record<string, string> = { ai: 'AI', api: 'API', id: 'id', gst: 'GST', mfa: 'MFA', sms: 'SMS', url: 'URL', whatsapp: 'WhatsApp' };
/**
 * A stored enum value (a channel status, quality rating, messaging tier...) in plain words from
 * Platform.enums.<group>; a value without a translation falls back to keyLabel, '-' when empty.
 */
export function useEnumLabel() {
  const t = useTranslations('Platform.enums');
  return (group: string, value: string | null | undefined) =>
    (!value ? '-' : t.has(`${group}.${value}`) ? t(`${group}.${value}`) : keyLabel(value));
}

export const keyLabel = (raw: string) => {
  // The value is shown as money (useDetailValue), so the unit goes from the label: "balance_paise" -> "Balance", "paise" -> "Amount".
  const key = raw.replace(/(^|[_.])(?:paise|minor)$/, (_, before: string) => (before ? '' : 'amount'));
  const words = key.split(/[_.]+/).filter(Boolean).map((w) => ACRONYMS[w.toLowerCase()] ?? w.toLowerCase());
  if (words.length === 0) return key;
  if (words[0] === words[0].toLowerCase()) words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
  return words.join(' ');
};

/** A plan id as people say it: "pro" -> "Pro". Fallback for ids without a customer-facing name. */
export const planLabel = (id: string, name?: string | null) => name || (id ? id.charAt(0).toUpperCase() + id.slice(1).replace(/_/g, ' ') : '');

export interface PlanName { id: string; name: string }
// One request per visit for every badge and filter on the page (GET /api/platform/plan-names, any role).
let planNamesRequest: Promise<PlanName[]> | null = null;
function loadPlanNames(): Promise<PlanName[]> {
  planNamesRequest ??= platformApi<{ plans: PlanName[] }>('/api/platform/plan-names').then((r) => r.plans, (error: unknown) => {
    planNamesRequest = null;
    throw error;
  });
  return planNamesRequest;
}

/** Every plan's id and name in catalogue order (for filters and pickers), with the load error and a retry. */
export function usePlanNames() {
  const [state, setState] = useState<{ plans: PlanName[] | null; error: unknown }>({ plans: null, error: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    loadPlanNames().then((plans) => { if (live) setState({ plans, error: null }); }, (error: unknown) => { if (live) setState({ plans: null, error }); });
    return () => { live = false; };
  }, [attempt]);
  return { ...state, retry: () => { setState({ plans: null, error: null }); setAttempt((n) => n + 1); } };
}

/** The customer-facing plan name the app's plan picker shows (pro -> Growth, basic -> Starter), else the plan's own name. */
export function usePlanLabel() {
  const t = useTranslations('Billing.plans');
  const { plans } = usePlanNames();
  return (id: string, name?: string | null) =>
    (id && t.has(`names.${id}`) ? t(`names.${id}`) : planLabel(id, name ?? plans?.find((p) => p.id === id)?.name));
}

const ISO_DAY_OR_TIME = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * An audit or billing detail value in plain words: dates and times in the reader's language, Yes/No,
 * grouped numbers, plan ids as the customer-facing plan name and subscription statuses translated.
 * The key (its last dotted part) decides plan and status, and that a number is money: `*_paise` in rupees, `*_minor` in the currency beside
 * it in `detail` (without one, only the number with its two digits). A list of objects is read out as "Label: value" pairs. Anything else
 * stays as stored.
 */
export function useDetailValue() {
  const t = useTranslations('Platform');
  const format = useFormatter();
  const planName = usePlanLabel();
  const money = (key: string, value: number, detail?: Record<string, unknown>) => {
    if (/(^|[_.])paise$/.test(key)) return format.number(value / 100, { style: 'currency', currency: 'INR' });
    if (!/(^|[_.])minor$/.test(key)) return format.number(value);
    const beside = detail?.[key.replace(/[^.]*$/, 'currency')] ?? detail?.currency;
    return format.number(value / 100, typeof beside === 'string' && /^[A-Z]{3}$/.test(beside) ? { style: 'currency', currency: beside }
      : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const one = (key: string, value: unknown, detail?: Record<string, unknown>): string => {
    if (value === null || value === undefined || value === '') return '-';
    if (typeof value === 'boolean') return t(value ? 'detailYes' : 'detailNo');
    if (typeof value === 'number') return money(key, value, detail);
    if (Array.isArray(value)) return value.length === 0 ? '-' : value.map((x) => one(key, x, detail)).join(value.some((x) => typeof x === 'object') ? '; ' : ', ');
    if (typeof value === 'object') return Object.entries(value).map(([k, v]) => `${keyLabel(k)}: ${one(k, v, value as Record<string, unknown>)}`).join(', ');
    if (typeof value !== 'string') return JSON.stringify(value);
    const leaf = key.split('.').pop() ?? key;
    if (/(^|_)plan(_id)?$/.test(leaf)) return planName(value);
    if (/(^|_)status$/.test(leaf) && t.has(`subscription.statuses.${value}`)) return t(`subscription.statuses.${value}`);
    if (ISO_DAY_OR_TIME.test(value) && !Number.isNaN(Date.parse(value))) {
      return value.length === 10
        ? format.dateTime(new Date(`${value}T12:00:00`), { dateStyle: 'medium' })
        : format.dateTime(new Date(value), { dateStyle: 'medium', timeStyle: 'short' });
    }
    return value;
  };
  return one;
}

/** The plan's name with its version as a quiet "v1". */
export function PlanBadge({ id, name, version, className }: { id: string; name?: string | null; version?: number | null; className?: string }) {
  const label = usePlanLabel();
  return (
    <span data-slot="plan-badge" title={id}
      className={cn('border-border bg-card-2 text-foreground inline-flex h-6 w-fit shrink-0 items-center gap-1 rounded-md border px-2 text-xs font-medium whitespace-nowrap', className)}>
      {label(id, name)}
      {version !== null && version !== undefined ? <span className="text-muted-foreground font-normal tabular-nums">v{version}</span> : null}
    </span>
  );
}

/** A small neutral tag (Demo, Owner, Purge due). */
export function Tag({ children, tone = 'neutral', className }: { children: ReactNode; tone?: 'neutral' | 'primary'; className?: string }) {
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center rounded-md px-1.5 text-[11px] font-semibold tracking-[0.01em] whitespace-nowrap',
      tone === 'primary' ? 'bg-primary-soft-2 text-primary' : 'bg-muted text-muted-foreground', className)}>
      {children}
    </span>
  );
}

/** Initials in a tinted circle (the app's avatar fallback style). */
export function Initials({ name, email, className }: { name?: string | null; email?: string | null; className?: string }) {
  const source = (name || email || '?').trim();
  const words = source.split(/[\s@._-]+/).filter(Boolean);
  const letters = (words.length > 1 ? words[0][0] + words[1][0] : source.slice(0, 2)).toUpperCase();
  return (
    <span aria-hidden className={cn('bg-primary/12 text-primary inline-flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold', className)}>
      {letters}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Dates

/** A short date (or date and time) with the full timestamp on hover; "-" when empty. */
export function ConsoleDate({ value, time = false, relative = false, className }: { value: string | null | undefined; time?: boolean; relative?: boolean; className?: string }) {
  const format = useFormatter();
  // An explicit "now" (refreshed each minute): without one next-intl reports ENVIRONMENT_FALLBACK.
  const now = useNow({ updateInterval: 60_000 });
  if (!value) return <span className={cn('text-muted-foreground', className)}>-</span>;
  const date = new Date(value);
  const full = format.dateTime(date, { dateStyle: 'full', timeStyle: 'long' });
  const text = relative ? format.relativeTime(date, now) : format.dateTime(date, time ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' });
  return <time dateTime={value} title={full} className={className}>{text}</time>;
}

// ---------------------------------------------------------------------------
// Tables

/** The table's own width (a container query, not the window) at which a lower-priority column appears. */
export type Hide = 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl' | '5xl' | '6xl' | '7xl';
// Literal classes so Tailwind sees them. @sm 24rem, @md 28rem, @lg 32rem, @xl 36rem, @2xl 42rem,
// @3xl 48rem, @4xl 56rem, @5xl 64rem, @6xl 72rem, @7xl 80rem of table width.
const HIDE: Record<Hide, string> = {
  sm: 'hidden @sm:table-cell', md: 'hidden @md:table-cell', lg: 'hidden @lg:table-cell', xl: 'hidden @xl:table-cell',
  '2xl': 'hidden @2xl:table-cell', '3xl': 'hidden @3xl:table-cell', '4xl': 'hidden @4xl:table-cell', '5xl': 'hidden @5xl:table-cell',
  '6xl': 'hidden @6xl:table-cell', '7xl': 'hidden @7xl:table-cell',
};
/** The opposite: shown only while the table is narrower than the size (a hidden column's value in the details row). */
const BELOW: Record<Hide, string> = {
  sm: '@sm:hidden', md: '@md:hidden', lg: '@lg:hidden', xl: '@xl:hidden', '2xl': '@2xl:hidden', '3xl': '@3xl:hidden',
  '4xl': '@4xl:hidden', '5xl': '@5xl:hidden', '6xl': '@6xl:hidden', '7xl': '@7xl:hidden',
};
/** A row followed by a details row: its cells drop their bottom line while the details row shows. */
const JOINED: Record<Hide, string> = {
  sm: '@max-sm:[&>td]:border-b-0', md: '@max-md:[&>td]:border-b-0', lg: '@max-lg:[&>td]:border-b-0', xl: '@max-xl:[&>td]:border-b-0',
  '2xl': '@max-2xl:[&>td]:border-b-0', '3xl': '@max-3xl:[&>td]:border-b-0', '4xl': '@max-4xl:[&>td]:border-b-0',
  '5xl': '@max-5xl:[&>td]:border-b-0', '6xl': '@max-6xl:[&>td]:border-b-0', '7xl': '@max-7xl:[&>td]:border-b-0',
};
const HIDE_ORDER: readonly Hide[] = ['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', '7xl'];
/** The widest size among the details (the details row shows below it). */
export const widestHide = (items: readonly (DetailItem | false | null | undefined)[]): Hide | null =>
  items.reduce<Hide | null>((max, item) => (item && (max === null || HIDE_ORDER.indexOf(item[2]) > HIDE_ORDER.indexOf(max)) ? item[2] : max), null);

/**
 * A table on a card. Columns marked `hide` drop out when the table itself is narrower than their size
 * (so the sidebar and page padding are accounted for), and the header sticks to the top of the page
 * while it scrolls. Only if the remaining columns still do not fit does the table scroll sideways, with
 * a shadow on the edge that has more columns; nothing is ever clipped.
 */
export function ConsoleTable({ children, label, testId, className }: {
  children: ReactNode;
  label?: string;
  testId?: string;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const wide = el.scrollWidth > el.clientWidth + 1;
      setOverflowing(wide);
      setMore(wide && el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener('scroll', update);
      observer.disconnect();
    };
  }, []);
  return (
    <div data-testid={testId} className={cn(CARD, '@container relative min-w-0 overflow-clip', className)}>
      <div ref={ref} className={overflowing ? 'overflow-x-auto' : undefined}
        tabIndex={overflowing ? 0 : undefined} role={overflowing ? 'region' : undefined} aria-label={overflowing ? label : undefined}>
        <table aria-label={label} className="w-full border-separate border-spacing-0 text-sm">{children}</table>
      </div>
      <div aria-hidden className={cn('pointer-events-none absolute inset-y-0 right-0 w-6 shadow-[inset_-14px_0_12px_-12px_rgb(0_0_0/0.22)] transition-opacity duration-150',
        more ? 'opacity-100' : 'opacity-0')} />
    </div>
  );
}

export function Th({ children, align = 'left', hide, wrap = false, className }: {
  children?: ReactNode;
  align?: 'left' | 'right';
  hide?: Hide;
  /** Let a long header take two lines (narrow numeric columns). */
  wrap?: boolean;
  className?: string;
}) {
  return (
    <th scope="col"
      className={cn('bg-card-2 border-border text-muted-foreground sticky top-0 z-10 h-10 border-b px-3 py-2 text-[11px] leading-tight font-semibold tracking-[0.04em] uppercase first:pl-5 last:pr-5',
        wrap ? 'max-w-28 whitespace-normal' : 'whitespace-nowrap', align === 'right' ? 'text-right' : 'text-left', hide && HIDE[hide], className)}>
      {children}
    </th>
  );
}

export function Td({ children, align = 'left', hide, className, title }: { children?: ReactNode; align?: 'left' | 'right'; hide?: Hide; className?: string; title?: string }) {
  return (
    <td title={title}
      className={cn('border-border h-14 border-b px-3 py-2.5 align-middle first:pl-5 last:pr-5 group-last/row:border-b-0',
        align === 'right' && 'text-right tabular-nums', hide && HIDE[hide], className)}>
      {children}
    </td>
  );
}

/** A table row; `onOpen` makes the whole row open the item (its link stays the keyboard target). `joined`: a DetailsRow follows. */
export function Tr({ children, onOpen, className, testId, joined }: { children: ReactNode; onOpen?: () => void; className?: string; testId?: string; joined?: Hide | null }) {
  return (
    <tr data-testid={testId}
      onClick={onOpen ? (event) => {
        // A click on a link, button or field inside the row does its own thing.
        if ((event.target as HTMLElement).closest('a,button,input,textarea,select,label')) return;
        if (window.getSelection()?.toString()) return;
        onOpen();
      } : undefined}
      className={cn('group/row transition-colors duration-100', onOpen ? 'hover:bg-card-2 cursor-pointer' : 'hover:bg-card-2/60', joined && JOINED[joined], className)}>
      {children}
    </tr>
  );
}

/** One hidden column's value for the details row: label, value, and the column's `hide` size. */
export type DetailItem = [ReactNode, ReactNode, Hide];

/**
 * The values of a row's hidden columns, stacked under the row while the table is too narrow to show
 * those columns (each value disappears as its column appears). Put it right after the row's Tr and
 * give that Tr `joined={widestHide(items)}`.
 */
export function DetailsRow({ colSpan, items, testId }: { colSpan: number; items: (DetailItem | false | null | undefined)[]; testId?: string }) {
  const shown = items.filter((x): x is DetailItem => !!x);
  const widest = widestHide(shown);
  if (!widest) return null;
  return (
    <tr data-testid={testId} className={cn('group/row', BELOW[widest])}>
      <td colSpan={colSpan} className="border-border border-b px-5 pt-0 pb-3 group-last/row:border-b-0">
        <dl className="flex flex-wrap gap-x-6 gap-y-2 text-xs">
          {shown.map(([label, value, hide], i) => (
            <div key={i} className={cn('flex min-w-0 flex-col gap-0.5', BELOW[hide])}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="text-foreground min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </td>
    </tr>
  );
}

// ---------------------------------------------------------------------------
// Empty, loading and error states

export function ConsoleEmpty({ icon, title, body, action }: { icon?: ComponentType<{ className?: string }>; title: string; body?: string; action?: ReactNode }) {
  return (
    <div className={cn(CARD, 'py-6')}>
      <EmptyState icon={icon} title={title} body={body} action={action} />
    </div>
  );
}

/** A load failure with Retry; a role refusal (403 platform_forbidden) says so instead, with no futile Retry. */
export function ConsoleError({ message, onRetry, error }: { message: string; onRetry?: () => void; error?: unknown }) {
  const t = useTranslations('Platform');
  const forbidden = isForbidden(error);
  return (
    <div className={CARD}>
      <InlineError message={forbidden ? t('roleCannot') : message} onRetry={forbidden ? undefined : onRetry} />
    </div>
  );
}

function Bone({ className }: { className?: string }) {
  return <div className={cn('bg-muted animate-pulse rounded-md motion-reduce:animate-none', className)} />;
}

/** Skeleton rows shaped like a ConsoleTable. */
export function TableSkeleton({ rows = 6, columns = 5 }: { rows?: number; columns?: number }) {
  const t = useTranslations('UiPrimitives');
  return (
    <div role="status" aria-label={t('loading')} className={cn(CARD, 'overflow-hidden')}>
      <div className="bg-card-2 border-border flex h-10 items-center gap-6 border-b px-5">
        {Array.from({ length: columns }, (_, i) => <Bone key={i} className="h-2.5 w-16" />)}
      </div>
      {Array.from({ length: rows }, (_, r) => (
        <div key={r} className="border-border flex h-14 items-center gap-6 border-b px-5 last:border-b-0">
          <div className="flex w-56 flex-col gap-1.5"><Bone className="h-3 w-40" /><Bone className="h-2.5 w-24" /></div>
          {Array.from({ length: columns - 1 }, (_, i) => <Bone key={i} className={cn('h-3', i % 2 ? 'w-14' : 'w-20', i > 1 && 'hidden md:block')} />)}
        </div>
      ))}
    </div>
  );
}

/** Skeleton stat cards. */
export function StatsSkeleton({ count = 4, className }: { count?: number; className?: string }) {
  const t = useTranslations('UiPrimitives');
  return (
    <div role="status" aria-label={t('loading')} className={cn('grid grid-cols-2 gap-3 lg:grid-cols-4', className)}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={cn(CARD, 'flex flex-col gap-3 p-5')}><Bone className="h-3 w-24" /><Bone className="h-7 w-16" /></div>
      ))}
    </div>
  );
}

/** Skeleton section cards. */
export function CardSkeleton({ count = 2, lines = 4, className }: { count?: number; lines?: number; className?: string }) {
  const t = useTranslations('UiPrimitives');
  return (
    <div role="status" aria-label={t('loading')} className={cn('flex flex-col gap-4', className)}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={cn(CARD, 'flex flex-col gap-3 p-5')}>
          <Bone className="h-4 w-40" />
          {Array.from({ length: lines }, (_, l) => <Bone key={l} className={cn('h-3', l % 2 ? 'w-1/2' : 'w-3/4')} />)}
        </div>
      ))}
    </div>
  );
}

/** The outcome of an action: what the page shows under it (an error is announced at once and styled as one). */
export type Notice = { text: string; error?: boolean } | null;

/** A status line after an action: quiet for a result (role=status), red for an error (role=alert). */
export function StatusMessage({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'error' }) {
  if (tone === 'error') {
    return <p role="alert" className="text-callout text-destructive rounded-control border border-red-500/25 bg-red-500/8 px-3 py-2">{children}</p>;
  }
  return <p role="status" className="text-callout text-foreground bg-card-2 border-border rounded-control border px-3 py-2">{children}</p>;
}

/** A Notice as a StatusMessage (nothing when null). */
export function NoticeMessage({ notice }: { notice: Notice }) {
  return notice ? <StatusMessage tone={notice.error ? 'error' : 'info'}>{notice.text}</StatusMessage> : null;
}
