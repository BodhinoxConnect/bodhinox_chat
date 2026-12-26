'use client';

import { Children, cloneElement, isValidElement, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { ChevronRight, MoreHorizontal, type LucideIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { cn } from '@/lib/utils';
import { useSettingsSection } from './settings-tile';
import { SECTION_TONE, type SettingsSection } from './settings-sections';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';
import { InfoHint, isLongText } from '@/components/ui/info-hint';
import { PageLoading } from '@/components/ui/page-loading';
import { SheetClose, SheetFooter } from '@/components/ui/sheet';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { PageHeaderAction } from '@/components/ui/page-header';

/**
 * Settings on the design standard (Apple's way): every setting group is a grouped list (a small
 * header, one rounded group of 44px rows split by hairlines, a footer note), never a card and never a
 * card inside a card. A group keeps at most one primary action in its header; its other actions
 * (disconnect, rotate, regenerate, view log) sit in the header's "more" menu.
 */

/** The hairline above every row but the first, like GroupedListRow. Use it on custom rows in a group. */
export const SETTINGS_ROW_HAIRLINE =
  'relative focus-within:z-20 not-first:before:absolute not-first:before:top-0 not-first:before:end-0 not-first:before:start-4 not-first:before:h-px not-first:before:bg-separator';

/** A "more" menu action. `hidden` drops it (for role- or state-dependent actions). */
export type SettingsMoreAction = PageHeaderAction & { hidden?: boolean };

/** The per-group "more" menu: 44px items, destructive ones in red. Renders nothing when empty. */
export function SettingsMoreMenu({ actions, label, className }: {
  actions: SettingsMoreAction[];
  label?: string;
  className?: string;
}) {
  const t = useTranslations('UiKit');
  const shown = actions.filter((action) => !action.hidden);
  if (shown.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon" aria-label={label ?? t('more')} className={cn('size-11 sm:size-9', className)} />}
      >
        <MoreHorizontal aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-52">
        {shown.map((action) => {
          const Icon = action.icon;
          return (
            <DropdownMenuItem
              key={action.label}
              className="min-h-11"
              variant={action.destructive ? 'destructive' : 'default'}
              disabled={action.disabled}
              onClick={action.onSelect}
              render={action.href ? <Link href={action.href} /> : undefined}
            >
              {Icon ? <Icon className="size-4" /> : null}
              {action.label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The icon tile beside a list item: the pane's colour, softly tinted (soft red for a destructive item, grey for a neutral one). */
export function SettingsIcon({ icon: Icon, tone = 'accent', className }: { icon: LucideIcon; tone?: 'accent' | 'danger' | 'neutral'; className?: string }) {
  const section = useSettingsSection();
  const paneTone = section && section in SECTION_TONE ? SECTION_TONE[section as SettingsSection] : 'blue';
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-7 shrink-0 place-items-center rounded-[7px]',
        tone === 'danger' ? 'bg-destructive/10 text-destructive' : tone === 'neutral' && 'bg-foreground/[0.06] text-muted-foreground',
        className,
      )}
      style={tone === 'accent' ? { color: `var(--tile-${paneTone})`, backgroundColor: `color-mix(in srgb, var(--tile-${paneTone}) 14%, transparent)` } : undefined}
    >
      <Icon className="size-4" />
    </span>
  );
}

/**
 * One setting group: `title` is the grouped list's header, `footer` its note underneath, `action`
 * the single primary action and `more` the rest. Children are rows (SettingsRow, SettingsSwitchRow,
 * GroupedListRow) or a padded block (SettingsBlock). `actionAt="row"` puts the action in a last row's middle
 * column, under the fields it submits (ManyChat's way for a form); lists keep it in the header.
 * With an `icon` the footer is a description under the title, always in view; a group with no rows of its own
 * (only a title and an action) is then one row: the title and description on the left, the action on the right.
 */
export function SettingsGroup({
  id,
  title,
  footer,
  action,
  more,
  moreLabel,
  children,
  className,
  testId,
  actionAt = 'header',
  icon,
  tone,
}: {
  /** Shows the footer as a description under the title (see above); the icon itself is not drawn. */
  icon?: LucideIcon;
  tone?: 'accent' | 'danger';
  id?: string;
  testId?: string;
  actionAt?: 'header' | 'row';
  title?: ReactNode;
  footer?: ReactNode;
  action?: ReactNode;
  more?: SettingsMoreAction[];
  moreLabel?: string;
  children?: ReactNode;
  className?: string;
}) {
  const hasMore = !!more && more.some((m) => !m.hidden);
  if (icon && !Children.toArray(children).length) {
    return (
      <div id={id} data-testid={testId} className={cn('@container', id && 'scroll-mt-4', className)}>
        <GroupedList>
          <div>
            {/* Like a macOS System Settings row: the name, a grey line under it, the button on the right; no icon. */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5 px-4 py-3">
              <div className="min-w-0 flex-[1_1_12rem]">
                <h3 className={cn('text-[15px] font-medium', tone === 'danger' ? 'text-destructive' : 'text-foreground')}>{title}</h3>
                {footer ? <div className="mt-0.5 text-[13px] text-muted-foreground">{footer}</div> : null}
              </div>
              {(action && actionAt === 'header') || hasMore ? (
                <div className="ms-auto flex shrink-0 items-center gap-1">
                  {actionAt === 'header' ? action : null}
                  {hasMore ? <SettingsMoreMenu actions={more!} label={moreLabel} /> : null}
                </div>
              ) : null}
            </div>
          </div>
          {action && actionAt === 'row' ? <SettingsActionRow>{action}</SettingsActionRow> : null}
        </GroupedList>
      </div>
    );
  }
  // A sentence-long note folds behind an info button beside the title; a short one stays under the group.
  const note = !icon && title && isLongText(footer, 60) ? footer : null;
  const headerAction = actionAt === 'header' ? action : null;
  const header = title || headerAction || hasMore ? (
    <div className="flex min-h-9 flex-wrap items-end justify-between gap-x-3 gap-y-1">
      <span className={cn('inline-flex min-w-0 flex-wrap items-center gap-1.5 pb-0.5 text-base font-semibold [&_svg]:size-4', tone === 'danger' ? 'text-destructive' : 'text-foreground')}>{note ? (
        // The title keeps its own element so it still reads (and is found) as itself beside the info button.
        <><span className="inline-flex min-w-0 items-center gap-1.5">{title}</span><InfoHint text={note} className="-my-1.5" /></>
      ) : title}</span>
      {headerAction || hasMore ? (
        <span className="-me-2 ms-auto flex shrink-0 items-center gap-1 normal-case">
          {hasMore ? <SettingsMoreMenu actions={more!} label={moreLabel} /> : null}
          {headerAction}
        </span>
      ) : null}
      {icon && footer ? <span className="basis-full pb-1 text-[13px] font-normal text-muted-foreground">{footer}</span> : null}
    </div>
  ) : undefined;
  return (
    <div id={id} data-testid={testId} className={cn(id && 'scroll-mt-4', className)}>
      <GroupedList header={header} footer={note || icon ? undefined : footer}>
        {children}
        {action && actionAt === 'row' ? <SettingsActionRow>{action}</SettingsActionRow> : null}
      </GroupedList>
    </div>
  );
}

/** A group's action as its last row, in the middle column (lined up with the controls above). */
function SettingsActionRow({ children }: { children: ReactNode }) {
  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, '@container')}>
      <div className="grid gap-x-6 px-4 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <div className="flex min-w-0 sm:col-start-2 sm:justify-end">{children}</div>
      </div>
    </div>
  );
}

/** Free content inside a group (a table, a form, a list) with the row padding. */
export function SettingsBlock({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn(SETTINGS_ROW_HAIRLINE, 'px-4 py-3.5', className)}>{children}</div>;
}

/** The buttons of a Settings window: bottom right, cancel first, and in view while a long form scrolls. `flush` when the window has no padding of its own; `cancel` adds a Cancel that closes the window, like its X. */
export function SettingsSheetFooter({ flush, cancel, children }: { flush?: boolean; cancel?: boolean; children: ReactNode }) {
  const t = useTranslations('SettingsRedesign.saveBar');
  return <SheetFooter className={cn('sticky z-10 flex-row flex-wrap justify-end border-t border-separator bg-popover/70 px-4 py-3 backdrop-blur-xl', flush ? 'bottom-0' : '-bottom-4 -mx-4 -mb-4')}>
    {cancel ? <SheetClose render={<Button type="button" variant="outline" className="min-h-11 sm:min-h-9" />}>{t('cancel')}</SheetClose> : null}
    {children}
  </SheetFooter>;
}

/** A page or card that is still loading: grey rows inside the card they will become. */
export function SettingsLoading({ rows }: { rows?: number }) {
  return <SettingsGroup><SettingsBlock><PageLoading rows={rows} /></SettingsBlock></SettingsGroup>;
}

/** A plain group of rows with no header (for screens that title their groups themselves). */
export function SettingsPanel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('overflow-hidden rounded-group border border-separator bg-grouped-surface', className)}>
      {children}
    </div>
  );
}

/** The plain text inside a string or a small tree of elements ("" for anything else), so a long hint wrapped in a <span> still folds behind its info button. */
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

/**
 * A label/control row, ManyChat's three columns when the row is wide (title | control | hint, a quarter,
 * two fifths, a third), so the hint stays in view instead of folding. Narrower, the hint sits under the title
 * with the control on the right (a sentence-long hint folds behind an info button); on a phone or in a pop-up all stack.
 * The row measures its own width (a container query).
 */
export function SettingsRow({
  label,
  hint,
  htmlFor,
  error,
  errorId,
  stacked,
  fold = true,
  children,
  className,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  error?: string | null;
  errorId?: string;
  /** A wide control (a text area): title, hint, then the control full width, at every size. */
  stacked?: boolean;
  /** Fold a sentence-long hint behind an info button on a narrow row (default). Off for a notice that must stay in view. */
  fold?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const Label = htmlFor ? 'label' : 'span';
  const hintText = textOf(hint);
  const folded = fold && hintText.length > 90 ? hintText : null;
  const hintId = useId();
  // A screen reader reads the hint and the error with the control (WCAG 1.3.1, 3.3.1, 3.3.2): a lone control element gets aria-describedby.
  const described = [hint && hintId, error && errorId].filter(Boolean).join(' ');
  const control =
    described && isValidElement<{ 'aria-describedby'?: string }>(children) && !children.props['aria-describedby']
      ? cloneElement(children, { 'aria-describedby': described })
      : children;
  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, '@container', className)}>
      <div className={cn('grid min-h-11 gap-x-6 gap-y-0.5 px-4 py-2.5', !stacked && '@xl:grid-cols-[minmax(0,1fr)_minmax(0,20rem)] @xl:items-center')}>
        <div className={cn('flex min-w-0 items-center gap-1', !stacked && '@xl:col-start-1 @xl:row-start-1', !stacked && (hint && !folded ? '@xl:self-end' : '@xl:row-span-2'))}>
          <Label {...(htmlFor ? { htmlFor } : {})} className="min-w-0">
            <span className="block text-sm text-foreground @2xl:text-[15px]">{label}</span>
          </Label>
          {folded && !stacked ? <InfoHint text={folded} className="-my-1.5" /> : null}
        </div>
        {/* The hint is rendered once (so an id inside it stays unique) and moves: under the title, or the third column. */}
        {hint ? (
          <span id={hintId} className={cn('min-w-0 text-xs text-muted-foreground @2xl:text-[13px]', !stacked && '@xl:col-start-1 @xl:row-start-2 @xl:self-start', folded && !stacked ? 'sr-only' : 'block')}>
            {hint}
          </span>
        ) : null}
        <div className={cn('flex min-w-0 flex-col [&>*:not([data-slot=switch])]:w-full', !stacked && '@xl:col-start-2 @xl:row-start-1 @xl:items-end', !stacked && hint && '@xl:row-span-2')}>
          {control}
          {error ? <p id={errorId} role="alert" className={cn('mt-1.5 text-xs text-destructive', !stacked && '@xl:text-end')}>{error}</p> : null}
        </div>
      </div>
    </div>
  );
}

/**
 * A switch (or other compact control) row: title and description on the left, the control on the right.
 * A sentence-long description folds behind an info button beside the title, like SettingsRow's hint.
 */
export function SettingsSwitchRow({ title, description, control, className }: {
  title: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  className?: string;
}) {
  const descriptionText = textOf(description);
  const folded = descriptionText.length > 48 ? descriptionText : null;
  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, '@container', className)}>
    <div className="flex min-h-11 items-center gap-4 px-4 py-3 @2xl:py-3.5">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 text-sm font-medium text-foreground @2xl:text-base">{title}</div>
          {folded ? <InfoHint text={folded} className="-my-1.5" /> : null}
        </div>
        {description && !folded ? <div className="mt-0.5 text-xs text-muted-foreground">{description}</div> : null}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
    </div>
  );
}

/**
 * Rarely used settings behind one "Advanced" row. The content stays in the page while closed, so a link, a hash or
 * the settings search that points inside it (`settings:reveal`) opens it.
 */
export function SettingsAdvanced({ title, hint, children, className }: { title?: string; hint?: string; children: ReactNode; className?: string }) {
  const t = useTranslations('Settings');
  const [open, setOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  useEffect(() => {
    const show = (id: string) => {
      const target = id ? document.getElementById(id) : null;
      if (target && bodyRef.current?.contains(target)) setOpen(true);
    };
    show(window.location.hash.slice(1));
    const onReveal = (event: Event) => show(String((event as CustomEvent).detail ?? ''));
    window.addEventListener('settings:reveal', onReveal);
    return () => window.removeEventListener('settings:reveal', onReveal);
  }, []);
  return (
    <div className={className}>
      <GroupedList>
        <button type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen(!open)}
          className="flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50">
          <span className="min-w-0 flex-1">
            <span className="block text-sm text-foreground">{title ?? t('advanced')}</span>
            {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
          </span>
          <ChevronRight aria-hidden className={cn('size-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none', open ? 'rotate-90' : 'rtl:-scale-x-100')} />
        </button>
      </GroupedList>
      <div ref={bodyRef} id={bodyId} hidden={!open} className="mt-6 space-y-8">{children}</div>
    </div>
  );
}
