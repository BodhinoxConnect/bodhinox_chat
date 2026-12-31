'use client';

// A03 (196): one saved view: its name, who sees it, its folder and the team default; save a copy or delete it.
// Without a view it saves the current filters as a new one.
import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { MAX_SAVED_FILTER_NAME, MAX_VIEW_FOLDER, type InboxFilters, type SavedFilter } from '@/lib/inbox/saved-filters';
import { cn } from '@/lib/utils';
import type { SavedFiltersStore, SavedViewPatch } from './saved-filters-menu';
import { viewActions, viewFolders } from './view-groups';

export function ViewDialog({ view, filters, store, onClose }: {
  view: SavedFilter | null;
  /** The filters in use, saved with a new view. */
  filters: InboxFilters;
  store: SavedFiltersStore;
  onClose: () => void;
}) {
  const t = useTranslations('FindTools.views');
  const tSaved = useTranslations('Inbox.savedFilters');
  const confirm = useConfirm();
  const [open, setOpen] = useState(true);
  const [name, setName] = useState(view?.name ?? '');
  const [shared, setShared] = useState(view?.shared === true);
  const [folder, setFolder] = useState(view?.folder ?? '');
  const [isDefault, setIsDefault] = useState(view?.is_default === true);
  const [busy, setBusy] = useState(false);
  const can = viewActions(view, store);
  const trimmed = name.trim();
  const close = () => setOpen(false);

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    const done = await action();
    setBusy(false);
    if (done) close();
  };
  const submit = () => {
    if (!trimmed || busy) return;
    const nextFolder = folder.trim() || null;
    if (!view) return void run(() => store.save(trimmed, filters, { shared, folder: nextFolder }));
    // Only what changed: a maker who became a viewer may send nothing but the unsharing.
    const patch: SavedViewPatch = {
      ...(trimmed !== view.name ? { name: trimmed } : {}),
      ...(nextFolder !== (view.folder ?? null) ? { folder: nextFolder } : {}),
      ...(shared !== view.shared ? { shared } : {}),
      ...((shared && isDefault) !== (view.is_default === true) ? { is_default: shared && isDefault } : {}),
    };
    if (Object.keys(patch).length === 0) close();
    else void run(() => store.update(view, patch));
  };
  const remove = async () => {
    if (!view || !(await confirm({
      title: tSaved('deleteTitle'), body: view.shared ? t('deleteShared', { name: view.name }) : tSaved('deleteBody', { name: view.name }),
      confirmLabel: tSaved('deleteConfirm'), destructive: true,
    }))) return;
    void run(() => store.remove(view));
  };
  const nothing = !can.edit && !can.share && !can.setDefault;
  const label = 'text-sm font-medium';

  return (
    // The caller unmounts it once the closing has played, so the focus goes back to where it was opened.
    <Dialog open={open} onOpenChange={setOpen} onOpenChangeComplete={(now) => !now && onClose()}>
      <DialogContent data-view-dialog className="max-h-[85dvh]! overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{view ? t('editTitle') : t('newTitle')}</DialogTitle>
          <DialogDescription>{view ? (nothing ? t('readOnly') : t('editDescription')) : t('newDescription')}</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <label className="space-y-1.5">
            <span className={label}>{tSaved('nameLabel')}</span>
            <Input autoFocus={!view} value={name} onChange={(event) => setName(event.target.value)} maxLength={MAX_SAVED_FILTER_NAME}
              placeholder={tSaved('namePlaceholder')} disabled={!can.edit} className="pointer-coarse:h-11" />
          </label>
          {can.share && (
            <fieldset className="space-y-1.5">
              <legend className={cn(label, 'mb-1.5')}>{t('who')}</legend>
              <div className="border-border divide-border divide-y overflow-hidden rounded-xl border">
                {[false, true].map((team) => (
                  <label key={String(team)} className={cn('flex min-h-11 items-center gap-3 px-3 py-2 text-sm', team && !can.pickTeam && !view?.shared && 'opacity-50')}>
                    <input type="radio" name="view-shared" checked={shared === team} disabled={team && !can.pickTeam && !view?.shared}
                      onChange={() => setShared(team)} data-view-shared={team ? 'team' : 'me'} className="accent-primary size-4 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block">{t(team ? 'team' : 'onlyMe')}</span>
                      <span className="text-muted-foreground block text-xs leading-4">{t(team ? 'teamHint' : 'onlyMeHint')}</span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <label className="space-y-1.5">
            <span className={label}>{t('folder')}</span>
            <Input value={folder} onChange={(event) => setFolder(event.target.value)} maxLength={MAX_VIEW_FOLDER} placeholder={t('folderPlaceholder')}
              list="view-folders" disabled={!can.edit} data-view-folder className="pointer-coarse:h-11" />
            <datalist id="view-folders">{viewFolders(store.allViews).map((one) => <option key={one} value={one} />)}</datalist>
          </label>
          {can.setDefault && shared && (
            <div className="flex items-center gap-3">
              <span className="min-w-0 flex-1">
                <span id="view-default" className={cn(label, 'block')}>{t('default')}</span>
                <span id="view-default-hint" className="text-muted-foreground block text-xs leading-4">{t('defaultHint')}</span>
              </span>
              <Switch checked={isDefault} onCheckedChange={setIsDefault} aria-labelledby="view-default" aria-describedby="view-default-hint" data-view-default />
            </div>
          )}
          <DialogFooter className="flex-wrap">
            {view && (
              <span className="flex gap-2 sm:me-auto">
                <Button type="button" variant="outline" disabled={busy} data-view-copy className="max-sm:flex-1"
                  onClick={() => void run(() => store.save(t('copyName', { name: view.name.slice(0, MAX_SAVED_FILTER_NAME - 20) }).slice(0, MAX_SAVED_FILTER_NAME), view.filters))}>
                  {t('copy')}
                </Button>
                {can.remove && (
                  <Button type="button" variant="ghost" disabled={busy} onClick={() => void remove()} data-view-delete className="text-destructive max-sm:flex-1">
                    {tSaved('deleteConfirm')}
                  </Button>
                )}
              </span>
            )}
            {nothing ? (
              <Button type="button" onClick={close}>{tSaved('close')}</Button>
            ) : (
              <Button type="submit" disabled={busy || !trimmed} data-view-save>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {tSaved('save')}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
