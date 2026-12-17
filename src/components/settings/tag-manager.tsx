'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Hash, Loader2, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import { createClient } from '@/lib/data/client';
import { useAuth } from '@/hooks/use-auth';
import { groupTagsByCategory } from '@/lib/contacts/tag-groups';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { EmptyState } from '@/components/ui/empty-state';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import type { Tag } from '@/types';
import { SettingsBlock, SettingsGroup } from './settings-row';

const PRESET_COLORS = [
  { name: 'red', value: '#ef4444' },
  { name: 'orange', value: '#f97316' },
  { name: 'amber', value: '#f59e0b' },
  { name: 'emerald', value: '#10b981' },
  { name: 'cyan', value: '#06b6d4' },
  { name: 'blue', value: '#3b82f6' },
  { name: 'violet', value: '#8b5cf6' },
  { name: 'pink', value: '#ec4899' },
];

/**
 * Colour-coded contact labels. "Add tag" opens a window (name, category,
 * colour); deletion goes through a confirmation dialog since it detaches the
 * tag from every contact. `variant="card"` (Settings) is a settings card of
 * chips with its own Add tag; `variant="page"` (Contacts › Tags) is a list of
 * rows, each with one "..." menu, and an empty state, while the page's own
 * filled Add tag button opens the window through `addOpen`/`onAddOpenChange`.
 */
export function TagManager({ variant = 'card', addOpen, onAddOpenChange }: {
  variant?: 'card' | 'page';
  addOpen?: boolean;
  onAddOpenChange?: (open: boolean) => void;
} = {}) {
  const t = useTranslations('Settings.tagsAndFields');
  const db = createClient();
  const { user, accountId, loading: authLoading } = useAuth();

  const [loading, setLoading] = useState(true);
  const [tags, setTags] = useState<Tag[]>([]);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [tagToDelete, setTagToDelete] = useState<Tag | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagCategory, setNewTagCategory] = useState('');
  const [selectedColor, setSelectedColor] = useState(PRESET_COLORS[3].value);
  const [editTag, setEditTag] = useState<Tag | null>(null);
  const [editCategory, setEditCategory] = useState('');
  const [addingLocal, setAddingLocal] = useState(false);
  const adding = addOpen ?? addingLocal;
  const setAdding = (open: boolean) => (onAddOpenChange ? onAddOpenChange(open) : setAddingLocal(open));
  const categories = [...new Set(tags.map((tag) => tag.category).filter((c): c is string => !!c))].sort();

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      setLoading(false);
      return;
    }
    fetchTags(user.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user?.id]);

  async function fetchTags(userId: string) {
    try {
      setLoading(true);
      const { data, error } = await db
        .from('tags')
        .select('*')
        .eq('user_id', userId)
        .order('created_at', { ascending: true });

      if (error) throw error;
      setTags(data || []);
    } catch (err) {
      console.error('Failed to fetch tags:', err);
      toast.error(t('failedToLoadTags'));
    } finally {
      setLoading(false);
    }
  }

  async function handleCreate() {
    if (!newTagName.trim()) {
      toast.error(t('nameRequired'));
      return;
    }

    try {
      setSaving(true);
      if (!user || !accountId) {
        toast.error(t('notAuthenticated'));
        return;
      }

      // account_id is mandatory on every account-scoped insert (NOT
      // NULL + RLS, no DB default).
      const { error } = await db.from('tags').insert({
        user_id: user.id,
        account_id: accountId,
        name: newTagName.trim(),
        color: selectedColor,
        category: newTagCategory.trim() || null,
      });

      if (error) throw error;

      toast.success(t('tagCreated'));
      setAdding(false);
      setNewTagName('');
      setNewTagCategory('');
      setSelectedColor(PRESET_COLORS[3].value);
      await fetchTags(user.id);
    } catch (err) {
      console.error('Create error:', err);
      toast.error(t('failedToCreateTag'));
    } finally {
      setSaving(false);
    }
  }

  async function saveCategory() {
    if (!editTag) return;
    try {
      setSaving(true);
      const category = editCategory.trim() || null;
      const { error } = await db.from('tags').update({ category }).eq('id', editTag.id);
      if (error) throw error;
      toast.success(t('tagUpdated'));
      setTags((prev) => prev.map((tag) => (tag.id === editTag.id ? { ...tag, category } : tag)));
      setEditTag(null);
    } catch (err) {
      console.error('Update error:', err);
      toast.error(t('failedToUpdateTag'));
    } finally {
      setSaving(false);
    }
  }

  function confirmDelete(tag: Tag) {
    setTagToDelete(tag);
    setDeleteDialogOpen(true);
  }

  async function handleDelete() {
    if (!tagToDelete) return;

    try {
      setDeleting(true);
      const { error } = await db
        .from('tags')
        .delete()
        .eq('id', tagToDelete.id);

      if (error) throw error;

      toast.success(t('tagDeleted'));
      setTags((prev) => prev.filter((t) => t.id !== tagToDelete.id));
      setDeleteDialogOpen(false);
      setTagToDelete(null);
    } catch (err) {
      console.error('Delete error:', err);
      toast.error(t('failedToDeleteTag'));
    } finally {
      setDeleting(false);
    }
  }

  const dialogs = (
    <>
      <datalist id="tag-categories">
        {categories.map((c) => <option key={c} value={c} />)}
      </datalist>

      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-full gap-4 overflow-y-auto p-4 sm:max-w-sm">
          <DialogHeader className="p-0 pr-8">
            <DialogTitle>{t('addTag')}</DialogTitle>
            <DialogDescription>{t('tagsDesc')}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void handleCreate(); }}>
            <div className="space-y-1.5">
              <Label htmlFor="new-tag-name">{t('tagNameLabel')}</Label>
              <Input
                id="new-tag-name"
                placeholder={t('placeholder')}
                value={newTagName}
                onChange={(e) => setNewTagName(e.target.value)}
                disabled={saving}
                maxLength={40}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="new-tag-category">{t('categoryLabel')}</Label>
              <Input
                id="new-tag-category"
                placeholder={t('categoryPlaceholder')}
                value={newTagCategory}
                onChange={(e) => setNewTagCategory(e.target.value)}
                disabled={saving}
                maxLength={40}
                list="tag-categories"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {PRESET_COLORS.map((color) => (
                <button
                  key={color.value}
                  type="button"
                  onClick={() => setSelectedColor(color.value)}
                  aria-label={t('useColor', { color: t(`colors.${color.name}` as Parameters<typeof t>[0]) })}
                  aria-pressed={selectedColor === color.value}
                  className={cn(
                    'size-11 rounded-md transition-transform hover:scale-105 sm:size-8',
                    selectedColor === color.value &&
                      'outline outline-2 outline-offset-2 outline-primary',
                  )}
                  style={{ backgroundColor: color.value }}
                  title={t(`colors.${color.name}` as Parameters<typeof t>[0])}
                />
              ))}
            </div>
            <Button type="submit" className="min-h-11 w-full" disabled={saving || !newTagName.trim()}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t('addTag')}
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      {/* Edit category */}
      <Dialog open={editTag !== null} onOpenChange={(open) => !open && setEditTag(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('editTag')}</DialogTitle>
            <DialogDescription>{t('editTagDesc', { name: editTag?.name ?? '' })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="tag-category">{t('categoryLabel')}</Label>
            <Input
              id="tag-category"
              value={editCategory}
              maxLength={40}
              list="tag-categories"
              placeholder={t('categoryPlaceholder')}
              onChange={(e) => setEditCategory(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditTag(null)} disabled={saving}>
              {t('cancel')}
            </Button>
            <Button onClick={saveCategory} disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete confirmation */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('deleteTag')}</DialogTitle>
            <DialogDescription>
              {tagToDelete ? t('deleteConfirm', { name: tagToDelete.name }) : null}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setDeleteDialogOpen(false)}
              disabled={deleting}
            >
              {t('cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting ? (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  {t('deleting')}
                </>
              ) : (
                t('deleteTag')
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );

  if (variant === 'page') {
    const groups = groupTagsByCategory(tags);
    return (
      <>
        {loading ? (
          <PageLoading rows={4} />
        ) : tags.length === 0 ? (
          <EmptyState
            icon={Hash}
            title={t('noTagsTitle')}
            body={t('tagsDesc')}
            className="rounded-group border border-border bg-card py-16"
            action={
              <Button variant="outline" onClick={() => setAdding(true)}>
                <Plus className="size-4" aria-hidden />
                {t('addTag')}
              </Button>
            }
          />
        ) : (
          groups.map((group) => (
            <section key={group.category ?? ''} className="space-y-2" data-tag-group>
              {groups.length > 1 && (
                <h2 className="px-1 text-[13px] font-semibold text-muted-foreground">{group.category ?? t('uncategorized')}</h2>
              )}
              <ul className="divide-y divide-border overflow-hidden rounded-group border border-border bg-card">
                {group.tags.map((tag) => (
                  <li key={tag.id} data-tag-row className="flex min-w-0 items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-muted/40">
                    <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: tag.color }} aria-hidden />
                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-foreground" title={tag.name}>{tag.name}</span>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={<Button variant="ghost" size="icon-sm" className="-mr-1 shrink-0 text-muted-foreground" aria-label={t('actionsFor', { name: tag.name })} />}
                      >
                        <MoreHorizontal className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="bg-popover border-border min-w-48">
                        <DropdownMenuItem onClick={() => { setEditTag(tag); setEditCategory(tag.category ?? ''); }}>
                          <Pencil className="size-4" />
                          {t('editTag')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator className="bg-border" />
                        <DropdownMenuItem variant="destructive" onClick={() => confirmDelete(tag)}>
                          <Trash2 className="size-4" />
                          {t('deleteTag')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </li>
                ))}
              </ul>
            </section>
          ))
        )}
        {dialogs}
      </>
    );
  }

  return (
    <SettingsGroup title={t('tagsTitle')} footer={t('tagsDesc')}
      action={loading ? undefined : (
        <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-8" onClick={() => setAdding(true)}>
          <Plus className="size-4" aria-hidden />
          {t('addTag')}
        </Button>
      )}>
      {loading ? (
        <SettingsBlock><PageLoading rows={4} /></SettingsBlock>
      ) : (
        <>
          {/* The tags themselves: a chip cloud grouped by category, not a form. */}
          <SettingsBlock>
            {tags.length > 0 ? (
              <div className="space-y-3">
                {groupTagsByCategory(tags).map((group, _, groups) => (
                  <div key={group.category ?? ''} className="space-y-1.5">
                    {groups.length > 1 && (
                      <p className="text-xs font-semibold text-muted-foreground">
                        {group.category ?? t('uncategorized')}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {group.tags.map((tag) => (
                        <span
                          key={tag.id}
                          className="group inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium transition-colors"
                          style={{
                            backgroundColor: `${tag.color}20`,
                            color: `color-mix(in srgb, ${tag.color} 55%, var(--foreground))`,
                            border: `1px solid ${tag.color}40`,
                          }}
                        >
                          <span
                            className="size-2 rounded-full"
                            style={{ backgroundColor: tag.color }}
                          />
                          {tag.name}
                          <button
                            type="button"
                            onClick={() => {
                              setEditTag(tag);
                              setEditCategory(tag.category ?? '');
                            }}
                            aria-label={t('editAria', { name: tag.name })}
                            className="-m-1 ml-0 rounded-full p-1.5 opacity-70 transition-opacity hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
                          >
                            <Pencil className="size-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => confirmDelete(tag)}
                            aria-label={t('deleteAria', { name: tag.name })}
                            className="-m-1 rounded-full p-1.5 opacity-70 transition-opacity hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
                          >
                            <X className="size-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('noTags')}
              </p>
            )}

          </SettingsBlock>
        </>
      )}
      {dialogs}
    </SettingsGroup>
  );
}
