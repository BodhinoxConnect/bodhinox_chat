'use client';

import { StarOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Bdi } from '@/components/ui/bdi';
import { useFormatter } from '@/lib/format/use-formatter';
import type { Message } from '@/types';
import { buildReplyPreview } from '../reply-quote';
import type { StarredMessage } from './chat-tools-api';
import { FormattedText } from './formatted-text';

/** One starred message, in the chat's panel and in the list over all chats. `from`: who wrote it, before the text. */
export function StarredRow({ row, title, from, onOpen, onUnstar }: {
  row: StarredMessage;
  title: string;
  from?: string;
  onOpen: () => void;
  onUnstar: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tBubble = useTranslations('Inbox.bubble');
  const tQuote = useTranslations('Inbox.replyQuote');
  const format = useFormatter();
  return (
    <li className="group flex items-start gap-1">
      <button
        type="button"
        onClick={onOpen}
        className="hover:bg-muted focus-visible:bg-muted flex min-w-0 flex-1 flex-col gap-0.5 rounded-xl px-2.5 py-2 text-start transition-colors duration-150 focus-visible:outline-2"
      >
        <span className="flex w-full items-baseline justify-between gap-2">
          {/* The name itself is cut, at its own end: a Latin name on an Arabic page keeps its start. */}
          <Bdi className="min-w-0 truncate text-[13px] font-medium">{title}</Bdi>
          {row.created_at && (
            <time dateTime={row.created_at} className="text-muted-foreground shrink-0 text-[11px]">
              {format.dateTime(new Date(row.created_at), { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
          )}
        </span>
        {row.deleted && <span className="text-muted-foreground text-[11px] italic">{tBubble('deletedByCustomerKept')}</span>}
        <span className="customer-text text-muted-foreground line-clamp-3 text-[13px] break-words">
          {from && <span className="font-medium">{from}: </span>}
          <FormattedText text={buildReplyPreview({ content_type: row.content_type, content_text: row.text } as Message, tQuote)} inline />
        </span>
      </button>
      <button
        type="button"
        onClick={(event) => {
          // The row goes away: the focus moves to the next one, or to the title.
          const item = event.currentTarget.closest('li');
          const next = item?.nextElementSibling ?? item?.previousElementSibling;
          (next?.querySelector<HTMLElement>('button') ?? event.currentTarget.closest('aside, [role="dialog"]')?.querySelector<HTMLElement>('h2, h3'))?.focus();
          onUnstar();
        }}
        aria-label={t('unstar')}
        title={t('unstar')}
        className="text-muted-foreground hover:bg-muted hover:text-foreground mt-1 inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11"
      >
        <StarOff className="size-4" aria-hidden />
      </button>
    </li>
  );
}
