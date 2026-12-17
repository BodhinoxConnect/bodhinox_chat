'use client';

// spam-a: the More menu's "Mark as spam" / "Not spam" (agents and above) and "Block on WhatsApp" / "Unblock on
// WhatsApp" (admins). Nothing at all while both switches are off.
import { MessageCircleOff, ShieldAlert, ShieldCheck } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { PanelIcon } from '../panel-icon';
import type { ThreadSpam } from './use-thread-spam';

export function ThreadSpamItems({ spam, canMark, isAdmin }: { spam: ThreadSpam; canMark: boolean; isAdmin: boolean }) {
  const t = useTranslations('Inbox.spam');
  const showMark = spam.spamOn && canMark;
  const showBlock = spam.blockOn && isAdmin;
  if (!showMark && !showBlock) return null;
  const state = spam.block?.state;
  const running = state === 'blocking' || state === 'unblocking';
  return (
    <>
      <DropdownMenuSeparator className="bg-border" />
      {showMark && (
        <DropdownMenuItem onClick={() => spam.mark(!spam.isSpam)} disabled={spam.busy} className="text-sm" data-thread-spam>
          <PanelIcon icon={spam.isSpam ? ShieldCheck : ShieldAlert} tone={spam.isSpam ? 'green' : 'orange'} />
          {t(spam.isSpam ? 'notSpam' : 'markSpam')}
        </DropdownMenuItem>
      )}
      {/* After an unclear result nobody knows which one applies, so both are offered. */}
      {showBlock && state !== 'blocked' && (
        <DropdownMenuItem onClick={() => spam.ask('block')} disabled={spam.busy || running} className="text-sm" data-thread-whatsapp-block>
          <PanelIcon icon={MessageCircleOff} tone="slate" />
          {t('blockOnWhatsApp')}
        </DropdownMenuItem>
      )}
      {showBlock && (state === 'blocked' || state === 'unknown' || state === 'failed') && (
        <DropdownMenuItem onClick={() => spam.ask('unblock')} disabled={spam.busy} className="text-sm" data-thread-whatsapp-unblock>
          <PanelIcon icon={MessageCircleOff} tone="slate" />
          {t('unblockOnWhatsApp')}
        </DropdownMenuItem>
      )}
    </>
  );
}
