'use client';

/**
 * v2.3-g: Meta's advice to say that an automated assistant answers, with ready text the admin can change. Shown before
 * the first Messenger flow goes live and before an AI agent gets its first Page. It never blocks: "without it" goes on.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';

export const MESSENGER_POLICY_URL = 'https://developers.facebook.com/documentation/business-messaging/messenger-platform/policy';
const MAX = 500;

export function AutomatedNoticeDialog({ open, onOpenChange, addLabel, skipLabel, hint, busy = false, onAdd, onSkip }: {
  open: boolean;
  /** Closed without a choice: nothing goes live. */
  onOpenChange: (open: boolean) => void;
  addLabel: string;
  skipLabel: string;
  /** Under the text: where it is kept. */
  hint?: string;
  busy?: boolean;
  onAdd: (text: string) => void;
  onSkip: () => void;
}) {
  const t = useTranslations('Flows.messenger.notice');
  const [text, setText] = useState(() => t('text'));
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="automated-notice">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {t('body')}{' '}
            <a href={MESSENGER_POLICY_URL} target="_blank" rel="noopener noreferrer" className="font-medium text-primary underline-offset-2 hover:underline">{t('policy')}</a>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <label htmlFor="automated-notice-text" className="text-sm font-medium text-foreground">{t('label')}</label>
          <Textarea id="automated-notice-text" rows={4} maxLength={MAX} value={text} onChange={(event) => setText(event.target.value)}
            aria-describedby={hint ? 'automated-notice-hint' : undefined} />
          {hint && <p id="automated-notice-hint" className="text-footnote text-muted-foreground">{hint}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" className="min-h-11 sm:min-h-9" disabled={busy} onClick={onSkip}>{skipLabel}</Button>
          <Button type="button" className="min-h-11 sm:min-h-9" disabled={busy || !text.trim()} onClick={() => onAdd(text.trim())}>{addLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
