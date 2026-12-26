'use client';

import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Bookmark, BookmarkCheck, BookmarkPlus, Check, ChevronDown, Loader2, Settings2, SlidersHorizontal, Trash2, Users, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { authFetch } from '@/lib/auth/client';
import type { InboxScope } from '@/lib/inbox/inbox-scope';
import {
  filtersInScope,
  isDefaultInboxFilters,
  MAX_SAVED_FILTER_NAME,
  sameInboxFilters,
  viewsForScope,
  type InboxFilters,
  type SavedFilter,
} from '@/lib/inbox/saved-filters';
import { cn } from '@/lib/utils';
import { groupViews } from './view-groups';

export type { InboxFilters } from '@/lib/inbox/saved-filters';

interface SavedFiltersMenuProps {
  /** The inbox's current filter state (with its channel), saved as-is by "Save current view". */
  current: InboxFilters;
  /** Called with a saved view's filters when the member picks it. */
  onApply: (filters: InboxFilters) => void;
  /**
   * The inbox the menu is in. A channel inbox offers its channel's views and
   * any-channel views; the All view offers every view.
   */
  scope?: InboxScope;
  /** Shared with SavedFilterChips so both show the same views; the menu loads its own without it. */
  store?: SavedFiltersStore;
  /** A square icon button (the list header); the name stays its accessible label. */
  iconOnly?: boolean;
  /** A03, only while the find tools are on: opens the window of one view, or of a new one for null. */
  onEditView?: (view: SavedFilter | null) => void;
}

/** The current filters narrow the list and are not a saved view yet (a channel inbox's own channel is not a filter the member chose). */
export function canSaveInboxView(allViews: SavedFilter[], current: InboxFilters, scope: InboxScope): boolean {
  if (isDefaultInboxFilters(scope === 'all' ? current : { ...current, channel: null })) return false;
  return !viewsForScope(allViews, scope).some((view) => sameInboxFilters(filtersInScope(view.filters, scope), current));
}

async function errorMessage(res: Response, fallback: string, byCode?: (code: string) => string | null): Promise<string> {
  const data = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown } | null;
  const known = typeof data?.code === 'string' ? byCode?.(data.code) : null;
  return known ?? (typeof data?.error === 'string' ? data.error : fallback);
}

/** A03: the server's refusals with a text of their own (FindTools.views.errors). */
export const VIEW_ERROR_CODES = [
  'phone_search', 'folder_invalid', 'invalid_request', 'default_not_shared', 'share_forbidden', 'view_forbidden', 'default_forbidden', 'shared_limit',
] as const;

/** A03: the mark before a view: the team default, a shared one, or the member's own; with its name for screen readers. */
export function ViewMark({ view, className }: { view: SavedFilter; className?: string }) {
  const t = useTranslations('FindTools.views');
  const Icon = view.shared ? Users : Bookmark;
  return (
    <>
      <Icon className={cn(className, view.is_default && 'text-primary')} aria-hidden />
      {view.shared && <span className="sr-only">{t(view.is_default ? 'default' : 'team')}: </span>}
    </>
  );
}

/**
 * The member's private saved inbox views: pick one to apply its filters,
 * save the current filters under a name, or delete views. Views live in
 * /api/inbox/saved-filters. Other members' views show only while the find
 * tools (A03) are on; they are then grouped, and `onEditView` opens the window
 * that names, shares, moves, copies and deletes one.
 */
export function SavedFiltersMenu({ current, onApply, scope = 'all', store, iconOnly = false, onEditView: edit }: SavedFiltersMenuProps) {
  const t = useTranslations('Inbox.savedFilters');
  const tFind = useTranslations('FindTools.views');
  const ownStore = useSavedFilters(!store);
  const { allViews, loaded, saving, deletingId, save: saveView, remove, team, reload } = store ?? ownStore;
  const views = viewsForScope(allViews, scope);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState('');

  const active = views.find((view) => sameInboxFilters(filtersInScope(view.filters, scope), current)) ?? null;
  const canSave = canSaveInboxView(allViews, current, scope);
  const trimmed = name.trim();

  const openDialog = () => {
    setName('');
    setDialogOpen(true);
  };

  const save = async () => {
    if (!trimmed || saving) return;
    if (await saveView(trimmed, current)) setName('');
  };

  const viewItem = (view: SavedFilter) => {
    const on = active?.id === view.id;
    return (
      <DropdownMenuItem
        key={view.id}
        onClick={() => onApply(filtersInScope(view.filters, scope))}
        className={cn('gap-2.5 text-[13px]', on && 'text-primary')}
      >
        <span className={cn('grid size-6 shrink-0 place-items-center rounded-full', on ? 'bg-primary text-primary-foreground' : 'bg-muted text-muted-foreground')}>
          {on ? <BookmarkCheck className="size-3.5" aria-hidden /> : view.shared ? <Users className="size-3.5" aria-hidden /> : <Bookmark className="size-3.5" aria-hidden />}
        </span>
        <span className="min-w-0 flex-1 truncate">{view.name}</span>
        {view.is_default && <span className="text-muted-foreground shrink-0 text-[11px]">{tFind('default')}</span>}
        {on && <Check className="text-primary size-4" aria-hidden />}
      </DropdownMenuItem>
    );
  };
  const groups = groupedViews(views, team, tFind);

  return (
    <>
      {/* Someone may have shared a view since the inbox opened. */}
      <DropdownMenu onOpenChange={(open) => { if (open && team) void reload(); }}>
        <DropdownMenuTrigger
          aria-label={active ? `${t('views')}: ${active.name}` : t('views')}
          className={cn(
            iconOnly
              ? 'inline-flex size-8 pointer-coarse:size-11 shrink-0 items-center justify-center rounded-lg transition-colors duration-150'
              : 'inline-flex h-8 max-w-48 shrink-0 items-center justify-center gap-1.5 rounded-full border px-3 text-[13px] font-medium whitespace-nowrap transition-colors duration-150',
            iconOnly
              ? active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              : active ? 'bg-primary/10 text-primary border-transparent' : 'border-border text-foreground hover:bg-muted'
          )}
        >
          {active ? <BookmarkCheck className={iconOnly ? 'size-4' : 'size-3.5 shrink-0'} /> : <Bookmark className={iconOnly ? 'size-4' : 'size-3.5 shrink-0'} />}
          {!iconOnly && <span className="truncate">{active ? active.name : t('views')}</span>}
          {!iconOnly && <ChevronDown className="size-3.5 shrink-0 opacity-60" />}
        </DropdownMenuTrigger>
        {/* The panel's menu style: a small heading, each view with a round bookmark tile (accent and a
            check on the one in use), then Save and Manage with their icons. */}
        <DropdownMenuContent align="start" className="w-60 p-1.5">
          <p className="text-muted-foreground flex items-center gap-1.5 px-2 pt-1 pb-1.5 text-xs font-semibold">
            <Bookmark className="size-3" aria-hidden />
            {t('views')}
          </p>
          {!loaded ? (
            <div className="flex justify-center py-2">
              <Loader2 className="text-muted-foreground size-4 animate-spin" />
            </div>
          ) : views.length === 0 ? (
            <p className="text-muted-foreground px-2 pb-1.5 text-[12px] leading-4">{t('empty')}</p>
          ) : (
            groups.map((group) => (
              <Fragment key={group.key}>
                {group.title && <p className="text-muted-foreground truncate px-2 pt-1.5 pb-1 text-[11px] font-semibold">{group.title}</p>}
                {group.views.map(viewItem)}
              </Fragment>
            ))
          )}
          <DropdownMenuSeparator className="my-1.5" />
          <DropdownMenuItem disabled={!canSave} onClick={edit ? () => edit(null) : openDialog} className="gap-2.5 text-[13px]">
            <BookmarkPlus className="size-4" aria-hidden />
            {t('saveCurrent')}
          </DropdownMenuItem>
          {views.length > 0 && (
            <DropdownMenuItem onClick={openDialog} className="gap-2.5 text-[13px]">
              <Settings2 className="size-4" aria-hidden />
              {t('manage')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('dialogTitle')}</DialogTitle>
            <DialogDescription>{edit ? tFind('manageDescription') : t('dialogDescription')}</DialogDescription>
          </DialogHeader>

          {canSave && !edit && (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={MAX_SAVED_FILTER_NAME}
                placeholder={t('namePlaceholder')}
                aria-label={t('nameLabel')}
                autoFocus
              />
              <Button type="submit" disabled={!trimmed || saving}>
                {saving && <Loader2 className="me-1 h-4 w-4 animate-spin" />}
                {t('save')}
              </Button>
            </form>
          )}

          {views.length > 0 && (
            <ul className="flex max-h-[40vh] flex-col gap-1 overflow-y-auto">
              {views.map((view) => (
                <li
                  key={view.id}
                  className="border-border bg-muted/40 flex items-center gap-2 rounded-md border px-2.5 py-1.5"
                >
                  {edit && <ViewMark view={view} className="text-muted-foreground size-3.5 shrink-0" />}
                  <span className="min-w-0 flex-1 truncate text-sm">{view.name}</span>
                  {edit ? (
                    <Button type="button" variant="ghost" size="icon" className="size-8 pointer-coarse:size-11" aria-label={tFind('options', { name: view.name })}
                      data-view-options={view.id} onClick={() => { setDialogOpen(false); edit(view); }}>
                      <SlidersHorizontal className="size-4" aria-hidden />
                    </Button>
                  ) : <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    disabled={deletingId === view.id}
                    aria-label={t('delete', { name: view.name })}
                    onClick={() => void remove(view)}
                  >
                    {deletingId === view.id ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Trash2 className="h-4 w-4" />
                    )}
                  </Button>}
                </li>
              ))}
            </ul>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDialogOpen(false)}>
              {t('close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** The menus' groups with their headings: none while there is only the member's own list. */
export function groupedViews(views: SavedFilter[], team: boolean, t: (key: 'team' | 'onlyMe') => string) {
  const groups = team ? groupViews(views) : [{ key: 'mine', kind: 'mine' as const, folder: null, views }];
  const plain = groups.every((group) => group.kind === 'mine');
  return groups.map((group) => ({
    ...group,
    title: plain ? undefined : group.kind === 'folder' ? group.folder! : t(group.kind === 'team' ? 'team' : 'onlyMe'),
  }));
}

/** A03: what the window of a view may change. */
export type SavedViewPatch = { name?: string; shared?: boolean; folder?: string | null; is_default?: boolean };

export interface SavedFiltersStore {
  allViews: SavedFilter[];
  loaded: boolean;
  saving: boolean;
  deletingId: string | null;
  /** Saves the filters under a name; resolves false when the server refused it. */
  save: (name: string, filters: InboxFilters, sharing?: { shared: boolean; folder: string | null }) => Promise<boolean>;
  /** Resolves true once the view is gone. */
  remove: (view: SavedFilter) => Promise<boolean>;
  /** A03: the server offers team views; the four below mean nothing without it. */
  team: boolean;
  canShare: boolean;
  canSetDefault: boolean;
  update: (view: SavedFilter, patch: SavedViewPatch) => Promise<boolean>;
  /** Reads the list again (another member may have shared a view). */
  reload: () => Promise<void>;
}

interface SavedFiltersAnswer { saved_filters?: SavedFilter[]; can_share?: boolean; can_set_default?: boolean }

/** The member's saved views (/api/inbox/saved-filters), loaded once when `enabled`. */
export function useSavedFilters(enabled = true): SavedFiltersStore {
  const t = useTranslations('Inbox.savedFilters');
  const tFind = useTranslations('FindTools.views');
  const [allViews, setViews] = useState<SavedFilter[]>([]);
  const [rights, setRights] = useState<{ share: boolean; setDefault: boolean } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  // A read that a newer one overtook is ignored; one that a change overtook is asked again.
  const reads = useRef(0);
  const changes = useRef(0);
  const byCode = useCallback((code: string) => {
    const known = VIEW_ERROR_CODES.find((one) => one === code);
    return known ? tFind(`errors.${known}`) : null;
  }, [tFind]);

  const reload = useCallback(async () => {
    const mine = ++reads.current;
    try {
      let before: number;
      let data: SavedFiltersAnswer;
      do {
        before = changes.current;
        const res = await authFetch('/api/inbox/saved-filters', { cache: 'no-store' });
        data = (await res.json().catch(() => ({}))) as SavedFiltersAnswer;
        if (mine !== reads.current || !res.ok) return;
      } while (before !== changes.current);
      setViews(data.saved_filters ?? []);
      setRights(data.can_share === undefined ? null : { share: data.can_share, setDefault: data.can_set_default === true });
    } catch {
      // The menu still offers saving; the list simply stays as it is.
    } finally {
      // Not after a read that a newer one overtook: the list is not there yet.
      if (mine === reads.current) setLoaded(true);
    }
  }, []);
  useEffect(() => {
    if (enabled) void reload();
    return () => {
      reads.current += 1;
    };
  }, [enabled, reload]);

  const save = useCallback(async (name: string, filters: InboxFilters, sharing?: { shared: boolean; folder: string | null }) => {
    setSaving(true);
    try {
      const res = await authFetch('/api/inbox/saved-filters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, filters, ...sharing }),
      });
      if (!res.ok) {
        toast.error(await errorMessage(res, t('saveFailed'), byCode));
        return false;
      }
      const { saved_filter } = (await res.json()) as { saved_filter: SavedFilter };
      changes.current += 1;
      setViews((prev) => [...prev, saved_filter]);
      toast.success(t('saved', { name: saved_filter.name }));
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [t, byCode]);

  const update = useCallback(async (view: SavedFilter, patch: SavedViewPatch) => {
    try {
      const res = await authFetch(`/api/inbox/saved-filters/${encodeURIComponent(view.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        toast.error(await errorMessage(res, t('saveFailed'), byCode));
        // Gone, or no longer theirs to change: show how it stands now.
        if (res.status === 404 || res.status === 403) void reload();
        return false;
      }
      const { saved_filter } = (await res.json()) as { saved_filter: SavedFilter };
      changes.current += 1;
      setViews((prev) => prev.map((one) => (one.id === saved_filter.id ? saved_filter
        // A workspace has one team default.
        : saved_filter.is_default && one.is_default ? { ...one, is_default: false } : one)));
      toast.success(t('saved', { name: saved_filter.name }));
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    }
  }, [t, byCode, reload]);

  const remove = useCallback(async (view: SavedFilter) => {
    setDeletingId(view.id);
    try {
      const res = await authFetch(`/api/inbox/saved-filters/${encodeURIComponent(view.id)}`, { method: 'DELETE' });
      // 404 means it is already gone; drop it from the list either way.
      if (!res.ok && res.status !== 404) {
        toast.error(await errorMessage(res, t('deleteFailed'), byCode));
        return false;
      }
      changes.current += 1;
      setViews((prev) => prev.filter((v) => v.id !== view.id));
      return true;
    } catch {
      toast.error(t('deleteFailed'));
      return false;
    } finally {
      setDeletingId(null);
    }
  }, [t, byCode]);

  return {
    allViews, loaded, saving, deletingId, save, remove, update, reload,
    team: rights !== null, canShare: rights?.share === true, canSetDefault: rights?.setDefault === true,
  };
}

/**
 * The saved views as one-tap chips under the list search: tap to apply,
 * x to delete (after a confirm). Renders nothing while there are none.
 */
export function SavedFilterChips({
  store,
  current,
  onApply,
  scope = 'all',
  embedded = false,
}: {
  store: SavedFiltersStore;
  current: InboxFilters;
  onApply: (filters: InboxFilters) => void;
  scope?: InboxScope;
  /** Inside the caller's own chip row (no row of its own). */
  embedded?: boolean;
}) {
  const t = useTranslations('Inbox.savedFilters');
  const [confirming, setConfirming] = useState<SavedFilter | null>(null);
  const views = viewsForScope(store.allViews, scope);
  if (views.length === 0) return null;
  return (
    <>
      <div data-saved-filter-chips aria-label={t('views')} role="group"
        className={embedded ? 'contents' : '-mx-1 flex min-w-0 gap-1.5 overflow-x-auto px-1 py-0.5 [scrollbar-width:none]'}>
        {views.map((view) => {
          const on = sameInboxFilters(filtersInScope(view.filters, scope), current);
          return (
            <span
              key={view.id}
              className={cn(
                'inline-flex h-7 shrink-0 items-center gap-1 rounded-full border pe-1 ps-2.5 text-xs transition-colors duration-150',
                on ? 'bg-primary/10 text-primary border-transparent' : 'border-border text-muted-foreground'
              )}
            >
              <Bookmark className="size-3 shrink-0" aria-hidden />
              <button
                type="button"
                aria-pressed={on}
                title={t('apply', { name: view.name })}
                onClick={() => onApply(filtersInScope(view.filters, scope))}
                className="hover:text-foreground max-w-36 truncate rounded focus-visible:outline-2"
              >
                {view.name}
              </button>
              <button
                type="button"
                aria-label={t('delete', { name: view.name })}
                disabled={store.deletingId === view.id}
                onClick={() => setConfirming(view)}
                className="hover:bg-muted hover:text-foreground inline-flex size-5 items-center justify-center rounded-full"
              >
                <X className="size-3" aria-hidden />
              </button>
            </span>
          );
        })}
      </div>
      <ConfirmDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)} destructive title={t('deleteTitle')}
        body={t('deleteBody', { name: confirming?.name ?? '' })} confirmLabel={t('deleteConfirm')}
        onConfirm={() => {
          if (confirming) void store.remove(confirming);
        }} />
    </>
  );
}
