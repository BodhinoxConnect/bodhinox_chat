'use client';

import { useEffect, useRef } from 'react';
import { Loader2, Star } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import type { StarredMessage } from './chat-tools-api';
import { StarredRow } from './starred-row';
import { ToolPanel } from './tool-panel';

export function StarredPanel({ rows, revision = 0, status, contactLabel, onRetry, onOpen, onUnstar, onClose }: {
  rows: readonly StarredMessage[];
  /** Grows when a message of the chat was hidden or deleted: the stars are read again. */
  revision?: number;
  status: 'loading' | 'ready' | 'error';
  contactLabel: string;
  onRetry: () => void;
  onOpen: (messageId: string) => void;
  onUnstar: (messageId: string) => void;
  onClose: () => void;
}) {
  const t = useTranslations('ChatTools');
  const tThread = useTranslations('Inbox.messageThread');
  const tUi = useTranslations('UiPrimitives');
  const read = useRef(revision);
  useEffect(() => {
    if (read.current === revision) return;
    read.current = revision;
    onRetry();
  }, [revision, onRetry]);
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
            <StarredRow
              key={row.message_id}
              row={row}
              title={row.sender_type === 'customer' ? contactLabel : tThread('senderTeam')}
              onOpen={() => onOpen(row.message_id)}
              onUnstar={() => onUnstar(row.message_id)}
            />
          ))}
        </ul>
      </div>
    </ToolPanel>
  );
}
