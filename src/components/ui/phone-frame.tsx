'use client';

/**
 * The shared phone preview for campaigns, templates, catalogue messages and the AI test chat: the same
 * iPhone as the flow and Inbox previews (flows/phone-frame) with WhatsApp's chat header and wallpaper.
 * 280px wide; its height follows from its width, and the chat area scrolls inside.
 */

import type { ReactNode, Ref } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, Phone, Video } from 'lucide-react';

import { Handset, MessageBar, PHONE_SKIN, PhoneAvatar } from '@/components/flows/phone-frame';
import { cn } from '@/lib/utils';

const skin = PHONE_SKIN.whatsapp;

export function PhoneFrame({ who, subtitle, children, footer, className, bodyRef, live = false, fill = false, chat = false }: {
  /** The business name in the chat header. */
  who: string;
  /** A small line under the name (for example "Test chat"). */
  subtitle?: ReactNode;
  children: ReactNode;
  /** Below the messages, inside the phone: a reply box or choices. */
  footer?: ReactNode;
  className?: string;
  /** The scrolling chat area, for callers that keep it scrolled to the end. */
  bodyRef?: Ref<HTMLDivElement>;
  /** Announce new messages (an interactive chat); static previews stay quiet. */
  live?: boolean;
  /** Stretch to the parent's height instead of keeping an iPhone's shape. */
  fill?: boolean;
  /** Draw a real chat's details round a static preview: the "Today" chip, the messages at the bottom, the message bar. */
  chat?: boolean;
}) {
  const t = useTranslations('PhoneFrame');
  return (
    <Handset channel="whatsapp" dir="ltr" fill={fill} className={cn('mx-auto w-full max-w-[280px]', className)}>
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
        className={cn('slim-scroll flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2.5 py-3', skin.wallpaper)}
      >
        {chat && <span aria-hidden className={cn('mx-auto mt-auto mb-1 shrink-0 rounded-lg px-2.5 py-0.5 text-xs font-medium', skin.chip)}>{t('today')}</span>}
        {children}
      </div>
      {chat && !footer && <MessageBar channel="whatsapp" placeholder={t('message')} />}
      {footer ? <div className={cn('shrink-0 border-t px-2 py-2', skin.bar, skin.line)}>{footer}</div> : null}
    </Handset>
  );
}
