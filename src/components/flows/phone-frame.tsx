'use client';

/**
 * A phone around a chat, for the flow preview, rule preview and the template
 * views. It reads as a real handset: a status bar (time, signal, Wi-Fi,
 * battery) round the camera island, the chat's header (back, the business's
 * avatar and name, call buttons), a chat background, a "Today" chip, the
 * message bar and the home indicator. WhatsApp draws its dark chat,
 * Instagram a light Direct thread. The phone is a deliberate picture of a
 * handset, so its colours are fixed rather than themed: it reads the same in
 * light and dark mode. Everything but the messages is decorative.
 */

import type { ReactNode } from 'react';
import {
  BatteryFull, Camera, ChevronLeft, EllipsisVertical, Image as ImageIcon, Mic, Paperclip, Phone, Signal, Smile, Sticker, Video, Wifi,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

export type PhoneChannel = 'whatsapp' | 'instagram';

/** The fixed handset colours for each chat. */
const SKIN = {
  whatsapp: {
    screen: 'bg-[#0b141a] text-white',
    bar: 'bg-[#1f2c34]',
    muted: 'text-white/60',
    line: 'border-white/10',
    // A faint dotted wallpaper, as a chat background has.
    wallpaper: 'bg-[#0b141a] [background-image:radial-gradient(rgba(255,255,255,0.045)_1px,transparent_1px)] [background-size:14px_14px]',
    chip: 'bg-[#1f2c34] text-white/70',
  },
  instagram: {
    screen: 'bg-white text-[#111]',
    bar: 'bg-white',
    muted: 'text-black/55',
    line: 'border-black/10',
    wallpaper: 'bg-white',
    chip: 'bg-black/[0.05] text-black/55',
  },
} as const;

export function PhoneFrame({ channel, title, subtitle, children, footer, footerClassName, className, live = false }: {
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
}) {
  const t = useTranslations('PhoneFrame');
  const skin = SKIN[channel];
  const wa = channel === 'whatsapp';
  return (
    <div
      data-phone={channel}
      className={cn(
        'relative flex h-[min(632px,100%)] w-[304px] max-w-full shrink-0 flex-col overflow-hidden rounded-[46px] border-[10px] border-[#111] shadow-2xl ring-1 ring-black/40',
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

      {/* The chat's header: back, avatar and name, call buttons. */}
      <div className={cn('flex shrink-0 items-center gap-2 border-b px-2 pt-1 pb-2', skin.bar, skin.line)}>
        <ChevronLeft aria-hidden className={cn('size-6 shrink-0', wa ? 'text-white/85' : 'text-black/80')} />
        <PhoneAvatar channel={channel} large initial={title} />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold leading-tight">{title}</p>
          <p className={cn('truncate text-[11px]', skin.muted)}>{subtitle}</p>
        </div>
        <span aria-hidden className={cn('flex shrink-0 items-center gap-3 pr-1', wa ? 'text-white/85' : 'text-black/80')}>
          <Video className="size-[18px]" />
          <Phone className="size-4" />
          {wa && <EllipsisVertical className="-ml-1 size-[18px]" />}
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

      {/* Home indicator. */}
      <div aria-hidden className={cn('flex h-5 shrink-0 items-center justify-center', skin.bar)}>
        <span className={cn('h-1 w-28 rounded-full', wa ? 'bg-white/70' : 'bg-black/80')} />
      </div>
    </div>
  );
}

/** The customer's message bar, drawn when the preview has no reply box of its own. Decorative. */
function MessageBar({ channel, placeholder }: { channel: PhoneChannel; placeholder: string }) {
  if (channel === 'whatsapp') {
    return (
      <div aria-hidden className="flex shrink-0 items-center gap-1.5 bg-[#0b141a] px-2 pt-1.5 pb-1">
        <span className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full bg-[#1f2c34] px-3 text-white/55">
          <Smile className="size-[18px] shrink-0" />
          <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
          <Paperclip className="size-4 shrink-0 -rotate-45" />
          <Camera className="size-[18px] shrink-0" />
        </span>
        <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-[#00a884] text-[#0b141a]">
          <Mic className="size-[18px]" />
        </span>
      </div>
    );
  }
  return (
    <div aria-hidden className="shrink-0 bg-white px-2 pt-1.5 pb-1">
      <span className="flex h-10 items-center gap-2 rounded-full bg-black/[0.05] pr-3 pl-1 text-black/55">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[#3797f0] text-white"><Camera className="size-4" /></span>
        <span className="min-w-0 flex-1 truncate text-[13px]">{placeholder}</span>
        <Mic className="size-[18px] shrink-0 text-black/80" />
        <ImageIcon className="size-[18px] shrink-0 text-black/80" />
        <Sticker className="size-[18px] shrink-0 text-black/80" />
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
