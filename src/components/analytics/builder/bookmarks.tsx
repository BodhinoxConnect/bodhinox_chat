'use client';

/** The bookmarks of a dashboard: views to come back to, each with its filters, period and break-downs. */

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Bookmark as BookmarkIcon, Pencil, Plus, RefreshCw, Trash2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MAX_BOOKMARKS, type BoardView, type Bookmark, type DashboardCard } from '@/lib/analytics/explore/dashboard';
import { viewKey } from '@/lib/analytics/explore/dashboard-ops';
import { NameField } from './name-field';

export function Bookmarks({ bookmarks, cards, now, last, onLast, only = false, onOpen, onAdd, onChange, onRemove }: {
  bookmarks: Bookmark[];
  cards: DashboardCard[];
  /** What the page shows. */
  now: BoardView;
  /** The id of the one opened last. */
  last: string | null;
  onLast: (id: string) => void;
  /** Only to open them, while presenting. */
  only?: boolean;
  onOpen: (view: BoardView) => void;
  /** Returns the id of the new bookmark. */
  onAdd: (name: string) => string;
  onChange: (id: string, patch: Partial<Omit<Bookmark, 'id'>>) => void;
  onRemove: (bookmark: Bookmark) => void;
}) {
  const t = useTranslations('Analytics.builder.bookmarks');
  const [naming, setNaming] = useState<'new' | 'old' | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // The button gives its place to the name field while its menu still closes.
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  if (only && !bookmarks.length) return null;
  const key = viewKey(cards, now);
  const matches = bookmarks.filter((b) => viewKey(cards, b.view) === key);
  // Two bookmarks can hold the same view; the one that was opened counts.
  const on = matches.find((b) => b.id === last) ?? matches[0];
  // The one opened last can be changed to what the page shows now.
  const mine = bookmarks.find((b) => b.id === last) ?? on;
  const finish = (name: string | null, back: boolean) => {
    if (name?.trim()) {
      if (naming === 'new') onLast(onAdd(name));
      else if (mine) onChange(mine.id, { name });
    }
    setNaming(null);
    if (back) requestAnimationFrame(() => trigger.current?.focus());
  };
  let free = t('newName');
  for (let i = 2; bookmarks.some((b) => b.name === free); i++) free = `${t('newName')} ${i}`;
  return (
    <div ref={box} className="flex max-w-full min-w-0">
      {naming && <NameField ref={field} label={t('name')} name={naming === 'old' && mine ? mine.name : free} onDone={finish} />}
      <DropdownMenu>
        <DropdownMenuTrigger ref={trigger} render={<Button type="button" variant="outline" className={naming ? 'hidden' : undefined} />}><BookmarkIcon />{t('menu')}</DropdownMenuTrigger>
        <DropdownMenuContent anchor={box} align="end" className="w-72 max-w-[calc(100vw-1.5rem)]" finalFocus={() => field.current ?? true}>
          {bookmarks.length > 0 ? (
            <DropdownMenuRadioGroup value={on?.id ?? ''} onValueChange={(id: string) => {
              const found = bookmarks.find((b) => b.id === id);
              if (!found) return;
              onLast(id);
              onOpen(found.view);
            }}>
              {bookmarks.map((b) => <DropdownMenuRadioItem key={b.id} value={b.id} closeOnClick><bdi className="truncate">{b.name}</bdi></DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
          ) : <p className="px-2 py-1.5 text-[13px] text-muted-foreground">{t('none')}</p>}
          {!only && <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={bookmarks.length >= MAX_BOOKMARKS} onClick={() => setNaming('new')}><Plus />{t('add')}</DropdownMenuItem>
            {mine && <>
              <DropdownMenuItem disabled={mine === on} onClick={() => onChange(mine.id, { view: now })}><RefreshCw /><span className="min-w-0 truncate">{t('update', { name: mine.name })}</span></DropdownMenuItem>
              <DropdownMenuItem onClick={() => setNaming('old')}><Pencil /><span className="min-w-0 truncate">{t('rename', { name: mine.name })}</span></DropdownMenuItem>
              <DropdownMenuItem variant="destructive" onClick={() => onRemove(mine)}><Trash2 /><span className="min-w-0 truncate">{t('delete', { name: mine.name })}</span></DropdownMenuItem>
            </>}
          </>}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
