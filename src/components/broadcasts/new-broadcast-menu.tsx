'use client';

// The campaign list's "New broadcast" launch menu: the wizard, the wizard
// opened on CSV upload, and an API campaign. Only ways that already exist
// are listed; there is no "from an automation" campaign to start yet. With a
// WhatsApp number it also offers that number's chat link and QR code (the
// Settings card, in a dialog).

import { useState } from 'react';
import Link from 'next/link';
import { ChevronDown, Code, FileSpreadsheet, Plus, QrCode, Send, Smartphone } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { WhatsAppLinkCard } from '@/components/settings/numbers/whatsapp-link-card';
import type { WhatsAppNumberDto } from '@/components/settings/numbers/use-whatsapp-numbers';
import { smsCampaignsUiEnabled } from '@/lib/sms/config';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export function NewBroadcastMenu({ canApi, onApi, numbers }: {
  /** The plan includes API campaigns. */
  canApi: boolean;
  onApi: () => void;
  numbers: WhatsAppNumberDto[];
}) {
  const t = useTranslations('Broadcasts.page');
  const tLink = useTranslations('whatsappNumbers.link');
  const [linkOpen, setLinkOpen] = useState(false);
  const linkable = numbers.filter((n) => !n.removed && n.accessible !== false);
  return (
    <>
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button />}>
        <Plus className="h-4 w-4" aria-hidden />
        {t('newBroadcast')}
        <ChevronDown className="h-4 w-4 opacity-70" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-48">
        <DropdownMenuItem render={<Link href="/broadcasts/new" />}>
          <Send className="size-4" aria-hidden />
          {t('launch.broadcast')}
        </DropdownMenuItem>
        <DropdownMenuItem render={<Link href="/broadcasts/new?audience=csv" />}>
          <FileSpreadsheet className="size-4" aria-hidden />
          {t('launch.csv')}
        </DropdownMenuItem>
        {smsCampaignsUiEnabled() && (
          <DropdownMenuItem render={<Link href="/broadcasts/new/sms" />}>
            <Smartphone className="size-4" aria-hidden />
            {t('launch.sms')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={!canApi} onClick={onApi}>
          <Code className="size-4" aria-hidden />
          {t('launch.api')}
        </DropdownMenuItem>
        {linkable.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => setLinkOpen(true)}>
              <QrCode className="size-4" aria-hidden />
              {tLink('title')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog open={linkOpen} onOpenChange={setLinkOpen}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
        {/* The card shows this title itself. */}
        <DialogHeader className="sr-only">
          <DialogTitle>{tLink('title')}</DialogTitle>
        </DialogHeader>
        <WhatsAppLinkCard numbers={linkable} />
      </DialogContent>
    </Dialog>
    </>
  );
}
