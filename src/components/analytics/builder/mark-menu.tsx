'use client';

/** What can be done with one mark of a chart, in a small menu beside the pointer: filter the page by it, look inside it, or see its chats. */

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChartNoAxesColumn, Filter, FilterX, MessagesSquare } from 'lucide-react';

import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import type { GroupId } from '@/lib/analytics/explore/catalogue';
import { useExploreWords } from './words';

export interface Mark {
  title: string;
  /** Whether this mark filters the page now. */
  picked: boolean;
  /** Missing where the page cannot be filtered by it. */
  onFilter?: () => void;
  /** Missing when there are no chats behind it to list. */
  onChats?: () => void;
  /** What it can be broken down by. */
  inside: GroupId[];
  onInside: (to: GroupId) => void;
}

/** Where the last press was, so the menu opens there. A key has no place: the menu then opens at what has the focus. */
export function useMarkMenu() {
  const press = useRef<{ x: number; y: number } | null>(null);
  const [open, setOpen] = useState<{ mark: Mark; anchor: { getBoundingClientRect: () => DOMRect } } | null>(null);
  return {
    listen: {
      onPointerDownCapture: (e: React.PointerEvent) => { press.current = { x: e.clientX, y: e.clientY }; },
      onKeyDownCapture: () => { press.current = null; },
    },
    show: (mark: Mark) => {
      const at = press.current;
      const rect = at ? new DOMRect(at.x, at.y, 0, 0) : document.activeElement?.getBoundingClientRect() ?? new DOMRect();
      setOpen({ mark, anchor: { getBoundingClientRect: () => rect } });
    },
    menu: <MarkMenu open={open} onClose={() => setOpen(null)} />,
  };
}

function MarkMenu({ open, onClose }: { open: { mark: Mark; anchor: { getBoundingClientRect: () => DOMRect } } | null; onClose: () => void }) {
  const t = useTranslations('Analytics.builder.mark');
  const words = useExploreWords();
  if (!open) return null;
  const { mark, anchor } = open;
  return (
    <DropdownMenu open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DropdownMenuContent anchor={anchor} className="w-60 max-w-[calc(100vw-1.5rem)]">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate">{mark.title}</DropdownMenuLabel>
          {mark.onFilter && <DropdownMenuItem onClick={mark.onFilter}>{mark.picked ? <FilterX /> : <Filter />}{t(mark.picked ? 'clear' : 'filter')}</DropdownMenuItem>}
          {mark.inside.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger><ChartNoAxesColumn />{t('inside')}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-80 min-w-44">
                {mark.inside.map((group) => <DropdownMenuItem key={group} onClick={() => mark.onInside(group)}>{words.group(group)}</DropdownMenuItem>)}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {mark.onChats && <DropdownMenuItem onClick={mark.onChats}><MessagesSquare />{t('chats')}</DropdownMenuItem>}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
