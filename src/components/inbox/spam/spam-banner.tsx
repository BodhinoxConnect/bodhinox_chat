'use client';

// spam-a: the lines at the top of a chat: why it is in Spam, with "Not spam", and where a WhatsApp block stands. Also
// the confirm dialog of the menu's block items, which must outlive the menu. Nothing while both switches are off.
import { MessageCircleOff, ShieldAlert } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { blockError, type ThreadSpam } from './use-thread-spam';

const LINE = 'border-border bg-muted/50 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b px-3 py-2 text-[13px] @md:px-4';

export function SpamBanner({ spam, canMark, name }: { spam: ThreadSpam; canMark: boolean; name: string }) {
  const t = useTranslations('Inbox.spam');
  const state = spam.block?.state;
  const asking = spam.asking;
  return (
    <>
      {spam.isSpam && (
        <div role="status" data-spam-banner className={LINE}>
          <ShieldAlert className="size-4 shrink-0 text-orange-600 dark:text-orange-400" aria-hidden />
          <span className="min-w-0 flex-1 basis-40">
            <strong className="text-foreground font-semibold">{t(`reasons.${spam.reason ?? 'manual'}`)}</strong>
            <span className="text-muted-foreground"> {t('bannerHint')}</span>
          </span>
          {canMark && (
            <Button type="button" variant="outline" size="sm" className="h-7 shrink-0 px-2.5 text-xs pointer-coarse:h-11"
              disabled={spam.busy} onClick={() => spam.mark(false)}>
              {t('notSpam')}
            </Button>
          )}
        </div>
      )}
      {state && state !== 'none' && state !== 'unblocked' && (
        <div role="status" data-whatsapp-block-banner={state} className={LINE}>
          <MessageCircleOff className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 basis-40">
            <strong className="text-foreground font-semibold">{t(`blockStates.${state}`)}</strong>
            {state === 'failed' && <span className="text-muted-foreground"> {t(`blockErrors.${blockError(spam.block?.error_code)}`)}</span>}
          </span>
        </div>
      )}
      {spam.blockOn && (
        <Dialog open={asking !== null} onOpenChange={(open) => { if (!open) spam.ask(null); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>{t(asking === 'unblock' ? 'unblockTitle' : 'blockTitle', { name })}</DialogTitle>
              <DialogDescription>{t(asking === 'unblock' ? 'unblockBody' : 'blockBody')}</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => spam.ask(null)}>{t('cancel')}</Button>
              <Button type="button" variant={asking === 'unblock' ? 'default' : 'destructive'} disabled={spam.busy}
                onClick={() => { if (asking) spam.requestBlock(asking); }}>
                {t(asking === 'unblock' ? 'unblockOnWhatsApp' : 'blockOnWhatsApp')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
