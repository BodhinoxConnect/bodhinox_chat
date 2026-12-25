'use client';

/** One chat message: plain text through React, http(s) links only, a photo or PDF, and the visitor's send state. */
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';
import type { ChatItem } from './chat-state';
import { linkify } from './linkify';
import { MessageFile } from './message-file';
import { Picture } from './picture';

/** v1.5-j: the AI's display name (null = the built-in "Assistant") and avatar address, owner content shown as plain text. */
export interface AiIdentity { name: string | null; avatarUrl: string | null }

export function MessageItem({ item, onRetry, onRenewFile, ai }: {
  item: ChatItem; onRetry?: (clientId: string) => void; onRenewFile?: (id: string) => Promise<string | null>;
  ai?: AiIdentity | null;
}) {
  const t = useTranslations('WebchatWidget');
  const mine = item.from === 'visitor';
  const aiName = ai && item.ai && !mine ? ai.name ?? t('aiDefaultName') : null;
  // A file row's text is its caption, or its own name when it has none.
  const text = item.file && (item.text === item.file.name || !item.file.url) ? '' : item.text;
  return (
    <li className={cn('flex flex-col gap-1', mine ? 'items-end' : 'items-start')} data-testid="webchat-message" data-from={item.from}>
      {aiName && ai ? (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="webchat-ai-label" aria-hidden>
          {ai.avatarUrl && <Picture src={ai.avatarUrl} size={20} className="size-5 rounded-full object-cover" testId="webchat-ai-avatar" />}
          <span>{aiName}</span>
        </span>
      ) : null}
      <span className="sr-only">{mine ? t('you') : aiName ?? t('team')}:</span>
      <div className={cn('max-w-[85%] rounded-[var(--wc-bubble)] px-3.5 py-2 text-[15px] leading-snug break-words whitespace-pre-wrap',
        mine ? 'rounded-br-[min(var(--wc-bubble),calc(var(--radius)*0.8))] bg-primary text-primary-foreground' : 'rounded-bl-[min(var(--wc-bubble),calc(var(--radius)*0.8))] bg-muted text-foreground')}>
        {item.file && <MessageFile id={item.id} file={item.file} caption={text || null} onRenew={onRenewFile} />}
        {text && <p className={item.file ? 'mt-1.5' : undefined}>{linkify(text).map((segment, index) => segment.kind === 'link'
          ? (
            <a key={index} href={segment.href} target="_blank" rel="noopener noreferrer nofollow"
              className="underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {segment.value}<span className="sr-only"> {t('linkNewTab')}</span>
            </a>
          )
          : <span key={index}>{segment.value}</span>)}</p>}
      </div>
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
