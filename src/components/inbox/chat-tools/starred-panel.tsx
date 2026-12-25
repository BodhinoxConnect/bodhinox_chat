'use client';

import { Loader2, Star, StarOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { useFormatter } from '@/lib/format/use-formatter';
import type { Message } from '@/types';
import { buildReplyPreview } from '../reply-quote';
import type { StarredMessage } from './chat-tools-api';
import { FormattedText } from './formatted-text';
import { ToolPanel } from './tool-panel';

export function StarredPanel({ rows, status, contactLabel, onRetry, onOpen, onUnstar, onClose }: {
  rows: readonly StarredMessage[];
  status: 'loading' | 'ready' | 'error';
  contactLabel: string;
  onRetry: () => void;
  onOpen: (messageId: string) => void;
  onUnstar: (messageId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tThread = useTranslations('Inbox.messageThread');
  const tBubble = useTranslations('Inbox.bubble');
  const tQuote = useTranslations('Inbox.replyQuote');
  const tUi = useTranslations('UiPrimitives');
  const format = useFormatter();
  return (
    <ToolPanel name="starred" title={t('starred')} onClose={onClose}>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" aria-busy={status === 'loading'}>
        {status === 'loading' && rows.length === 0 && (
          <p role="status" className="flex justify-center py-10">
            <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
            <span className="sr-only">{tUi('loading')}</span>
          </p>
        )}
        {status === 'error' && <InlineError onRetry={onRetry} />}
        {status === 'ready' && rows.length === 0 && <EmptyState icon={Star} title={t('starredEmpty')} body={t('starredHint')} />}
        <ul className="space-y-0.5">
          {rows.map((row) => (
            <li key={row.message_id} className="group flex items-start gap-1">
              <button
                type="button"
                onClick={() => onOpen(row.message_id)}
                className="hover:bg-muted focus-visible:bg-muted flex min-w-0 flex-1 flex-col gap-0.5 rounded-xl px-2.5 py-2 text-start transition-colors duration-150 focus-visible:outline-2"
              >
                <span className="flex w-full items-baseline justify-between gap-2">
                  <span className="truncate text-[13px] font-medium">
                    <Bdi>{row.sender_type === 'customer' ? contactLabel : tThread('senderTeam')}</Bdi>
                  </span>
                  {row.created_at && (
                    <time dateTime={row.created_at} className="text-muted-foreground shrink-0 text-[11px]">
                      {format.dateTime(new Date(row.created_at), { dateStyle: 'medium', timeStyle: 'short' })}
                    </time>
                  )}
                </span>
                {row.deleted && <span className="text-muted-foreground text-[11px] italic">{tBubble('deletedByCustomerKept')}</span>}
                <span className="customer-text text-muted-foreground line-clamp-3 text-[13px] break-words">
                  <FormattedText text={buildReplyPreview({ content_type: row.content_type, content_text: row.text } as Message, tQuote)} />
                </span>
              </button>
              <button
                type="button"
                onClick={(event) => {
                  // The row goes away: the focus moves to the next one, or to the panel's title.
                  const item = event.currentTarget.closest('li');
                  const next = item?.nextElementSibling ?? item?.previousElementSibling;
                  (next?.querySelector<HTMLElement>('button') ?? event.currentTarget.closest('aside')?.querySelector<HTMLElement>('h3'))?.focus();
                  onUnstar(row.message_id);
                }}
                aria-label={t('unstar')}
                title={t('unstar')}
                className="text-muted-foreground hover:bg-muted hover:text-foreground mt-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11"
              >
                <StarOff className="size-4" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </ToolPanel>
  );
}
