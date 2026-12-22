'use client';

/**
 * A phone around a chat, for the flow preview, rule preview and the template
 * views. It reads as a real handset: a status bar (time, signal, Wi-Fi,
 * battery) round the camera island, the chat's header (back, the business's
 * avatar and name, call buttons), a chat background, a "Today" chip, the
 * message bar and the home indicator. Its screen follows the app's light and
 * dark mode, as the customer's own phone would: WhatsApp's light chat or its
 * dark one, Instagram's light Direct thread or its dark one. Everything but
 * the messages is decorative.
 *
 * The handset is one fixed size (304 x 632) and never shrinks: the column
 * beside it scrolls when the window is short.
 */

import type { ReactNode } from 'react';
import {
  BatteryFull, Camera, ChevronLeft, EllipsisVertical, Image as ImageIcon, Mic, Paperclip, Phone, Signal, Smile, Sticker, Video, Wifi,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

export type PhoneChannel = 'whatsapp' | 'instagram';

/** The line under the business name, a Flows.builder.preview key. A website chat flow is previewed in the WhatsApp handset. */
export const phoneSubtitleKey = (scope: string) =>
  scope === 'instagram' ? 'phoneSubtitleInstagram' : scope === 'webchat' ? 'phoneSubtitleWebchat' : 'phoneSubtitleWhatsapp';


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
  /** Below the messages: the customer's reply box or choices (else a message bar is drawn). */
  footer?: ReactNode;
  /** Overrides for the footer's box (a sheet that fills it edge to edge). */
  footerClassName?: string;
  className?: string;
  /** Announce new messages (the interactive Preview); static phones stay quiet. */
  live?: boolean;
  /**
   * The smaller handset beside a dialog's form (Inbox send dialogs): narrower and as tall as a short
   * window allows, with a thinner bezel; the header keeps only the call button so the name has room.
   */
  compact?: boolean;
}) {
  const t = useTranslations('PhoneFrame');
  const skin = PHONE_SKIN[channel];
  const wa = channel === 'whatsapp';
  return (
    <Handset channel={channel} className={cn(compact && 'h-[min(500px,calc(100dvh-12rem))] w-[260px] rounded-[38px] border-[8px]', className)}>
      {/* The chat's header: back, avatar and name, call buttons. */}
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-2 pt-1 pb-2', skin.bar, skin.line)}>
        <ChevronLeft aria-hidden className={cn('size-6 shrink-0', skin.icon)} />
        <PhoneAvatar channel={channel} large initial={title} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold leading-tight">{title}</p>
          <p className={cn('truncate text-[11px]', skin.muted)}>{subtitle}</p>
        </div>
        <span aria-hidden className={cn('flex shrink-0 items-center gap-3 pr-1', skin.icon)}>
          {!compact && <Video className="size-[18px]" />}
          <Phone className="size-4" />
          {wa && !compact && <EllipsisVertical className="-ml-1 size-[18px]" />}
        </span>
      </div>

      {/* The messages. */}
      <div className={cn('flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3', skin.wallpaper)} aria-live={live ? 'polite' : undefined}>
        {/* mt-auto: the chat sits at the bottom, by the message bar, as a real one does. */}
        <span aria-hidden className={cn('mx-auto mt-auto shrink-0 rounded-lg px-2.5 py-0.5 text-[10.5px] font-medium', skin.chip)}>{t('today')}</span>
        {children}
      </div>

      {footer ? (
        <div className={cn('shrink-0 border-t px-3 py-3', skin.line, skin.bar, footerClassName)}>{footer}</div>
      ) : (
        <MessageBar channel={channel} placeholder={t('message')} />
      )}
    </Handset>
  );
}

/** The customer's message bar, drawn when the preview has no reply box of its own. Decorative. */
function MessageBar({ channel, placeholder }: { channel: PhoneChannel; placeholder: string }) {
  if (channel === 'whatsapp') {
    return (
      <div aria-hidden className="flex shrink-0 items-center gap-1.5 bg-[#efeae2] px-2 pt-1.5 pb-1 dark:bg-[#0b141a]">
        <span className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full bg-white px-3 text-black/55 dark:bg-[#1f2c34] dark:text-white/55">
          <Smile className="size-[18px] shrink-0" />
          <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
          <Paperclip className="size-4 shrink-0 -rotate-45" />
          <Camera className="size-[18px] shrink-0" />
        </span>
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#00a884] text-white dark:text-[#0b141a]">
          <Mic className="size-[18px]" />
        </span>
      </div>
    );
  }
  return (
    <div aria-hidden className="shrink-0 bg-white px-2 pt-1.5 pb-1 dark:bg-black">
      <span className="flex h-10 items-center gap-2 rounded-full bg-black/[0.05] pr-3 pl-1 text-black/55 dark:bg-white/10 dark:text-white/55">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[#3797f0] text-white"><Camera className="size-4" /></span>
        <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
        <Mic className="size-[18px] shrink-0 text-black/80 dark:text-white/90" />
        <ImageIcon className="size-[18px] shrink-0 text-black/80 dark:text-white/90" />
        <Sticker className="size-[18px] shrink-0 text-black/80 dark:text-white/90" />
      </span>
    </div>
  );
}

/** The business's round avatar beside its messages (with its first letter when the name is known). */
export function PhoneAvatar({ channel, large = false, initial }: { channel: PhoneChannel; large?: boolean; initial?: string }) {
  const letter = initial?.trim().slice(0, 1).toUpperCase();
  return (
    <span aria-hidden className={cn('flex shrink-0 items-center justify-center rounded-full font-semibold text-white', large ? 'size-9 text-[14px]' : 'size-7 text-[11px]',
      channel === 'whatsapp' ? 'bg-[#6b7c85]' : 'bg-gradient-to-br from-amber-400 via-pink-500 to-violet-600')}>
      {letter}
    </span>
  );
}
