'use client';

/**
 * The shared phone preview: a themed handset card with the business's name on
 * top and a chat area below. Campaigns, templates and the AI test chat draw
 * their messages inside it, so a preview looks the same everywhere. (The flow
 * builder and the Instagram screens still use their own fixed-colour handsets:
 * flows/phone-frame and instagram/android-phone.)
 */

import type { ReactNode, Ref } from 'react';
import { cn } from '@/lib/utils';

export function PhoneFrame({ who, subtitle, children, footer, className, bodyClassName, bodyRef, live = false, fill = false }: {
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
  /** Stretch to the parent's height instead of the fixed preview size. */
  fill?: boolean;
}) {
  return (
    <div className={cn('mx-auto flex w-full max-w-[270px] flex-col rounded-[28px] border border-border bg-card p-2 shadow-sm', fill && 'h-full min-h-0', className)}>
      <div className="flex shrink-0 items-center gap-2 px-2 pt-1.5 pb-2.5 text-[13px] font-semibold text-foreground">
        <span aria-hidden className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-[11px] font-bold text-primary">
          {who.slice(0, 1).toUpperCase()}
        </span>
        <span className="min-w-0 leading-tight">
          <span className="block truncate">{who}</span>
          {subtitle ? <span className="block truncate text-[11px] font-normal text-muted-foreground">{subtitle}</span> : null}
        </span>
      </div>
      <div className={cn('flex flex-col overflow-hidden rounded-[20px] bg-muted', fill && 'min-h-0 flex-1')}>
        <div
          ref={bodyRef}
          aria-live={live ? 'polite' : undefined}
          className={cn('flex flex-col gap-1 overflow-y-auto px-2.5 py-3', fill ? 'min-h-0 flex-1' : 'max-h-[400px] min-h-[200px]', bodyClassName)}
        >
          {children}
        </div>
        {footer ? <div className="shrink-0 border-t border-border/60 px-2 py-2">{footer}</div> : null}
      </div>
    </div>
  );
}
