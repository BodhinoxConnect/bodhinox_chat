'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useDirection } from '@/components/app-direction';
import { ChevronDown, ChevronLeft, ChevronRight, ListFilter, Pin, UserRound } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Conversation } from '@/types';
import { getSessionWindow } from '@/lib/inbox/session';
import { conversationChannel } from '@/components/inbox/channel-badge';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import {
  STRIP_MAX,
  STRIP_MODES,
  STRIP_PAGE_SIZE,
  isStripMode,
  pickStripItems,
  stripContactName,
  type StripItem,
  type StripMode,
} from '@/lib/inbox/window-strip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export type WindowUrgency = 'ok' | 'soon' | 'closing';

/** Under 30 minutes is closing, under 2 hours is soon. */
export function windowUrgency(remainingMs: number): WindowUrgency {
  if (remainingMs < 30 * 60 * 1000) return 'closing';
  if (remainingMs < 2 * HOUR_MS) return 'soon';
  return 'ok';
}

/** "23h", "2h", "45m": the time left, rounded down, never below 1m while open. */
export function shortTimeLeft(remainingMs: number): string {
  if (remainingMs >= HOUR_MS) return `${Math.floor(remainingMs / HOUR_MS)}h`;
  return `${Math.max(1, Math.floor(remainingMs / 60_000))}m`;
}

const RING = { ok: 'stroke-emerald-500', soon: 'stroke-amber-500', closing: 'stroke-red-500' } as const;
export const WINDOW_TEXT = {
  ok: 'text-emerald-600 dark:text-emerald-400',
  soon: 'text-amber-700 dark:text-amber-400',
  closing: 'text-red-600 dark:text-red-400',
} as const;

/** What a row needs of a chat's 24-hour window; null once it has closed. */
export function rowWindow(lastCustomerMessageAt: string | null | undefined, now: number) {
  const { active, remainingMs } = getSessionWindow(lastCustomerMessageAt, now);
  if (!active) return null;
  return { remainingMs, urgency: windowUrgency(remainingMs), left: shortTimeLeft(remainingMs), share: Math.min(1, remainingMs / DAY_MS) };
}

/** The most avatars the strip holds, pins included. */
export const WINDOW_STRIP_MAX = STRIP_MAX;

/** Menu order and label key of each strip mode. */
const MODE_LABEL = {
  expiring: 'windowStripModeExpiring',
  recent: 'windowStripModeRecent',
  unread: 'windowStripModeUnread',
  mine: 'windowStripModeMine',
  pinned: 'windowStripModePinned',
} as const satisfies Record<StripMode, string>;

const GAP = 8;
const ARROW = 28;

/**
 * Quick chats: a strip of up to ten avatars, five at a time. The member's pinned chats come first
 * (with a pin), then the chats their chosen mode picks (expiring soon, most recent, unread, assigned
 * to them, or pins only). Arrows page through on a mouse; touch screens swipe a page at a time. An
 * avatar is never cut in half: on a narrow screen a page holds as many whole avatars as fit.
 */
export function WindowStrip({
  conversations,
  pinned = [],
  now,
  activeConversationId,
  onSelect,
  compact = false,
  mode,
  onModeChange,
  userId,
}: {
  conversations: Conversation[];
  /** The member's pinned chats, in pin order; always shown first. */
  pinned?: Conversation[];
  now: number;
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  /** In the 60px app header: the rings only; the name stays in the label and tooltip. */
  compact?: boolean;
  /** Who shows after the pins (the member's saved choice). */
  mode: StripMode;
  onModeChange: (mode: StripMode) => void;
  /** The signed-in member, for "Assigned to me". */
  userId: string | null | undefined;
}) {
  const t = useTranslations('Inbox.conversationList');
  const items = useMemo(
    () => pickStripItems({ conversations, pinned, mode, now, userId }),
    [conversations, pinned, mode, now, userId]
  );
  const count = items.length;
  const modeLabel = t(MODE_LABEL[mode]);

  // Each slot is a whole avatar; a page is as many as fit, five at most.
  const slot = compact ? 44 : 56;
  const stride = slot + GAP;
  const rootRef = useRef<HTMLDivElement>(null);
  const rtl = useDirection() === 'rtl';
  const viewportRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<number | null>(null);
  useEffect(() => {
    const parent = rootRef.current?.parentElement;
    if (!parent) return;
    // The width inside the parent's padding (the list head pads its rows).
    const observer = new ResizeObserver(() => {
      const style = getComputedStyle(parent);
      setRoom(parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  const perPage = useMemo(() => {
    if (room === null) return STRIP_PAGE_SIZE;
    // The compact strip has the mode button beside it; paging needs two arrows.
    const avail = room - (compact ? ARROW + 6 : 0);
    const paging = count > STRIP_PAGE_SIZE || count * stride - GAP > avail;
    const fits = Math.floor((avail - (paging ? 2 * (ARROW + 6) : 0) + GAP) / stride);
    return Math.min(STRIP_PAGE_SIZE, Math.max(1, fits));
  }, [room, compact, count, stride]);
  // The header bar is too narrow for one avatar with its arrows and button: no strip, rather than a squashed one.
  const noRoom = compact && room !== null && room < slot + 3 * (ARROW + 6);
  const pages = Math.max(1, Math.ceil(count / perPage));
  const shown = Math.min(count, perPage);
  // The page in view; a new mode or page size starts again at the first page.
  const pageKey = `${mode}:${perPage}`;
  const [pageState, setPageState] = useState({ key: pageKey, page: 0 });
  const setPage = useCallback((next: number) => setPageState({ key: pageKey, page: next }), [pageKey]);
  const current = Math.min(pageState.key === pageKey ? pageState.page : 0, pages - 1);

  const goTo = useCallback(
    (target: number) => {
      const el = viewportRef.current;
      const next = Math.max(0, Math.min(pages - 1, target));
      setPage(next);
      if (!el) return;
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      // Right-to-left scrolling counts down from 0.
      el.scrollTo({ left: next * perPage * stride * (rtl ? -1 : 1), behavior: reduce ? 'auto' : 'smooth' });
    },
    [pages, perPage, stride, setPage, rtl]
  );
  useEffect(() => {
    viewportRef.current?.scrollTo({ left: 0 });
  }, [mode, perPage]);
  const onScroll = () => {
    const el = viewportRef.current;
    if (el) setPage(Math.round(Math.abs(el.scrollLeft) / (perPage * stride)));
  };

  // One tab stop: arrow keys, Home and End move between the avatars (roving tabindex).
  const [focusIndex, setFocusIndex] = useState(0);
  const focused = Math.min(focusIndex, Math.max(0, count - 1));
  const focusItem = (index: number) => {
    const next = Math.max(0, Math.min(count - 1, index));
    setFocusIndex(next);
    const target = Math.floor(next / perPage);
    if (target !== current) goTo(target);
    viewportRef.current?.querySelector<HTMLButtonElement>(`[data-strip-index="${next}"]`)?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const at = Number((event.target as HTMLElement).closest('[data-strip-index]')?.getAttribute('data-strip-index'));
    if (!Number.isFinite(at)) return;
    const moves: Record<string, number> = { ArrowRight: rtl ? at - 1 : at + 1, ArrowLeft: rtl ? at + 1 : at - 1, Home: 0, End: count - 1 };
    if (!(event.key in moves)) return;
    event.preventDefault();
    focusItem(moves[event.key]);
  };

  const arrow = (direction: 1 | -1) => {
    const Icon = direction === 1 ? ChevronRight : ChevronLeft;
    const disabled = direction === 1 ? current >= pages - 1 : current <= 0;
    const label = t(direction === 1 ? 'windowStripNext' : 'windowStripPrevious');
    return (
      <button
        type="button"
        onClick={() => goTo(current + direction)}
        disabled={disabled}
        aria-label={label}
        title={label}
        data-window-strip-arrow={direction === 1 ? 'next' : 'previous'}
        className={cn(
          'text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring/50 inline-flex size-7 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-30 motion-safe:transition-[background-color,color,opacity] motion-safe:duration-150 pointer-coarse:hidden',
          !compact && 'max-sm:hidden'
        )}
      >
        <Icon className="size-4 rtl:-scale-x-100" aria-hidden />
      </button>
    );
  };

  const modeMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${t('windowStripMode')}: ${modeLabel}`}
        title={compact ? t('windowStripMode') : undefined}
        data-window-strip-mode={mode}
        className={cn(
          'focus-visible:ring-ring/50 shrink-0 outline-none focus-visible:ring-2 motion-safe:transition-colors motion-safe:duration-150',
          compact
            ? 'border-border bg-card text-muted-foreground hover:text-foreground hover:bg-muted inline-flex size-7 items-center justify-center rounded-full border'
            : 'text-muted-foreground hover:text-foreground inline-flex items-center gap-0.5 self-start rounded-md text-xs font-medium pointer-coarse:min-h-9'
        )}
      >
        {compact ? <ListFilter className="size-3.5" aria-hidden /> : (
          <>
            {modeLabel}
            <ChevronDown className="size-3.5" aria-hidden />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={compact ? 'end' : 'start'} className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t('windowStripMode')}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={mode} onValueChange={(value) => isStripMode(value) && value !== mode && onModeChange(value)}>
            {STRIP_MODES.map((value) => (
              <DropdownMenuRadioItem key={value} value={value} data-strip-mode-option={value}>
                {t(MODE_LABEL[value])}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <p className="text-muted-foreground px-2.5 py-1.5 text-xs leading-snug">{t('windowStripHint')}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const strip =
    count === 0 ? (
      <p data-window-strip-empty className="text-muted-foreground min-w-0 truncate text-xs">
        {t('windowStripEmpty', { mode })}
      </p>
    ) : (
      <div className="flex min-w-0 items-center gap-1.5">
        {pages > 1 && arrow(-1)}
        <div
          ref={viewportRef}
          onScroll={onScroll}
          style={{ width: shown * stride - GAP }}
          className="shrink-0 snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <ul className="flex w-max" style={{ gap: GAP }} onKeyDown={onKeyDown}>
            {items.map((item, index) => (
              <StripAvatar
                key={item.conversation.id}
                item={item}
                index={index}
                pageStart={index % perPage === 0}
                tabbable={index === focused}
                active={item.conversation.id === activeConversationId}
                compact={compact}
                width={slot}
                onSelect={() => {
                  setFocusIndex(index);
                  onSelect(item.conversation);
                }}
              />
            ))}
            {/* The last page keeps whole-page width, so paging always lands on a page's first avatar. */}
            {pages * perPage > count && <li aria-hidden className="shrink-0" style={{ width: (pages * perPage - count) * stride - GAP }} />}
          </ul>
        </div>
        {pages > 1 && arrow(1)}
      </div>
    );

  return (
    <div
      ref={rootRef}
      data-window-strip
      data-support-area="inbox.conversation-list.window-strip"
      role="group"
      aria-label={t('windowStrip', { mode: modeLabel })}
      data-compact={compact ? '' : undefined}
      className={cn('flex max-w-full min-w-0', compact ? 'items-center gap-1.5' : 'flex-col gap-1.5', noRoom && 'hidden')}
    >
      {/* In the header the button follows the avatars; on a phone the label is their title, above. */}
      {!compact && modeMenu}
      {strip}
      {compact && modeMenu}
      <span aria-live="polite" className="sr-only">
        {pages > 1 ? t('windowStripPage', { page: current + 1, count: pages }) : ''}
      </span>
    </div>
  );
}

/** One avatar: a 36px face in a 44px ring that drains as the 24-hour window runs out. */
function StripAvatar({
  item,
  index,
  pageStart,
  tabbable,
  active,
  compact,
  width,
  onSelect,
}: {
  item: StripItem;
  index: number;
  pageStart: boolean;
  tabbable: boolean;
  active: boolean;
  compact: boolean;
  width: number;
  onSelect: () => void;
}) {
  const t = useTranslations('Inbox.conversationList');
  const { conversation, pinned: isPinned, window: w } = item;
  const { label: known, hasName } = stripContactName(conversation);
  const name = known ?? t(conversationChannel(conversation) === 'messenger' ? 'facebookUser' : 'windowStripUnknown');
  const left = w ? shortTimeLeft(w.remainingMs) : null;
  const urgency = w ? windowUrgency(w.remainingMs) : null;
  const label = isPinned
    ? left ? t('windowStripPinnedItem', { name, time: left }) : t('windowStripPinned', { name })
    : left ? t('windowStripItem', { name, time: left }) : name;
  const detail = [isPinned ? t('pinned') : null, left ? t('windowLeft', { time: left }) : null].filter(Boolean).join(' · ');
  return (
    <li data-strip-pinned={isPinned ? '' : undefined} className={cn('shrink-0', pageStart && 'snap-start')} style={{ width }}>
      <Tooltip>
        <TooltipTrigger
          delay={300}
          render={
            <button
              type="button"
              onClick={onSelect}
              tabIndex={tabbable ? 0 : -1}
              aria-current={active ? 'true' : undefined}
              aria-label={label}
              data-strip-index={index}
              data-strip-active={active ? '' : undefined}
              className="group focus-visible:ring-ring/50 flex w-full flex-col items-center gap-1 rounded-xl py-0.5 outline-none focus-visible:ring-2"
            />
          }
        >
          <span className={cn('relative grid size-11 place-items-center rounded-full', active && 'bg-primary/10')}>
            <svg viewBox="0 0 44 44" className="absolute inset-0 -rotate-90" aria-hidden>
              <circle cx="22" cy="22" r="21" fill="none" strokeWidth="1" className={active ? 'stroke-primary/40' : 'stroke-border'} />
              {w && urgency && (
                <circle
                  cx="22"
                  cy="22"
                  r="21"
                  fill="none"
                  strokeWidth="2"
                  strokeLinecap="round"
                  pathLength={100}
                  strokeDasharray={`${Math.max(2, w.share * 100)} 100`}
                  className={RING[urgency]}
                />
              )}
            </svg>
            <span
              className={cn(
                'grid size-9 place-items-center rounded-full text-xs font-semibold motion-safe:transition-transform motion-safe:duration-150 motion-safe:group-hover:scale-[1.04]',
                hasName ? avatarTone(name) : 'bg-muted text-muted-foreground'
              )}
            >
              {hasName ? initials(name) : <UserRound className="size-[18px]" strokeWidth={1.75} aria-hidden />}
            </span>
            <ChannelGlyph channel={conversationChannel(conversation)} className="ring-background absolute -top-0.5 -end-0.5 size-3.5 ring-2" />
            {isPinned && (
              // A light badge at the bottom-left (the channel sits top-right): the accent pin on white.
              <span
                aria-hidden
                data-strip-pin
                className="bg-card text-primary ring-background absolute -bottom-0.5 -start-0.5 grid size-4 place-items-center rounded-full shadow-[0_1px_3px_rgb(0_0_0/0.18)] ring-2"
              >
                <Pin className="size-2.5 rotate-45 fill-current" strokeWidth={2.25} />
              </span>
            )}
          </span>
          {!compact && (
            <span className={cn('w-full truncate text-center text-[11px] leading-none', active ? 'text-primary font-medium' : 'text-foreground')}>
              {hasName ? name.split(' ')[0] : name}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent side="bottom" className="flex-col items-start gap-0.5">
          <span className="font-medium">{name}</span>
          {detail && <span className="opacity-70">{detail}</span>}
        </TooltipContent>
      </Tooltip>
    </li>
  );
}

/** A ring around an avatar that drains as the 24-hour window runs out. */
export function WindowRing({ share, urgency }: { share: number; urgency: WindowUrgency }) {
  return (
    <svg viewBox="0 0 44 44" className="pointer-events-none absolute -inset-[3px] size-[46px] -rotate-90" aria-hidden data-window-ring>
      <circle cx="22" cy="22" r="20.5" fill="none" strokeWidth="2" className="stroke-border" />
      <circle
        cx="22"
        cy="22"
        r="20.5"
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray={`${Math.max(2, share * 100)} 100`}
        className={cn(RING[urgency], 'transition-[stroke-dasharray] duration-700')}
      />
    </svg>
  );
}
