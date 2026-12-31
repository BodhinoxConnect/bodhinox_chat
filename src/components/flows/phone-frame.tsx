'use client';

/**
 * A phone around a chat, for the flow preview, rule preview and the template
 * views, drawn as an iPhone: a metal edge with its side buttons, the black
 * bezel, a status bar round the Dynamic Island, the chat's header (back, the
 * business's avatar and name, call buttons), a chat background, a "Today"
 * chip, the app's iOS message bar and the home indicator. Its screen follows
 * the app's light and dark mode, as the customer's own phone would. Everything
 * but the messages is decorative.
 *
 * The sizes are the iPhone 17's (body 71.5 x 149.6 mm; screen 402 x 874 pt),
 * each a share of the phone's own width (cqw; 1 pt = 0.232cqw). So give a
 * phone a width only: its height and every part follow, and it never looks
 * squashed. Text keeps the app's readable sizes.
 */

import type { ReactNode } from 'react';
import {
  Camera, ChevronLeft, Image as ImageIcon, Mic, Phone, Plus, Sticker, ThumbsUp, Video,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

export type PhoneChannel = 'whatsapp' | 'instagram' | 'messenger';

/** The handset a flow of this scope is shown in; a website chat or legacy flow in the WhatsApp one. */
export const phoneChannelOf = (scope: string): PhoneChannel => (scope === 'instagram' || scope === 'messenger' ? scope : 'whatsapp');

/** The line under the business name, a Flows.builder.preview key. A website chat flow is previewed in the WhatsApp handset. */
export const phoneSubtitleKey = (scope: string) =>
  scope === 'instagram' ? 'phoneSubtitleInstagram' : scope === 'messenger' ? 'phoneSubtitleMessenger' : scope === 'webchat' ? 'phoneSubtitleWebchat' : 'phoneSubtitleWhatsapp';


/** Each chat's colours, light first, then dark (the app's mode). */
export const PHONE_SKIN = {
  whatsapp: {
    screen: 'bg-[#efeae2] text-[#111] dark:bg-[#0b141a] dark:text-white',
    bar: 'bg-white dark:bg-[#1f2c34]',
    muted: 'text-black/55 dark:text-white/60',
    line: 'border-black/10 dark:border-white/10',
    icon: 'text-black/70 dark:text-white/85',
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
  messenger: {
    screen: 'bg-white text-[#111] dark:bg-black dark:text-white',
    bar: 'bg-white dark:bg-black',
    muted: 'text-black/55 dark:text-white/55',
    line: 'border-black/10 dark:border-white/10',
    icon: 'text-[#0a7cff] dark:text-[#4aa3ff]',
    wallpaper: 'bg-white dark:bg-black',
    chip: 'bg-black/[0.05] text-black/55 dark:bg-white/10 dark:text-white/55',
    incoming: 'bg-[#f0f0f0] text-[#111] dark:bg-[#303030] dark:text-white',
    incomingTail: '',
    outgoing: 'bg-[#0866ff] text-white',
    outgoingTail: '',
    action: 'text-[#0064d1] dark:text-[#4aa3ff]',
    inset: 'bg-white text-black/55 dark:bg-white/10 dark:text-white/60',
    hover: 'hover:bg-black/5 dark:hover:bg-white/5',
    field: 'bg-black/[0.05] text-black placeholder:text-black/45 dark:bg-white/10 dark:text-white dark:placeholder:text-white/45',
    dot: 'bg-black/35 dark:bg-white/50',
    choice: 'border-black/15 text-black hover:bg-black/5 dark:border-white/20 dark:text-white dark:hover:bg-white/10',
  },
} as const;

/** iOS's status icons: signal, Wi-Fi and battery, solid as on the phone. */
function StatusIcons() {
  return (
    <span className="flex items-center gap-[1.4cqw]">
      <svg viewBox="0 0 18 12" className="h-[2.9cqw]" fill="currentColor">
        <rect y="8" width="3" height="4" rx="1" /><rect x="5" y="5.5" width="3" height="6.5" rx="1" />
        <rect x="10" y="3" width="3" height="9" rx="1" /><rect x="15" width="3" height="12" rx="1" />
      </svg>
      <svg viewBox="0 0 17 12" className="h-[2.9cqw]" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M1 4.6a10.6 10.6 0 0 1 15 0M3.8 7.5a6.6 6.6 0 0 1 9.4 0" />
        <path d="M8.5 12 6 9.5a3.5 3.5 0 0 1 5 0z" fill="currentColor" stroke="none" />
      </svg>
      <svg viewBox="0 0 27 13" className="h-[3.1cqw]" fill="currentColor">
        <rect x=".5" y=".5" width="23" height="12" rx="3.8" fill="none" stroke="currentColor" opacity=".4" />
        <rect x="2" y="2" width="20" height="9" rx="2.4" /><path d="M25 4.4v4.2a2.3 2.3 0 0 0 0-4.2z" opacity=".5" />
      </svg>
    </span>
  );
}

/** Status bar: the time and the icons, each centred beside the Dynamic Island. Sized by the @container round it. */
export function PhoneStatusBar({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn('relative flex h-[13cqw] shrink-0 items-start pt-[3.2cqw]', className)}>
      <span className="flex h-[8.6cqw] flex-1 items-center justify-center ps-[2cqw] text-[max(12px,3.9cqw)] font-semibold tabular-nums">9:41</span>
      <span className="h-[8.6cqw] w-[29cqw] shrink-0 rounded-full bg-black" />
      <span className="flex h-[8.6cqw] flex-1 items-center justify-center pe-[2cqw]"><StatusIcons /></span>
    </div>
  );
}

/** Home indicator, in the text's colour. */
export function PhoneHomeBar({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn('flex h-[6cqw] shrink-0 items-end justify-center pb-[1.9cqw]', className)}>
      <span className="h-[1.2cqw] w-[32cqw] rounded-full bg-current opacity-75" />
    </div>
  );
}

/** A button on the phone's metal edge: where it starts and how long it is, as shares of the phone's height. */
function SideButton({ side, className }: { side: 'left' | 'right'; className: string }) {
  return (
    <span aria-hidden className={cn('absolute w-[1cqw] bg-[#77777c] dark:bg-[#68686d]',
      side === 'left' ? '-left-[0.5cqw] rounded-l-[0.5cqw]' : '-right-[0.5cqw] rounded-r-[0.5cqw]', className)} />
  );
}

/**
 * The bare handset: the frame, the status bar round the Dynamic Island and the
 * home indicator, with the screen between them. PhoneFrame draws a chat in
 * it; the Instagram screens draw a post, its comments or Direct.
 */
export function Handset({ channel, children, className, label, fill = false, dir, bar }: {
  channel: PhoneChannel;
  children: ReactNode;
  /** The phone's width and place; the height follows from the width. */
  className?: string;
  /** The accessible name, when the handset is a labelled group. */
  label?: string;
  /** Take the parent's height instead (an interactive test chat), keeping the frame's own sizes. */
  fill?: boolean;
  dir?: 'ltr';
  /** The colours of the screen and its status and home bars, for a screen that is not a chat. */
  bar?: string;
}) {
  const skin = PHONE_SKIN[channel];
  return (
    <div
      data-phone={channel}
      dir={dir}
      role={label ? 'group' : undefined}
      aria-label={label}
      className={cn('@container relative w-[304px] max-w-full shrink-0', fill ? 'h-full min-h-0' : 'aspect-[715/1496]', className)}
    >
      <SideButton side="left" className="top-[17.5%] h-[4.2%]" />
      <SideButton side="left" className="top-[24.5%] h-[7.6%]" />
      <SideButton side="left" className="top-[33.8%] h-[7.6%]" />
      <SideButton side="right" className="top-[27.5%] h-[12.4%]" />
      {/* The metal edge, the black bezel, then the screen, one inside the other so their corners stay parallel. */}
      <div className="relative size-full rounded-[17.8cqw] bg-linear-to-br from-[#b9b9be] via-[#6e6e73] to-[#a1a1a6] p-[0.9cqw] shadow-[0_18px_40px_-12px_rgb(0_0_0/0.35)] dark:from-[#8e8e93] dark:via-[#48484a] dark:to-[#7c7c80]">
        <div className="size-full rounded-[16.9cqw] bg-black p-[2.5cqw]">
          <div className={cn('relative flex size-full flex-col overflow-hidden rounded-[14.4cqw]', bar ?? skin.screen)}>
            <PhoneStatusBar className={bar ?? skin.bar} />

            {children}

            <PhoneHomeBar className={bar ?? skin.bar} />
          </div>
        </div>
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
   * The smaller handset beside a dialog's form (Inbox send dialogs): it gets narrower with a short
   * window's height; the header keeps only the call button so the name has room.
   */
  compact?: boolean;
}) {
  const t = useTranslations('PhoneFrame');
  const skin = PHONE_SKIN[channel];
  return (
    <Handset channel={channel} className={cn(compact && 'w-[clamp(228px,calc(47.8dvh-92px),260px)]', className)}>
      {/* The chat's header: back, avatar and name, call buttons. */}
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-2 pb-2', skin.bar, skin.line)}>
        <ChevronLeft aria-hidden className={cn('size-6 shrink-0', skin.icon)} />
        <PhoneAvatar channel={channel} large initial={title} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold leading-tight">{title}</p>
          <p className={cn('truncate text-xs', skin.muted)}>{subtitle}</p>
        </div>
        <span aria-hidden className={cn('flex shrink-0 items-center gap-3 pr-1', skin.icon)}>
          {!compact && <Video className="size-[18px]" />}
          <Phone className="size-4" />
        </span>
      </div>

      {/* The messages. */}
      <div className={cn('flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-3 py-3', skin.wallpaper)} aria-live={live ? 'polite' : undefined}>
        {/* mt-auto: the chat sits at the bottom, by the message bar, as a real one does. */}
        <span aria-hidden className={cn('mx-auto mt-auto shrink-0 rounded-lg px-2.5 py-0.5 text-xs font-medium', skin.chip)}>{t('today')}</span>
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
export function MessageBar({ channel, placeholder }: { channel: PhoneChannel; placeholder: string }) {
  if (channel === 'whatsapp') {
    return (
      // WhatsApp on iPhone: add, the message field with its stickers, camera and voice.
      <div aria-hidden className={cn('flex shrink-0 items-center gap-2.5 px-3 py-1.5', PHONE_SKIN.whatsapp.bar, PHONE_SKIN.whatsapp.icon)}>
        <Plus className="size-5 shrink-0" />
        <span className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full border border-black/15 pr-2 pl-3 text-black/45 dark:border-white/15 dark:bg-white/5 dark:text-white/45">
          <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
          <Sticker className="size-4 shrink-0" />
        </span>
        <Camera className="size-5 shrink-0" />
        <Mic className="size-5 shrink-0" />
      </div>
    );
  }
  if (channel === 'messenger') {
    return (
      // Messenger on iPhone: more, camera, photos and voice, then the field with its stickers, and the thumb.
      <div aria-hidden className={cn('flex shrink-0 items-center gap-2.5 px-3 py-1.5', PHONE_SKIN.messenger.bar, PHONE_SKIN.messenger.icon)}>
        <Plus className="size-5 shrink-0" />
        <Camera className="size-5 shrink-0" />
        <ImageIcon className="size-5 shrink-0" />
        <Mic className="size-5 shrink-0" />
        <span className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-full bg-black/[0.05] pr-2 pl-3 text-black/45 dark:bg-white/10 dark:text-white/45">
          <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
          <Sticker className="size-4 shrink-0" />
        </span>
        <ThumbsUp className="size-5 shrink-0" />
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
      channel === 'whatsapp' ? 'bg-[#6b7c85]' : channel === 'messenger' ? 'bg-[#0866ff]' : 'bg-gradient-to-br from-amber-400 via-pink-500 to-violet-600')}>
      {letter}
    </span>
  );
}
