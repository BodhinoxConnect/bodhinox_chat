'use client';

/** One chat message: plain text through React, http(s) links only, and the visitor's send state. */
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import type { ChatItem } from './chat-state';
import { linkify } from './linkify';

export function MessageItem({ item, onRetry }: { item: ChatItem; onRetry?: (clientId: string) => void }) {
  const t = useTranslations('WebchatWidget');
  const mine = item.from === 'visitor';
  return (
    <li className={cn('flex flex-col gap-1', mine ? 'items-end' : 'items-start')} data-testid="webchat-message" data-from={item.from}>
      <span className="sr-only">{mine ? t('you') : t('team')}:</span>
      <p className={cn('max-w-[85%] rounded-2xl px-3.5 py-2 text-[15px] leading-snug break-words whitespace-pre-wrap',
        mine ? 'rounded-br-md bg-primary text-primary-foreground' : 'rounded-bl-md bg-muted text-foreground')}>
        {linkify(item.text).map((segment, index) => segment.kind === 'link'
          ? (
            <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer nofollow"
              className="underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {segment.value}<span className="sr-only"> {t('linkNewTab')}</span>
            </a>
          )
          : <span key={index}>{segment.value}</span>)}
      </p>
      {mine && item.state !== 'sent' && (
        <span className={cn('flex items-center gap-2 text-xs', item.state === 'failed' ? 'text-destructive' : 'text-muted-foreground')}
          data-testid="webchat-message-state">
          {item.state === 'sending' ? t('sending') : t('failed')}
          {item.state === 'failed' && item.clientId && onRetry && (
            <button type="button" className="font-medium underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => onRetry(item.clientId as string)}>{t('retry')}</button>
          )}
        </span>
      )}
      {mine && item.state === 'sent' && <span className="sr-only">{t('sent')}</span>}
    </li>
  );
}
