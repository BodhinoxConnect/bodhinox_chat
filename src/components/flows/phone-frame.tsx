'use client';

/**
 * A phone around a chat, for the flow preview and the template detail view.
 * WhatsApp draws a dark chat, Instagram a light Direct thread. The phone is a
 * deliberate picture of a handset, so its colours are fixed rather than
 * themed: it reads the same in light and dark mode. PHONE_SKIN and Handset are
 * the mode-following handset the Instagram guided-setup screens and ui/phone-frame
 * draw (the flow preview moves onto them with the flow editor redesign).
 */

import type { ReactNode } from 'react';
import { BatteryFull, Signal, Wifi } from 'lucide-react';
import { cn } from '@/lib/utils';

export type PhoneChannel = 'whatsapp' | 'instagram';

/** Each chat's colours, light first, then dark (the app's mode). */
export const PHONE_SKIN = {
  whatsapp: {
    screen: 'bg-[#efeae2] text-[#111] dark:bg-[#0b141a] dark:text-white',
    bar: 'bg-white dark:bg-[#1f2c34]',
    muted: 'text-black/55 dark:text-white/60',
    line: 'border-black/10 dark:border-white/10',
    icon: 'text-black/70 dark:text-white/85',
    home: 'bg-black/80 dark:bg-white/70',
    // A faint dotted wallpaper, as a chat background has.
    wallpaper: 'bg-[#efeae2] [background-image:radial-gradient(rgba(0,0,0,0.05)_1px,transparent_1px)] [background-size:14px_14px] dark:bg-[#0b141a] dark:[background-image:radial-gradient(rgba(255,255,255,0.045)_1px,transparent_1px)]',
    chip: 'bg-white text-black/60 shadow-sm dark:bg-[#1f2c34] dark:text-white/70 dark:shadow-none',
    /** The business's bubble and its tail. */
    incoming: 'bg-white text-[#111] shadow-sm dark:bg-[#202c33] dark:text-white dark:shadow-none',
    incomingTail: 'border-t-white dark:border-t-[#202c33]',
    /** The customer's bubble and its tail. */
    outgoing: 'bg-[#d9fdd3] text-[#111] dark:bg-[#005c4b] dark:text-white',
    outgoingTail: 'border-t-[#d9fdd3] dark:border-t-[#005c4b]',
    action: 'text-[#027eb5] dark:text-[#53bdeb]',
    inset: 'bg-black/5 text-black/55 dark:bg-white/10 dark:text-white/70',
    hover: 'hover:bg-black/5 dark:hover:bg-white/5',
    field: 'bg-white text-black placeholder:text-black/45 dark:bg-[#1f2c34] dark:text-white dark:placeholder:text-white/45',
    dot: 'bg-black/35 dark:bg-white/50',
    choice: 'border-black/15 text-black hover:bg-black/5 dark:border-white/20 dark:text-white dark:hover:bg-white/10',
  },
  instagram: {
    screen: 'bg-white text-[#111] dark:bg-black dark:text-white',
    bar: 'bg-white dark:bg-black',
    muted: 'text-black/55 dark:text-white/55',
    line: 'border-black/10 dark:border-white/10',
    icon: 'text-black/80 dark:text-white/90',
    home: 'bg-black/80 dark:bg-white/70',
    wallpaper: 'bg-white dark:bg-black',
    chip: 'bg-black/[0.05] text-black/55 dark:bg-white/10 dark:text-white/55',
    incoming: 'bg-[#efefef] text-[#111] dark:bg-[#262626] dark:text-white',
    incomingTail: '',
    outgoing: 'bg-gradient-to-br from-violet-600 to-fuchsia-500 text-white',
    outgoingTail: '',
    action: 'text-[#0b62d6] dark:text-[#4aa3ff]',
    inset: 'bg-white text-black/55 dark:bg-white/10 dark:text-white/60',
    hover: 'hover:bg-black/5 dark:hover:bg-white/5',
    field: 'bg-black/[0.05] text-black placeholder:text-black/45 dark:bg-white/10 dark:text-white dark:placeholder:text-white/45',
    dot: 'bg-black/35 dark:bg-white/50',
    choice: 'border-black/15 text-black hover:bg-black/5 dark:border-white/20 dark:text-white dark:hover:bg-white/10',
  },
} as const;

/**
 * The bare handset: the frame, the status bar round the camera island and the
 * home indicator, with the screen between them. PhoneFrame draws a chat in
 * it; the Instagram screens draw a post, its comments or Direct.
 */
export function Handset({ channel, children, className, label }: {
  channel: PhoneChannel;
  children: ReactNode;
  className?: string;
  /** The accessible name, when the handset is a labelled group. */
  label?: string;
}) {
  const skin = PHONE_SKIN[channel];
  return (
    <div
      data-phone={channel}
      role={label ? 'group' : undefined}
      aria-label={label}
      className={cn(
        'relative flex h-[632px] w-[304px] max-w-full shrink-0 flex-col overflow-hidden rounded-[46px] border-[10px] border-[#111] shadow-2xl ring-1 ring-black/40',
        skin.screen,
        className,
      )}
    >
      {/* Status bar round the camera island. */}
      <div aria-hidden className={cn('relative flex h-9 shrink-0 items-center justify-between px-6 pt-1 text-[12px] font-semibold', skin.bar)}>
        <span className="tabular-nums">9:41</span>
        <span className="absolute top-1.5 left-1/2 h-[22px] w-[84px] -translate-x-1/2 rounded-full bg-black" />
        <span className="flex items-center gap-1">
          <Signal className="size-3.5" strokeWidth={2.5} />
          <Wifi className="size-3.5" strokeWidth={2.5} />
          <BatteryFull className="size-[18px]" strokeWidth={2} />
        </span>
      </div>

      {children}

      {/* Home indicator. */}
      <div aria-hidden className={cn('flex h-5 shrink-0 items-center justify-center', skin.bar)}>
        <span className={cn('h-1 w-28 rounded-full', skin.home)} />
      </div>
    </div>
  );
}

export function PhoneFrame({ channel, title, subtitle, children, footer, footerClassName, className, live = false, compact = false }: {
  channel: PhoneChannel;
  /** The business name in the chat header. */
  title: string;
  subtitle: string;
  children: ReactNode;
  /** Below the messages: the customer's reply box or choices. */
  footer?: ReactNode;
  /** Overrides for the footer's box (a sheet that fills it edge to edge). */
  footerClassName?: string;
  className?: string;
  /** Announce new messages (the interactive Preview); static phones stay quiet. */
  live?: boolean;
  /** The smaller handset beside a dialog's form (Inbox send dialogs): narrower, as tall as a short window allows, thinner bezel. */
  compact?: boolean;
}) {
  const dark = channel === 'whatsapp';
  return (
    <div
      data-phone={channel}
      className={cn(
        'flex h-[min(632px,100%)] w-[304px] max-w-full shrink-0 flex-col overflow-hidden rounded-[42px] border-[10px] border-black shadow-2xl',
        dark ? 'bg-[#222a33] text-white' : 'bg-white text-[#111]',
        compact && 'h-[min(500px,calc(100dvh-12rem))] w-[260px] rounded-[38px] border-[8px]',
        className,
      )}
    >
      <div className="flex shrink-0 justify-center pt-2.5" aria-hidden>
        <span className={cn('h-1.5 w-16 rounded-full', dark ? 'bg-white/15' : 'bg-black/10')} />
      </div>
      <div className="flex shrink-0 items-center gap-3 px-5 pb-3 pt-4">
        <PhoneAvatar channel={channel} large />
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold leading-tight">{title}</p>
          <p className={cn('truncate text-[13px]', dark ? 'text-white/55' : 'text-black/60')}>{subtitle}</p>
        </div>
      </div>
      <div className={cn('h-px shrink-0', dark ? 'bg-white/10' : 'bg-black/10')} />
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-4" aria-live={live ? "polite" : undefined}>
        {children}
      </div>
      {footer && <div className={cn('shrink-0 border-t px-3 py-3', dark ? 'border-white/10' : 'border-black/10', footerClassName)}>{footer}</div>}
    </div>
  );
}

/** The business's round avatar beside its messages (with its first letter when the name is known). */
export function PhoneAvatar({ channel, large = false, initial }: { channel: PhoneChannel; large?: boolean; initial?: string }) {
  const letter = initial?.trim().slice(0, 1).toUpperCase();
  return (
    <span aria-hidden className={cn('flex shrink-0 items-center justify-center rounded-full font-semibold text-white', large ? 'h-9 w-9 text-[14px]' : 'h-7 w-7 text-[11px]',
      channel === 'whatsapp' ? 'bg-[#8b95a1]' : 'bg-gradient-to-br from-amber-400 via-pink-500 to-violet-600')}>
      {letter}
    </span>
  );
}
