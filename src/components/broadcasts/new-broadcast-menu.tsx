'use client';

// The campaign list's "New broadcast" launch menu: the wizard, the wizard
// opened on CSV upload, and an API campaign. Only ways that already exist
// are listed; there is no "from an automation" campaign to start yet.

import Link from 'next/link';
import { ChevronDown, Code, FileSpreadsheet, Plus, Send } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export function NewBroadcastMenu({ canApi, onApi }: {
  /** The plan includes API campaigns. */
  canApi: boolean;
  onApi: () => void;
}) {
  const t = useTranslations('Broadcasts.page');
  return (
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
        <DropdownMenuItem disabled={!canApi} onClick={onApi}>
          <Code className="size-4" aria-hidden />
          {t('launch.api')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
