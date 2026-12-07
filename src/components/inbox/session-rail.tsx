'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pin } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { Conversation } from '@/types';
import { getSessionWindow } from '@/lib/inbox/session';
import { conversationChannel } from '@/components/inbox/channel-badge';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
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

/** The most open windows the strip shows. */
export const WINDOW_STRIP_MAX = 10;

/**
 * A strip of avatars: the member's pinned chats first (with a pin), then the chats waiting
 * on a reply while their window is open, the ten closest to closing first. Hidden when
 * there are neither.
 */
export function WindowStrip({
  conversations,
  pinned = [],
  now,
  activeConversationId,
  onSelect,
  compact = false,
}: {
  conversations: Conversation[];
  /** The member's pinned chats, in pin order; always shown first. */
  pinned?: Conversation[];
  now: number;
  activeConversationId: string | null;
  onSelect: (conversation: Conversation) => void;
  /** In the 60px app header: the rings only; the name stays in the label and tooltip. */
  compact?: boolean;
}) {
  const t = useTranslations('Inbox.conversationList');
  const waiting = useMemo(
    () =>
      conversations
        .map((conversation) => ({ conversation, w: rowWindow(conversation.last_customer_message_at, now) }))
        .filter((x): x is { conversation: Conversation; w: NonNullable<ReturnType<typeof rowWindow>> } => x.w !== null)
        // Only chats waiting on your reply (the customer wrote last), the window closing soonest first:
        // the ones you are about to lose, not the ones you already answered.
        .filter(({ conversation }) => {
          const customerAt = conversation.last_customer_message_at;
          const replyAt = conversation.last_reply_at;
          return !!customerAt && (!replyAt || new Date(replyAt).getTime() < new Date(customerAt).getTime());
        })
        .sort((a, b) => a.w.remainingMs - b.w.remainingMs)
        .slice(0, WINDOW_STRIP_MAX),
    [conversations, now]
  );
  // Pinned first (a closed window shows a plain ring), then the waiting chats not already pinned.
  const open = useMemo(() => {
    const pinnedIds = new Set(pinned.map((c) => c.id));
    return [
      ...pinned.map((conversation) => ({ conversation, w: rowWindow(conversation.last_customer_message_at, now), pinned: true })),
      ...waiting.filter(({ conversation }) => !pinnedIds.has(conversation.id)).map((x) => ({ ...x, pinned: false })),
    ];
  }, [pinned, waiting, now]);
  // Arrows at both ends when the avatars do not all fit: nothing is cut or faded,
  // and each arrow is dimmed once that end is reached.
  const listRef = useRef<HTMLUListElement>(null);
  const [edges, setEdges] = useState({ overflow: false, start: true, end: true });
  // The list is sized to whole avatars, so none shows cut in half beside an arrow.
  const stride = (compact ? 48 : 56) + 6;
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const measure = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    setEdges({ overflow, start: el.scrollLeft <= 1, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 });
  }, []);
  const fit = useCallback(() => {
    const room = listRef.current?.parentElement?.parentElement?.clientWidth;
    if (!room) return;
    const all = open.length * stride - 6;
    // Room for every avatar: no arrows, natural width. Otherwise leave room for two arrows.
    const slots = all <= room ? open.length : Math.max(1, Math.floor((room - 2 * (28 + 6) + 6) / stride));
    setFitWidth(slots >= open.length ? null : slots * stride - 6);
  }, [open.length, stride]);
  useEffect(() => {
    const el = listRef.current;
    const room = el?.parentElement?.parentElement;
    if (!el || !room) return;
    // The observer reports both sizes once on observe, so this also takes the first measure.
    const observer = new ResizeObserver(() => {
      fit();
      measure();
    });
    observer.observe(room);
    observer.observe(el);
    return () => observer.disconnect();
  }, [fit, measure, open.length]);
  const scrollBy = (direction: 1 | -1) => {
    const el = listRef.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // A page of whole avatars at a time.
    const page = Math.max(stride, Math.floor((el.clientWidth + 6) / stride) * stride);
    el.scrollBy({ left: direction * page, behavior: reduce ? 'auto' : 'smooth' });
  };
  const arrow = (direction: 1 | -1) => {
    const Icon = direction === 1 ? ChevronRight : ChevronLeft;
    const disabled = direction === 1 ? edges.end : edges.start;
    const label = t(direction === 1 ? 'windowStripNext' : 'windowStripPrevious');
    return (
      <button
        type="button"
        onClick={() => scrollBy(direction)}
        disabled={disabled}
        aria-label={label}
        title={label}
        data-window-strip-arrow={direction === 1 ? 'next' : 'previous'}
        className="border-border bg-card text-foreground hover:bg-muted inline-flex size-7 shrink-0 items-center justify-center rounded-full border shadow-sm transition-[background-color,opacity] duration-150 disabled:pointer-events-none disabled:opacity-35"
      >
        <Icon className="size-4" aria-hidden />
      </button>
    );
  };

  if (open.length === 0) return null;

  return (
    <div data-window-strip data-support-area="inbox.conversation-list.window-strip" role="group" aria-label={t('windowStrip')} data-compact={compact ? '' : undefined} className="flex max-w-full min-w-0 items-center gap-1.5">
      {edges.overflow && arrow(-1)}
      <ul
        ref={listRef}
        onScroll={measure}
        style={fitWidth === null ? undefined : { width: fitWidth }}
        className="flex min-w-0 shrink-0 snap-x snap-mandatory gap-1.5 overflow-x-auto [scrollbar-width:none]"
      >
        {open.map(({ conversation, w, pinned: isPinned }) => {
          const contact = conversation.contact;
          const name = contact?.name || (contact ? contactHandle(contact) : '') || '?';
          const label = isPinned
            ? w ? t('windowStripPinnedItem', { name, time: w.left }) : t('windowStripPinned', { name })
            : t('windowStripItem', { name, time: w!.left });
          const isActive = conversation.id === activeConversationId;
          return (
            <li key={conversation.id} data-strip-pinned={isPinned ? '' : undefined} className="shrink-0 snap-start">
              <button
                type="button"
                onClick={() => onSelect(conversation)}
                aria-current={isActive ? 'true' : undefined}
                aria-label={label}
                title={label}
                className={cn('flex flex-col items-center gap-0.5 rounded-lg py-0.5 hover:bg-muted/60', compact ? 'w-12' : 'w-14')}
              >
                <span className="relative flex size-10 items-center justify-center">
                  <svg viewBox="0 0 44 44" className="absolute inset-0 -rotate-90" aria-hidden>
                    <circle cx="22" cy="22" r="20" fill="none" strokeWidth="3" className="stroke-border" />
                    {w && (
                      <circle
                        cx="22"
                        cy="22"
                        r="20"
                        fill="none"
                        strokeWidth="3"
                        strokeLinecap="round"
                        pathLength={100}
                        strokeDasharray={`${Math.max(2, w.share * 100)} 100`}
                        className={RING[w.urgency]}
                      />
                    )}
                  </svg>
                  <span
                    className={cn(
                      'flex size-[32px] items-center justify-center rounded-full text-[11px] font-semibold',
                      avatarTone(name),
                      isActive && 'ring-primary ring-2 ring-offset-1 ring-offset-background'
                    )}
                  >
                    {initials(name)}
                  </span>
                  <ChannelGlyph channel={conversationChannel(conversation)} className="ring-background absolute -top-0.5 -right-0.5 size-3.5 ring-2" />
                  {isPinned && (
                    // A light badge at the bottom-left (the channel sits top-right): the accent pin on white.
                    <span
                      aria-hidden
                      data-strip-pin
                      className="bg-card text-primary ring-background absolute -bottom-0.5 -left-0.5 grid size-4 place-items-center rounded-full shadow-[0_1px_3px_rgb(0_0_0/0.18)] ring-2"
                    >
                      <Pin className="size-2.5 rotate-45 fill-current" strokeWidth={2.25} />
                    </span>
                  )}
                </span>
                {!compact && <span className="text-foreground mt-0.5 w-full truncate text-center text-[11px] leading-none">{name.split(' ')[0]}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {edges.overflow && arrow(1)}
    </div>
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
