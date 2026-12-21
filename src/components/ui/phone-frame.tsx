'use client';

/**
 * The shared phone preview for campaigns, templates, catalogue messages and the AI test chat: the same
 * handset as the flow and Inbox previews (flows/phone-frame) — dark bezel, status bar round the camera
 * island, WhatsApp's chat header and wallpaper, home indicator. Its chat area is a phone-shaped 460px that
 * scrolls (or fills its parent with `fill`), close to the flow preview's 632px handset.
 */

import type { ReactNode, Ref } from 'react';
import { useTranslations } from 'next-intl';
import { BatteryFull, ChevronLeft, Phone, Signal, Video, Wifi } from 'lucide-react';

import { MessageBar, PHONE_SKIN, PhoneAvatar } from '@/components/flows/phone-frame';
import { cn } from '@/lib/utils';

const skin = PHONE_SKIN.whatsapp;

export function PhoneFrame({ who, subtitle, children, footer, className, bodyClassName, bodyRef, live = false, fill = false, chat = false }: {
  /** The business name in the chat header. */
  who: string;
  /** A small line under the name (for example "Test chat"). */
  subtitle?: ReactNode;
  children: ReactNode;
  /** Below the messages, inside the phone: a reply box or choices. */
  footer?: ReactNode;
  className?: string;
  bodyClassName?: string;
  /** The scrolling chat area, for callers that keep it scrolled to the end. */
  bodyRef?: Ref<HTMLDivElement>;
  /** Announce new messages (an interactive chat); static previews stay quiet. */
  live?: boolean;
  /** Stretch to the parent's height instead of sizing to the messages. */
  fill?: boolean;
  /** Draw a real chat's details round a static preview: the "Today" chip, the messages at the bottom, the message bar. */
  chat?: boolean;
}) {
  const t = useTranslations('PhoneFrame');
  return (
    <div data-phone="whatsapp" dir="ltr" className={cn(
      'mx-auto flex w-full max-w-[280px] flex-col overflow-hidden rounded-[40px] border-[8px] border-[#111] shadow-xl ring-1 ring-black/40',
      skin.screen, fill && 'h-full min-h-0', className,
    )}>
      {/* Status bar round the camera island. */}
      <div aria-hidden className={cn('relative flex h-7 shrink-0 items-center justify-between px-5 text-xs font-semibold', skin.bar)}>
        <span className="tabular-nums">9:41</span>
        <span className="absolute top-1 left-1/2 h-[18px] w-[70px] -translate-x-1/2 rounded-full bg-black" />
        <span className="flex items-center gap-0.5">
          <Signal className="size-3" strokeWidth={2.5} />
          <Wifi className="size-3" strokeWidth={2.5} />
          <BatteryFull className="size-4" strokeWidth={2} />
        </span>
      </div>
      {/* The chat's header: back, the business's avatar and name, call buttons. */}
      <div className={cn('flex shrink-0 items-center gap-1.5 border-b px-1.5 pb-2', skin.bar, skin.line)}>
        <ChevronLeft aria-hidden className={cn('size-5 shrink-0', skin.icon)} />
        <PhoneAvatar channel="whatsapp" initial={who} />
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13px] font-semibold">{who}</span>
          {subtitle ? <span className={cn('block truncate text-xs', skin.muted)}>{subtitle}</span> : null}
        </span>
        <span aria-hidden className={cn('flex shrink-0 items-center gap-2.5 pe-1', skin.icon)}>
          <Video className="size-4" />
          <Phone className="size-3.5" />
        </span>
      </div>
      <div
        ref={bodyRef}
        aria-live={live ? 'polite' : undefined}
        className={cn('slim-scroll flex flex-col gap-1 overflow-y-auto px-2.5 py-3', skin.wallpaper,
          fill ? 'min-h-0 flex-1' : 'h-[460px]', bodyClassName)}
      >
        {chat && <span aria-hidden className={cn('mx-auto mt-auto mb-1 shrink-0 rounded-lg px-2.5 py-0.5 text-xs font-medium', skin.chip)}>{t('today')}</span>}
        {children}
      </div>
      {chat && !footer && <MessageBar channel="whatsapp" placeholder={t('message')} />}
      {footer ? <div className={cn('shrink-0 border-t px-2 py-2', skin.bar, skin.line)}>{footer}</div> : null}
      {/* Home indicator. */}
      <div aria-hidden className={cn('flex h-4 shrink-0 items-center justify-center', skin.bar)}>
        <span className={cn('h-1 w-24 rounded-full', skin.home)} />
      </div>
    </div>
  );
}
