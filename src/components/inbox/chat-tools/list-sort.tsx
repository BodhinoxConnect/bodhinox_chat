'use client';

// A01 (210): the member's own order of the chat list, saved on the server so it follows them to every device.
import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUpDown } from 'lucide-react';
import { useTranslations } from 'next-intl';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { LIST_SORTS, type ListSort } from '@/lib/inbox/inbox-filters';
import { cn } from '@/lib/utils';
import { readListSort, saveListSort } from './chat-tools-api';

/**
 * `sort` is undefined while the chat tools are off (`on` false): the list then asks for its usual order. `pending`: the
 * saved order is not known yet. `pick` shows the order at once; false when it could not be saved (it stays on screen).
 */
export function useListSort(on: boolean) {
  const [saved, setSaved] = useState<ListSort | null>(null);
  const picked = useRef(false);
  useEffect(() => {
    if (!on) return;
    let live = true;
    void readListSort().catch(() => null).then((sort) => {
      if (live && !picked.current) setSaved(sort ?? 'newest');
    });
    return () => { live = false; };
  }, [on]);
  const pick = useCallback((sort: ListSort) => {
    picked.current = true;
    setSaved(sort);
    return saveListSort(sort).then(() => true, () => false);
  }, []);
  return { sort: on ? saved ?? undefined : undefined, pending: on && saved === null, pick };
}

export function SortMenu({ sort, onPick, className, onClassName }: {
  sort: ListSort;
  onPick: (sort: ListSort) => void;
  className: string;
  /** Added while the order is not the usual one. */
  onClassName: string;
}) {
  const t = useTranslations('ChatTools.list');
  const label = t('sortedBy', { order: t(sort) });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger data-sort-menu={sort} aria-label={label} title={label} className={cn(className, 'justify-center px-2 pointer-coarse:min-w-11', sort !== 'newest' && onClassName)}>
        <ArrowUpDown className="size-4" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-max max-w-[calc(100vw-1rem)] min-w-60">
        <DropdownMenuRadioGroup aria-label={t('sort')} value={sort} onValueChange={(value) => onPick(value as ListSort)}>
          {LIST_SORTS.map((value) => (
            <DropdownMenuRadioItem key={value} value={value} closeOnClick data-sort-choice={value} className="pointer-coarse:min-h-11">{t(value)}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
