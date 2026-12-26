'use client';

// A01 (246): the member's starred messages of every chat, newest star first, page by page.
import { useEffect, useState } from 'react';
import { Loader2, Star } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { fetchStars, putStar, STARS_CHANGED, type StarredMessage } from './chat-tools-api';
import { WhatsAppFormatting } from './formatted-text';
import { StarredRow } from './starred-row';

export function StarredDialog({ open, revision = 0, onOpenChange, onOpenMessage }: {
  open: boolean;
  /** Grows when messages were hidden or removed, or a chat was: the list is read again. */
  revision?: number;
  onOpenChange: (open: boolean) => void;
  onOpenMessage: (conversationId: string, messageId: string) => void;
}) {
  const t = useTranslations('ChatTools');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-starred-dialog className="flex max-h-[76vh]! flex-col gap-2 overflow-hidden! p-0 pt-4 sm:max-w-lg" data-support-redact="">
        <DialogTitle tabIndex={-1} className="px-5 pe-12 outline-none">{t('starred')}</DialogTitle>
        {/* Mounted with the window, so every opening reads the list again. */}
        <AllStars key={revision} onOpenMessage={onOpenMessage} />
      </DialogContent>
    </Dialog>
  );
}

type Loaded = { rows: StarredMessage[]; cursor: string | null };

function AllStars({ onOpenMessage }: { onOpenMessage: (conversationId: string, messageId: string) => void }) {
  const t = useTranslations('ChatTools');
  const tThread = useTranslations('Inbox.messageThread');
  const tList = useTranslations('Inbox.conversationList');
  const tSearch = useTranslations('InboxSearch');
  const tUi = useTranslations('UiPrimitives');
  const [page, setPage] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    fetchStars(null, null).then(
      (first) => { if (live) setPage({ rows: first.messages, cursor: first.next_cursor }); },
      () => { if (live) setFailed(true); },
    );
    return () => { live = false; };
  }, [retry]);

  const loadMore = async (cursor: string) => {
    setLoadingMore(true);
    setFailed(false);
    try {
      const next = await fetchStars(null, cursor);
      setPage((prev) => {
        const known = new Set(prev?.rows.map((row) => row.message_id));
        return { rows: [...(prev?.rows ?? []), ...next.messages.filter((row) => !known.has(row.message_id))], cursor: next.next_cursor };
      });
    } catch {
      setFailed(true);
    } finally {
      setLoadingMore(false);
    }
  };

  const unstar = async (row: StarredMessage) => {
    const apply = (keep: boolean) => setPage((prev) => prev && {
      ...prev,
      rows: [...prev.rows.filter((r) => r.message_id !== row.message_id), ...(keep ? [row] : [])]
        .sort((a, b) => b.starred_at.localeCompare(a.starred_at)),
    });
    apply(false);
    try {
      await putStar(row.message_id, false);
      window.dispatchEvent(new Event(STARS_CHANGED));
    } catch {
      apply(true);
      toast.error(t('starFailed'));
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-4" aria-busy={!page && !failed}>
      {!page && !failed && (
        <p role="status" className="flex justify-center py-10">
          <Loader2 className="text-muted-foreground size-5 animate-spin" aria-hidden />
          <span className="sr-only">{tUi('loading')}</span>
        </p>
      )}
      {!page && failed && <InlineError onRetry={() => { setFailed(false); setRetry((n) => n + 1); }} />}
      {page && page.rows.length === 0 && !page.cursor && <EmptyState icon={Star} title={t('list.starredEmpty')} body={t('starredHint')} />}
      {page && (
        <ul className="space-y-0.5">
          {page.rows.map((row) => (
            <WhatsAppFormatting key={row.message_id} value={row.channel === 'whatsapp'}>
              <StarredRow
                row={row}
                title={row.contact_name ?? tList('unknown')}
                from={row.sender_type === 'customer' ? undefined : tThread('senderTeam')}
                onOpen={() => onOpenMessage(row.conversation_id, row.message_id)}
                onUnstar={() => void unstar(row)}
              />
            </WhatsAppFormatting>
          ))}
        </ul>
      )}
      {page?.cursor && (
        <div className="flex flex-col items-center gap-2 pt-3">
          {failed && <p role="alert" className="text-destructive text-center text-xs">{tUi('loadFailed')}</p>}
          <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore(page.cursor!)}>
            {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
            {tSearch('loadMore')}
          </Button>
        </div>
      )}
    </div>
  );
}
