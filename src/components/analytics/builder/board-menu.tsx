'use client';

/** The "more" menu of a dashboard: what is done with all of it at once. */

import { useRef } from 'react';
import { useTranslations } from 'next-intl';
import { Ellipsis, FileDown, FolderOpen, Palette, Play, Printer, Type } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { Dashboard } from '@/lib/analytics/explore/dashboard';
import { VIZ_COLORS } from '@/lib/analytics/viz';

/** The button of the menu, for whoever has to give the focus back to it. */
export const BOARD_MENU = 'dashboard-menu';

export function BoardMenu({ board, full, onChange, onPresent, onPrint, onSaveFile, onOpenFile, onAddNote }: {
  board: Dashboard;
  /** No room for another card. */
  full: boolean;
  onChange: (patch: Partial<Pick<Dashboard, 'color' | 'locked'>>) => void;
  onPresent: () => void;
  onPrint: () => void;
  onSaveFile: () => void;
  onOpenFile: (file: File) => void;
  onAddNote: () => void;
}) {
  const t = useTranslations('Analytics.builder.board');
  const colours = useTranslations('Analytics.builder.editor.colours');
  const picker = useRef<HTMLInputElement>(null);
  const empty = !board.cards.length;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger id={BOARD_MENU} render={<Button type="button" variant="ghost" size="icon" aria-label={t('menu')} title={t('menu')} />}><Ellipsis /></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-1.5rem)]">
          <DropdownMenuItem disabled={full} onClick={onAddNote}><Type />{t('note')}</DropdownMenuItem>
          <DropdownMenuItem disabled={empty} onClick={onPresent}><Play />{t('present')}</DropdownMenuItem>
          <DropdownMenuItem disabled={empty} onClick={onPrint}><Printer />{t('print')}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger disabled={board.locked}><Palette />{t('colour')}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-44">
              <DropdownMenuRadioGroup value={String(board.color ?? 0)} onValueChange={(value: string) => onChange({ color: Number(value) || null })}>
                {['var(--primary)', ...VIZ_COLORS].map((color, i) => (
                  <DropdownMenuRadioItem key={color} value={String(i)} closeOnClick>
                    {/* The ring keeps a blue dot visible on the blue row under the pointer. */}
                    <span aria-hidden style={{ background: color }} className="size-3.5 shrink-0 rounded-full ring-1 ring-popover" />
                    {colours(i ? `c${i}` : 'app')}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuCheckboxItem checked={board.locked} closeOnClick onCheckedChange={(locked: boolean) => onChange({ locked })}>{t('lock')}</DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={onSaveFile}><FileDown />{t('saveFile')}</DropdownMenuItem>
          <DropdownMenuItem onClick={() => picker.current?.click()}><FolderOpen />{t('openFile')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Outside the menu, which is gone before a file is chosen. */}
      <input ref={picker} type="file" accept=".json,application/json" className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          // So the same file can be chosen again.
          e.target.value = '';
          if (file) onOpenFile(file);
        }} />
    </>
  );
}
