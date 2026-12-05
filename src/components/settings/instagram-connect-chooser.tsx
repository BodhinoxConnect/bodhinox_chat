'use client';

/**
 * Settings > Instagram: the "Connect Instagram" chooser. When this deployment
 * offers both Unified Login configurations, the admin picks how their
 * Instagram is set up before Meta's screen opens: linked to a Facebook Page
 * (recommended; the Page configuration, so DMs arrive through the Page) or
 * Instagram only. With a single way to connect the card skips this dialog.
 * Nothing here talks to a server; the card's connect() starts the chosen way.
 */

import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import type { ConnectMethod } from './instagram-card';

type ChooserStatus = { unifiedAvailable?: boolean; unifiedPageAvailable?: boolean; instagramLoginAvailable?: boolean };

/**
 * The ways to offer, in order: the Page configuration first when set, then
 * Unified Login; Instagram Login only when Unified Login is not configured
 * (the card's default), so nothing new is offered.
 */
export function chooserOptions(status: ChooserStatus): ConnectMethod[] {
  if (!status.unifiedAvailable) return ['instagram_login'];
  return status.unifiedPageAvailable ? ['unified_page', 'unified'] : ['unified'];
}

export function InstagramConnectChooser({ open, onOpenChange, unifiedAvailable, unifiedPageAvailable, instagramLoginAvailable, busy, onChoose }: ChooserStatus & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The method being started, if any. */
  busy: ConnectMethod | null;
  onChoose: (method: ConnectMethod) => void;
}) {
  const t = useTranslations('Settings.instagram.chooser');
  const options = chooserOptions({ unifiedAvailable, unifiedPageAvailable, instagramLoginAvailable });
  const choose = (method: ConnectMethod) => { if (!busy) onChoose(method); };
  const spinner = (method: ConnectMethod) => (busy === method ? <Loader2 className="size-4 animate-spin" aria-hidden /> : undefined);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <GroupedList>
          {options.includes('unified_page') && (
            <GroupedListRow
              title={t('pageTitle')}
              subtitle={t('pageHelp')}
              trailing={spinner('unified_page') ?? t('recommended')}
              chevron={!busy}
              onClick={() => choose('unified_page')}
              className="[&_.truncate]:whitespace-normal"
            />
          )}
          {options.includes('unified') && (
            <GroupedListRow
              title={t('instagramTitle')}
              subtitle={t('instagramHelp')}
              trailing={spinner('unified')}
              chevron={!busy}
              onClick={() => choose('unified')}
              className="[&_.truncate]:whitespace-normal"
            />
          )}
        </GroupedList>
        <div className="space-y-2 px-1 text-footnote text-muted-foreground">
          <p>{t('notSure')}</p>
          <p>{t('professional')}</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
