'use client';

/**
 * The member's private saved views of the contact table (A07, 176): open one, save the table as it is, rename, put in order
 * or delete. Shown only while the server says the contact table tools are on. The search text is never sent.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { Bookmark, BookmarkPlus, Check, ChevronDown, Loader2, Settings2, Trash2, TriangleAlert, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { SortableList } from '@/components/commerce/catalogue-admin/sortable-list';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { MAX_CONTACT_VIEW_NAME, MAX_CONTACT_VIEWS, type ContactColumn } from '@/lib/contacts/column-ids';
import type { ContactView, ContactViewDto, RemovedFromView } from '@/lib/contacts/views';
import { cn } from '@/lib/utils';
import type { ContactsLayout } from './contact-columns';

const VIEWS = '/api/contacts/views';

/** What the open view had and the table now works without: something deleted, or the lead score this member may not use. */
export type ContactViewNote = RemovedFromView | 'lead';
export interface OpenContactView {
  saved: ContactViewDto;
  /** The view as the table took it over; anything else on screen counts as edited. */
  view: ContactView;
  layout: ContactsLayout;
  columns: ReadonlySet<ContactColumn>;
  notes: ContactViewNote[];
}

/** Equal for two views that show the same table, whatever the order of their tags and columns. */
export function contactViewKey({ filters: f, sort, columns, layout }: ContactView): string {
  return JSON.stringify([f.segmentId ?? '', f.listId ?? '', [...(f.tagIds ?? [])].sort(), f.channel ?? '', f.subscribedOnly ?? false,
    f.ownerId ?? '', f.consent ?? '', f.lead ?? '', sort.key, sort.dir, [...columns].sort(), layout]);
}

/** Says why the table can show more people than the view was made for, until the member dismisses it. */
export function ContactViewNotes({ notes, onDismiss }: { notes: ContactViewNote[]; onDismiss: () => void }) {
  const t = useTranslations('Contacts.views');
  const tSaved = useTranslations('Inbox.savedFilters');
  if (notes.length === 0) return null;
  return (
    <div role="alert" data-view-notes className="flex items-start gap-2 rounded-xl bg-amber-500/10 py-1.5 ps-3 pe-1.5 text-[13px] text-foreground">
      <TriangleAlert className="mt-1.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1 py-1">{notes.map((note) => <p key={note}>{t(`notes.${note}`)}</p>)}</div>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={tSaved('close')} onClick={onDismiss}><X className="size-4" aria-hidden /></Button>
    </div>
  );
}

export function ContactViewsMenu({ open, setOpen, current, searching, onShow, className }: {
  open: OpenContactView | null;
  setOpen: Dispatch<SetStateAction<OpenContactView | null>>;
  /** The table as it is now, without the search text. */
  current: ContactView;
  /** The search box holds a text, which a view never keeps. */
  searching: boolean;
  /** null: every contact, in the member's usual table. */
  onShow: (view: ContactViewDto | null) => void;
  className?: string;
}) {
  const t = useTranslations('Contacts.views');
  const tSaved = useTranslations('Inbox.savedFilters');
  const tPage = useTranslations('Contacts.page');
  const tDetail = useTranslations('Contacts.detailView');
  const tUi = useTranslations('UiPrimitives');
  const confirm = useConfirm();
  // null: not read yet, or the reading failed; opening the menu reads again.
  const [views, setViews] = useState<ContactViewDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [dialog, setDialog] = useState<'save' | 'manage' | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const manageRef = useRef<HTMLDivElement>(null);
  // Only the newest answer counts, and none that was asked for before a change of the list.
  const reads = useRef(0);
  // One new order after the other, so the last one the member made is the one that stays.
  const ordering = useRef<Promise<void>>(Promise.resolve());

  const load = useCallback(() => {
    const read = ++reads.current;
    void apiRequest<{ views?: ContactViewDto[] }>(VIEWS).then((r) => {
      if (read !== reads.current) return;
      setFailed(!r.ok);
      if (r.ok) setViews(r.data.views ?? []);
    });
  }, []);
  useEffect(() => {
    load();
    return () => { reads.current += 1; };
  }, [load]);
  const change = (next: (all: ContactViewDto[]) => ContactViewDto[]) => {
    reads.current += 1;
    setViews((all) => next(all ?? []));
  };

  const edited = open !== null && contactViewKey(open.view) !== contactViewKey(current);
  const canSaveChanges = open !== null && (edited || open.saved.removed.length > 0);

  function refused(failure: ApiFailure) {
    if (failure.code === 'limit') toast.error(t('limit', { max: MAX_CONTACT_VIEWS }));
    else if (failure.code === 'not_found') {
      toast.error(t('gone'));
      load();
    } else toast.error(tSaved('saveFailed'));
  }

  function startSaving() {
    if (views && views.length >= MAX_CONTACT_VIEWS) return void toast.error(t('limit', { max: MAX_CONTACT_VIEWS }));
    setName('');
    setDialog('save');
  }
  async function saveNew(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    const r = await apiRequest<{ view: ContactViewDto }>(VIEWS, { method: 'POST', body: { name: name.trim(), view: current } });
    setBusy(false);
    if (!r.ok) return refused(r);
    change((all) => [...all, r.data.view]);
    setOpen({ saved: r.data.view, view: current, layout: current.layout, columns: new Set(current.columns), notes: [] });
    setDialog(null);
    toast.success(tSaved('saved', { name: r.data.view.name }));
  }
  /** The view in the list and, when it is the open one, on the button. */
  function replace(view: ContactViewDto, more: Partial<OpenContactView> = {}) {
    change((all) => all.map((one) => (one.id === view.id ? view : one)));
    setOpen((now) => (now?.saved.id === view.id ? { ...now, saved: view, ...more } : now));
  }
  async function saveChanges() {
    if (!open || busy) return;
    setBusy(true);
    const r = await apiRequest<{ view: ContactViewDto }>(`${VIEWS}/${open.saved.id}`, { method: 'PATCH', body: { view: current } });
    setBusy(false);
    if (!r.ok) return refused(r);
    replace(r.data.view, { view: current, notes: [] });
    toast.success(tSaved('saved', { name: r.data.view.name }));
  }
  async function rename(view: ContactViewDto, input: HTMLInputElement) {
    const next = input.value.trim();
    if (!next) input.value = view.name;
    if (!next || next === view.name) return;
    const r = await apiRequest<{ view: ContactViewDto }>(`${VIEWS}/${view.id}`, { method: 'PATCH', body: { name: next } });
    if (r.ok) {
      input.value = r.data.view.name;
      return replace(r.data.view);
    }
    input.value = view.name;
    refused(r);
  }
  async function remove(view: ContactViewDto) {
    if (!(await confirm({ title: tSaved('deleteTitle'), body: tSaved('deleteBody', { name: view.name }), confirmLabel: tSaved('deleteConfirm'), destructive: true }))) return;
    const r = await apiRequest(`${VIEWS}/${view.id}`, { method: 'DELETE' });
    // 404: already gone.
    if (!r.ok && r.status !== 404) return void toast.error(tSaved('deleteFailed'));
    change((all) => all.filter((one) => one.id !== view.id));
    setOpen((now) => (now?.saved.id === view.id ? null : now));
    // Its button is gone: the keyboard goes on in the window.
    manageRef.current?.focus();
  }
  function reorder(ids: string[]) {
    change((all) => ids.flatMap((id) => all.find((one) => one.id === id) ?? []));
    ordering.current = ordering.current.then(async () => {
      const r = await apiRequest(VIEWS, { method: 'PUT', body: { ids } });
      if (r.ok) return;
      toast.error(tSaved('saveFailed'));
      load();
    });
  }

  const label = open ? open.saved.name : tSaved('dialogTitle');
  return (
    <>
      <DropdownMenu onOpenChange={(now) => { if (now) load(); }}>
        <DropdownMenuTrigger
          data-views-menu
          data-support-area="contacts.saved-views"
          render={
            <button type="button" aria-label={open ? `${tSaved('dialogTitle')}: ${label}${edited ? `, ${t('edited')}` : ''}` : label}
              className={cn(className, 'inline-flex items-center gap-1.5', open && 'max-sm:max-w-40 border-transparent bg-primary/10 font-medium text-primary hover:bg-primary/15')} />
          }
        >
          <Bookmark className="size-3.5 shrink-0" aria-hidden />
          {/* dir: a long name is cut at its own end, also in a right-to-left screen. */}
          <span dir={open ? 'auto' : undefined} className={cn('min-w-0 truncate', !open && 'max-[1439px]:hidden')}>{label}</span>
          {edited && <span data-view-edited className="shrink-0 text-xs font-normal">{t('edited')}</span>}
          <ChevronDown className={cn('size-3.5 shrink-0 opacity-60', !open && 'max-sm:hidden')} aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          <DropdownMenuRadioGroup value={open?.saved.id ?? ''} className="max-h-[45vh] overflow-y-auto">
            {/* onClick, not onValueChange: choosing the open view again takes the edits back. */}
            <DropdownMenuRadioItem value="" closeOnClick onClick={() => onShow(null)}>{tPage('segments.allContacts')}</DropdownMenuRadioItem>
            {views?.map((view) => (
              <DropdownMenuRadioItem key={view.id} value={view.id} closeOnClick onClick={() => onShow(view)}>
                <span dir="auto" className="min-w-0 truncate">{view.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {!views?.length && (views || failed) && (
            <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{views ? tSaved('empty') : tUi('loadFailed')}</p>
          )}
          <DropdownMenuSeparator />
          {canSaveChanges && <DropdownMenuItem disabled={busy} onClick={() => void saveChanges()}><Check className="size-4" aria-hidden />{tDetail('saveChangesBtn')}</DropdownMenuItem>}
          <DropdownMenuItem onClick={startSaving}><BookmarkPlus className="size-4" aria-hidden />{t('saveAsNew')}</DropdownMenuItem>
          {!!views?.length && <DropdownMenuItem onClick={() => setDialog('manage')}><Settings2 className="size-4" aria-hidden />{tSaved('manage')}</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialog === 'save'} onOpenChange={(now) => { if (!now) setDialog(null); }}>
        <DialogContent className="sm:max-w-md" data-support-area="contacts.saved-views">
          <DialogHeader>
            <DialogTitle>{t('saveAsNew')}</DialogTitle>
            <DialogDescription>{t('kept')}</DialogDescription>
          </DialogHeader>
          <form className="flex flex-col gap-4" onSubmit={(event) => void saveNew(event)}>
            <label className="space-y-1.5">
              <span className="text-sm font-medium">{tSaved('nameLabel')}</span>
              <Input autoFocus value={name} maxLength={MAX_CONTACT_VIEW_NAME} onChange={(event) => setName(event.target.value)} className="pointer-coarse:h-11" />
            </label>
            {searching && <p data-view-search-hint className="text-[13px] text-muted-foreground">{t('searchNotKept')}</p>}
            <DialogFooter>
              <Button type="submit" disabled={busy || !name.trim()}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {tSaved('save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === 'manage'} onOpenChange={(now) => { if (!now) setDialog(null); }}>
        <DialogContent ref={manageRef} className="sm:max-w-md" data-support-area="contacts.saved-views">
          <DialogHeader>
            <DialogTitle>{tSaved('dialogTitle')}</DialogTitle>
            <DialogDescription>{views?.length ? t('manageHint') : tSaved('empty')}</DialogDescription>
          </DialogHeader>
          <SortableList
            listId="contact-views"
            items={views ?? []}
            nameOf={(view) => view.name}
            onReorder={reorder}
            className="-mx-2 max-h-[50vh] overflow-y-auto"
            row={(view) => (
              <>
                <Input defaultValue={view.name} maxLength={MAX_CONTACT_VIEW_NAME} aria-label={t('rename', { name: view.name })}
                  className="min-w-0 flex-1 pointer-coarse:h-11"
                  onBlur={(event) => void rename(view, event.currentTarget)}
                  onKeyDown={(event) => { if (event.key === 'Enter') void rename(view, event.currentTarget); }} />
                <Button type="button" variant="ghost" size="icon-sm" aria-label={tSaved('delete', { name: view.name })} onClick={() => void remove(view)}>
                  <Trash2 className="size-4" aria-hidden />
                </Button>
              </>
            )}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
