'use client';

import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Hash, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import { createClient } from '@/lib/data/client';
import type { DataClient } from '@/lib/data/types';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { groupTagsByCategory } from '@/lib/contacts/tag-groups';
import { clearWorkspaceListsCache } from '@/lib/inbox/contact-details';
import { Button } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { EmptyState } from '@/components/ui/empty-state';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { Bdi } from '@/components/ui/bdi';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { useLocale, useTranslations } from 'next-intl';
import type { Tag } from '@/types';
import { apiRequest, type ApiFailure } from '@/components/appointments/shared';
import { askContactTools, useContactToolsState } from '@/components/contacts/contact-columns';
import { DeletePicture, ManageGroup, ManageRow, PeopleCount } from '@/components/contacts/manage-rows';
import { AskWindow } from '@/components/contacts/profile-section';
import { FIRST_TAG_COLOUR, TagBulkDialog, TagColours, type TagBulkRequest } from '@/components/contacts/tag-bulk-dialog';
import { TagMark, useTagHint } from '@/components/contacts/tag-mark';
import { EmojiPicker } from '@/components/inbox/composer-extras';
import { SettingsBlock, SettingsGroup } from './settings-row';
import { aiRemovePatch, TagAiFields, type AiRemoveDraft } from './tag-ai-fields';

/** One emoji, by the server's own rule (contacts/tag-manage.ts); a browser that does not know it leaves the answer to the server. */
let oneEmoji: RegExp | null = null;
try {
  oneEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
} catch {}
export const isEmojiOrEmpty = (text: string) => !text.trim() || !oneEmoji || oneEmoji.test(text.trim());

/** The most tags one request takes (MAX_TAGS_AT_ONCE on the server). */
const MAX_SELECTED = 100;

type TagFault = 'name_taken' | 'emoji';

/** A tag as the page shows it. The number of contacts comes only with CONTACT_TOOLS_ENABLED. */
export type TagRow = Omit<Tag, 'user_id'> & { contacts?: number };
interface TagForm { name: string; color: string; category: string; emoji: string; description: string }
const EMPTY: TagForm = { name: '', color: FIRST_TAG_COLOUR, category: '', emoji: '', description: '' };
const formOf = (tag: TagRow): TagForm =>
  ({ name: tag.name, color: tag.color, category: tag.category ?? '', emoji: tag.emoji ?? '', description: tag.description ?? '' });

/** What the window changed, as PATCH /api/tags/[id] takes it: only those fields, null for an emptied one. */
export function tagChanges(tag: TagRow, form: TagForm): Partial<Record<keyof TagForm, string | null>> {
  const before = formOf(tag);
  return Object.fromEntries((Object.keys(before) as (keyof TagForm)[])
    .map((key) => [key, form[key].trim()] as const)
    .filter(([key, value]) => value !== before[key].trim())
    .map(([key, value]) => [key, value || (key === 'name' || key === 'color' ? value : null)]));
}

/** Every tag of the workspace, whoever made it; with the tools on also its number of contacts. */
export async function readTags(db: DataClient, tools: boolean): Promise<TagRow[]> {
  if (tools) {
    const r = await apiRequest<{ tags: TagRow[] }>('/api/tags');
    if (!r.ok) throw new Error(`tags ${r.status}`);
    return r.data.tags;
  }
  const { data, error } = await db.from<Tag>('tags').select('*').order('created_at', { ascending: true });
  if (error) throw error;
  return data ?? [];
}

/**
 * Whether the tools are on, and whether this member gets the buttons that change tags. The server lets only admins change them; with the
 * tools off the page keeps showing its buttons to everybody, as before.
 */
export function useTagAccess() {
  const tools = useContactToolsState();
  const admin = useCan('edit-settings', 'contacts');
  return { tools: tools === true, canManage: admin || tools === false };
}

/**
 * Colour-coded contact labels. "Add tag" opens a window (name, category,
 * colour); deletion goes through a confirmation dialog since it detaches the
 * tag from every contact. `variant="card"` (Settings) is a settings card of
 * chips with its own Add tag; `variant="page"` (Contacts › Tags) is a list of
 * rows, each with one "..." menu, and an empty state, while the page's own
 * filled Add tag button opens the window through `addOpen`/`onAddOpenChange`.
 *
 * With CONTACT_TOOLS_ENABLED (A07, 150) an admin also renames a tag, sets its colour, emoji and description, sees where it is used
 * before deleting it, and on the page changes or deletes up to 100 at once; other members only read.
 *
 * `aiRemove` (v3.4-b) offers admins "AI may remove this tag" on a tag they edit, with the tools on or off.
 */
export function TagManager({ variant = 'card', aiRemove = false, addOpen, onAddOpenChange }: {
  variant?: 'card' | 'page';
  aiRemove?: boolean;
  addOpen?: boolean;
  onAddOpenChange?: (open: boolean) => void;
} = {}) {
  const t = useTranslations('Settings.tagsAndFields');
  const tPage = useTranslations('Contacts.page');
  const tList = useTranslations('Inbox.conversationList');
  const tContacts = useTranslations('Contacts.redesign');
  const locale = useLocale();
  const db = createClient();
  const { user, accountId, loading: authLoading } = useAuth();
  const canAiRemove = useCan('edit-settings', 'contacts') && aiRemove;

  const [loading, setLoading] = useState(true);
  const { tools, canManage } = useTagAccess();
  const tagHint = useTagHint();
  const [tags, setTags] = useState<TagRow[]>([]);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [tagToDelete, setTagToDelete] = useState<TagRow | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [draft, setDraft] = useState<TagForm>(EMPTY);
  const [editTag, setEditTag] = useState<TagRow | null>(null);
  const [edit, setEdit] = useState<TagForm>(EMPTY);
  const [editAi, setEditAi] = useState<AiRemoveDraft>({ on: false, when: '' });
  const [whenMissing, setWhenMissing] = useState(false);
  const [fault, setFault] = useState<TagFault | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [bulk, setBulk] = useState<TagBulkRequest | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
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
    void fetchTags();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user?.id]);

  async function fetchTags() {
    try {
      setTags(await readTags(db, await askContactTools()));
    } catch (err) {
      console.error('Failed to fetch tags:', err);
      toast.error(t('failedToLoadTags'));
    } finally {
      setLoading(false);
    }
  }

  /** The tags are other than before: read them again, also the next time the inbox shows them. */
  function reload() {
    clearWorkspaceListsCache();
    return fetchTags();
  }

  function startEdit(tag: TagRow, form = formOf(tag)) {
    setFault(null);
    setEdit(form);
    setEditAi({ on: tag.ai_may_remove === true, when: tag.ai_remove_when ?? '' });
    setWhenMissing(false);
    setEditTag(tag);
  }

  /** The field a refusal belongs to. False when it is about none. */
  function showFault(failure: ApiFailure) {
    const found: TagFault | null = failure.code === 'name_taken' ? 'name_taken' : failure.code === 'invalid_tag' ? 'emoji' : null;
    setFault(found);
    return found !== null;
  }

  async function handleCreate() {
    if (!draft.name.trim()) {
      toast.error(t('nameRequired'));
      return;
    }
    if (tools && !isEmojiOrEmpty(draft.emoji)) return setFault('emoji');

    try {
      setSaving(true);
      if (!user || !accountId) {
        toast.error(t('notAuthenticated'));
        return;
      }

      // account_id is mandatory on every account-scoped insert (NOT
      // NULL + RLS, no DB default).
      const { data, error } = await db.from<Tag>('tags').insert({
        user_id: user.id,
        account_id: accountId,
        name: draft.name.trim(),
        color: draft.color,
        category: draft.category.trim() || null,
      }).select('*').single();

      if (error) throw error;

      // The data client does not take these two, so they follow in a second step.
      const { emoji, description } = data && tools ? tagChanges(data, draft) : {};
      const extras = data && (emoji || description)
        ? await apiRequest(`/api/tags/${data.id}`, { method: 'PATCH', body: { ...(emoji ? { emoji } : {}), ...(description ? { description } : {}) } })
        : null;
      setAdding(false);
      setDraft(EMPTY);
      if (data && extras && !extras.ok) {
        // The tag is there. Its window opens with what is still missing.
        toast.error(t('manage.extrasNotSaved'));
        startEdit(data, draft);
        showFault(extras);
      } else toast.success(t('tagCreated'));
      await reload();
    } catch (err) {
      console.error('Create error:', err);
      toast.error(t('failedToCreateTag'));
    } finally {
      setSaving(false);
    }
  }

  async function saveCategory(ai: Partial<Tag>) {
    if (!editTag) return;
    try {
      setSaving(true);
      const patch = { category: edit.category.trim() || null, ...ai };
      const { error } = await db.from('tags').update(patch).eq('id', editTag.id);
      if (error) throw error;
      toast.success(t('tagUpdated'));
      setTags((prev) => prev.map((tag) => (tag.id === editTag.id ? { ...tag, ...patch } : tag)));
      setEditTag(null);
    } catch (err) {
      console.error('Update error:', err);
      toast.error(t('failedToUpdateTag'));
    } finally {
      setSaving(false);
    }
  }

  async function saveTag() {
    if (!editTag || saving) return;
    const ai = canAiRemove ? aiRemovePatch(editAi) : null;
    if (canAiRemove && !ai) return setWhenMissing(true);
    if (!tools) return saveCategory(ai ?? {});
    if (!isEmojiOrEmpty(edit.emoji)) return setFault('emoji');
    const changes = tagChanges(editTag, edit);
    const aiChanged = ai !== null
      && (ai.ai_may_remove !== (editTag.ai_may_remove === true) || ai.ai_remove_when !== (editTag.ai_remove_when ?? null));
    const changed = Object.keys(changes).length > 0;
    if (!changed && !aiChanged) return setEditTag(null);
    setSaving(true);
    const r = changed ? await apiRequest(`/api/tags/${editTag.id}`, { method: 'PATCH', body: changes }) : null;
    // The data client takes these two, not the route. After a fault the window stays open, and saving again sends both without harm.
    const aiFault = aiChanged && (!r || r.ok) ? (await db.from('tags').update(ai).eq('id', editTag.id)).error : null;
    setSaving(false);
    if (r && !r.ok) {
      if (showFault(r)) return;
      toast.error(t(r.status === 404 ? 'manage.gone' : 'failedToUpdateTag'));
      if (r.status !== 404) return;
    } else if (aiFault) {
      console.error('Update error:', aiFault);
      toast.error(t('failedToUpdateTag'));
      return;
    } else toast.success(t('tagUpdated'));
    setEditTag(null);
    await reload();
  }

  function confirmDelete(tag: TagRow) {
    if (tools) return setBulk({ mode: 'delete', tags: [tag] });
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

  // Only tags that are still there count.
  const chosen = tags.filter((tag) => selected.has(tag.id));
  const tick = (id: string, on: boolean) => setSelected((prev) => {
    const next = new Set([...prev].filter((one) => one !== id && tags.some((tag) => tag.id === one)));
    if (on && next.size < MAX_SELECTED) next.add(id);
    return next;
  });

  const dialogs = (
    <>
      <datalist id="tag-categories">
        {categories.map((c) => <option key={c} value={c} />)}
      </datalist>

      <Dialog open={adding} onOpenChange={(open) => { setFault(null); setAdding(open); }}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] w-full gap-4 overflow-y-auto p-4 sm:max-w-sm">
          <DialogHeader className="p-0 pr-8">
            <DialogTitle>{t('addTag')}</DialogTitle>
            <DialogDescription>{t('tagsDesc')}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void handleCreate(); }}>
            <TagFields id="new-tag" form={draft} onChange={(next) => { setDraft(next); setFault(null); }} fault={fault} disabled={saving} nameMax={40} extras={tools} />
            <Button type="submit" className="min-h-11 w-full" disabled={saving || !draft.name.trim()}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t('addTag')}
            </Button>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={editTag !== null} onOpenChange={(open) => { if (!open && !saving) setEditTag(null); }}>
        <DialogContent data-support-area="contacts.tags.editor" className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-sm">
          <DialogHeader className="pe-8">
            <DialogTitle>{t('editTag')}</DialogTitle>
            <DialogDescription>{tools ? t('manage.editDesc') : t('editTagDesc', { name: editTag?.name ?? '' })}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void saveTag(); }}>
            {tools ? (
              <TagFields id="edit-tag" form={edit} onChange={(next) => { setEdit(next); setFault(null); }} fault={fault} disabled={saving} nameMax={100} extras renaming />
            ) : (
              <CategoryField id="tag-category" value={edit.category} onChange={(category) => setEdit({ ...edit, category })} />
            )}
            {canAiRemove && (
              <TagAiFields value={editAi} disabled={saving} missing={whenMissing} onChange={(next) => { setEditAi(next); setWhenMissing(false); }} />
            )}
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setEditTag(null)} disabled={saving}>
                {t('cancel')}
              </Button>
              <Button type="submit" disabled={saving || !edit.name.trim()}>
                {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
                {t('save')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <TagBulkDialog request={bulk} focusAfter={listRef} onClose={() => setBulk(null)}
        onChanged={(failed) => { setSelected(new Set(failed)); void reload(); }} />

      {/* Delete confirmation */}
      <AskWindow open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen} picture={<DeletePicture />}
        title={t('deleteTag')} text={tagToDelete ? t('deleteConfirm', { name: tagToDelete.name }) : null}>
        <Button variant="destructive" onClick={handleDelete} disabled={deleting}>
          {deleting && <Loader2 className="size-4 animate-spin" />}
          {deleting ? t('deleting') : t('deleteTag')}
        </Button>
        <Button variant="outline" onClick={() => setDeleteDialogOpen(false)} disabled={deleting} data-ask-cancel>{t('cancel')}</Button>
      </AskWindow>
    </>
  );

  if (variant === 'page') {
    const groups = groupTagsByCategory(tags);
    const selecting = tools && canManage;
    const allChosen = chosen.length >= Math.min(tags.length, MAX_SELECTED);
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
            action={canManage && (
              <Button variant="outline" onClick={() => setAdding(true)}>
                <Plus className="size-4" aria-hidden />
                {t('addTag')}
              </Button>
            )}
          />
        ) : (
          <div ref={listRef} tabIndex={-1} className="space-y-6 outline-none">
            {selecting && (
              <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
                <label className="flex min-h-8 cursor-pointer items-center gap-2 ps-3.5 text-muted-foreground pointer-coarse:min-h-11">
                  <Checkbox checked={allChosen} indeterminate={chosen.length > 0 && !allChosen}
                    onCheckedChange={() => setSelected(new Set(allChosen ? [] : tags.slice(0, MAX_SELECTED).map((tag) => tag.id)))} />
                  {tList('selectAllLoaded')}
                </label>
                {chosen.length > 0 && (
                  <div role="toolbar" aria-label={t('manage.barLabel')} data-support-area="contacts.tags.many" className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold tabular-nums">{chosen.length >= MAX_SELECTED ? t('manage.max', { count: chosen.length }) : tPage('selectedCount', { count: chosen.length })}</span>
                    <Button size="sm" variant="outline" onClick={() => setBulk({ mode: 'change', tags: chosen })}>
                      <Pencil className="size-3.5" aria-hidden />{t('manage.change')}
                    </Button>
                    <Button size="sm" variant="outline" className="text-destructive hover:text-destructive" onClick={() => setBulk({ mode: 'delete', tags: chosen })}>
                      <Trash2 className="size-3.5" aria-hidden />{tPage('deleteSelected')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => { setSelected(new Set()); listRef.current?.focus(); }}>{tPage('clearSelection')}</Button>
                  </div>
                )}
              </div>
            )}
          {groups.map((group) => (
            <section key={group.category ?? ''} className="space-y-2" data-tag-group>
              {groups.length > 1 && (
                <h2 className="px-4 text-headline text-foreground">{group.category ?? t('uncategorized')}</h2>
              )}
              <ManageGroup>
                {group.tags.map((tag) => (
                  <ManageRow
                    key={tag.id}
                    data-tag-row
                    select={selecting && (
                      <Checkbox checked={selected.has(tag.id)} disabled={!selected.has(tag.id) && chosen.length >= MAX_SELECTED}
                        aria-label={tPage('selectContact', { name: tag.name })} onCheckedChange={(on) => tick(tag.id, on === true)} />
                    )}
                    icon={<TagMark tag={tag} className="size-3" />}
                    name={<Bdi>{tag.name}</Bdi>}
                    title={tag.name}
                    detail={(tools && tag.description) || (canAiRemove && tag.ai_may_remove) ? (
                      <>
                        {tools && tag.description && <p className="line-clamp-2 text-[13px] text-muted-foreground"><Bdi>{tag.description}</Bdi></p>}
                        {canAiRemove && tag.ai_may_remove && <p className="text-[13px] text-muted-foreground">{t('aiMayRemove')}</p>}
                      </>
                    ) : undefined}
                    value={tag.contacts === undefined ? undefined
                      : <PeopleCount count={tag.contacts.toLocaleString(locale)} unit={tContacts('segmentsTab.people', { count: tag.contacts })} />}
                    onOpen={canManage ? () => startEdit(tag) : undefined}
                    menuLabel={t('actionsFor', { name: tag.name })}
                    menu={canManage && (
                      <>
                        <DropdownMenuItem onClick={() => startEdit(tag)}>
                          <Pencil className="size-4" />
                          {t('editTag')}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator className="bg-border" />
                        <DropdownMenuItem variant="destructive" onClick={() => confirmDelete(tag)}>
                          <Trash2 className="size-4" />
                          {t('deleteTag')}
                        </DropdownMenuItem>
                      </>
                    )}
                  />
                ))}
              </ManageGroup>
            </section>
          ))}
          </div>
        )}
        {dialogs}
      </>
    );
  }

  return (
    <SettingsGroup title={t('tagsTitle')} footer={t('tagsDesc')}
      action={loading || !canManage ? undefined : (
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
                          title={tagHint(tag)}
                          className="group inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium transition-colors"
                          style={{
                            backgroundColor: `${tag.color}20`,
                            color: `color-mix(in srgb, ${tag.color} 55%, var(--foreground))`,
                            border: `1px solid ${tag.color}40`,
                          }}
                        >
                          <TagMark tag={tag} />
                          <Bdi>{tag.name}</Bdi>
                          {canManage && <><button
                            type="button"
                            onClick={() => startEdit(tag)}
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
                          </button></>}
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

function CategoryField({ id, value, onChange, disabled }: { id: string; value: string; onChange: (value: string) => void; disabled?: boolean }) {
  const t = useTranslations('Settings.tagsAndFields');
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('categoryLabel')}</Label>
      <Input id={id} value={value} maxLength={40} list="tag-categories" placeholder={t('categoryPlaceholder')} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

/** The fields of a tag. `extras`: emoji and description, which need the contact table tools. `renaming`: the name is in use already. */
function TagFields({ id, form, onChange, fault, disabled, nameMax, extras, renaming }: {
  id: string; form: TagForm; onChange: (form: TagForm) => void; fault: TagFault | null; disabled: boolean; nameMax: number; extras: boolean; renaming?: boolean;
}) {
  const t = useTranslations('Settings.tagsAndFields');
  const tComposer = useTranslations('Inbox.composer');
  const tProfile = useTranslations('Settings.businessProfile');
  const taken = fault === 'name_taken';
  const badEmoji = fault === 'emoji';
  // The fields were off while the server answered, so the keyboard goes back to the one that is wrong.
  useEffect(() => {
    if (fault && !disabled) document.getElementById(`${id}-${fault === 'emoji' ? 'emoji' : 'name'}`)?.focus();
  }, [fault, disabled, id]);
  const hint = (bad: boolean, error: string, text: string | null, key: string) => (bad
    ? <p id={`${id}-${key}-hint`} role="alert" className="text-xs text-destructive">{error}</p>
    : text && <p id={`${id}-${key}-hint`} className="text-xs text-muted-foreground">{text}</p>);
  return (
    <>
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-name`}>{t('tagNameLabel')}</Label>
        <Input id={`${id}-name`} placeholder={t('placeholder')} value={form.name} onChange={(e) => onChange({ ...form, name: e.target.value })}
          disabled={disabled} maxLength={nameMax} aria-invalid={taken || undefined} aria-describedby={taken || renaming ? `${id}-name-hint` : undefined} />
        {hint(taken, t('manage.nameTaken'), renaming ? t('manage.renameHint') : null, 'name')}
      </div>
      {extras && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-emoji`}>{tComposer('emoji')}</Label>
          <div className="flex items-center gap-1">
            <Input id={`${id}-emoji`} value={form.emoji} onChange={(e) => onChange({ ...form, emoji: e.target.value })} disabled={disabled} maxLength={16}
              autoComplete="off" className="w-20 text-center text-lg" aria-invalid={badEmoji || undefined} aria-describedby={`${id}-emoji-hint`} />
            <EmojiPicker disabled={disabled} onPick={(emoji) => onChange({ ...form, emoji })} />
          </div>
          {hint(badEmoji, t('manage.emojiInvalid'), t('manage.emojiHint'), 'emoji')}
        </div>
      )}
      <CategoryField id={`${id}-category`} value={form.category} onChange={(category) => onChange({ ...form, category })} disabled={disabled} />
      <TagColours value={form.color} onChange={(color) => onChange({ ...form, color })} disabled={disabled} />
      {extras && (
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-description`}>{tProfile('descriptionField')}</Label>
          <Textarea id={`${id}-description`} rows={2} dir="auto" value={form.description} maxLength={200} disabled={disabled} aria-describedby={`${id}-description-hint`}
            onChange={(e) => onChange({ ...form, description: e.target.value })} />
          {hint(false, '', t('manage.descriptionHint'), 'description')}
        </div>
      )}
    </>
  );
}
