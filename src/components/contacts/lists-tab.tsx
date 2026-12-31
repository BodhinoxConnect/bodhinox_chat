'use client';

// Contacts > Lists: the static lists as rows with their size, a way to open
// the people in each, export them and delete the list (the contacts stay).
// Same endpoints as the People table's list picker (GET/POST /api/lists,
// DELETE /api/lists/[id]).
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Download, List, Loader2, Plus, Trash2, Users } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { fetchLists, type ListSummary } from '@/lib/audience/client';
import { planAllows, usePlan } from '@/lib/billing/client';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { ContactsPage } from './contacts-header';
import { ManageGroup, ManageRow, PeopleCount } from './manage-rows';
import { NewListDialog } from './new-list-dialog';
import { downloadContactsCsv } from './contacts-client';

export function ListsTab() {
  const t = useTranslations('Contacts.redesign');
  const tp = useTranslations('Contacts.page');
  const tSide = useTranslations('Sidebar');
  const router = useRouter();
  const confirm = useConfirm();
  const canEdit = useCan('send-messages');
  const canEditSettings = useCan('edit-settings');
  const plan = usePlan();
  const canExport = useFeature('contacts.export') && canEditSettings && planAllows(plan, 'contact_export');

  const [lists, setLists] = useState<ListSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [newOpen, setNewOpen] = useState(false);

  /** Reads the lists again after a change on this page. */
  const load = useCallback(async () => {
    const loaded = await fetchLists().catch(() => null);
    setFailed(!loaded);
    setLists(loaded);
  }, []);

  useEffect(() => {
    let live = true;
    fetchLists()
      .then((loaded) => {
        if (live) setLists(loaded);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, []);

  // v3.1-b: a large frozen segment is copied in by a job; look again until it is done.
  const copying = lists?.some((list) => list.freeze_state === 'pending') ?? false;
  useEffect(() => {
    if (!copying) return;
    const timer = setInterval(() => { fetchLists().then(setLists).catch(() => {}); }, 5_000);
    return () => clearInterval(timer);
  }, [copying]);

  const view = (list: ListSummary) => router.push(`/contacts?list=${list.id}`);

  async function exportPeople(list: ListSummary) {
    const done = await downloadContactsCsv(`listId=${list.id}`);
    if (!done.ok) toast.error(done.error || tp('segments.exportFailed'));
  }

  async function remove(list: ListSummary) {
    if (!(await confirm({ title: tp('lists.deleteConfirm', { name: list.name }), confirmLabel: tp('lists.deleteList'), destructive: true }))) return;
    const res = await authFetch(`/api/lists/${list.id}`, { method: 'DELETE' }).catch(() => null);
    if (!res?.ok) {
      toast.error(tp('lists.deleteFailed'));
      return;
    }
    toast.success(tp('lists.deleted'));
    void load();
  }

  const newButton = canEdit && (
    <Button onClick={() => setNewOpen(true)}>
      <Plus className="size-4" />
      {tp('lists.newList')}
    </Button>
  );

  return (
    <ContactsPage data-support-area="contacts.lists" title={tSide('lists')} primaryAction={newButton}>
      {failed ? (
        <InlineError message={tp('lists.loadFailed')} onRetry={() => { setFailed(false); void load(); }} />
      ) : lists === null ? (
        <PageLoading rows={4} />
      ) : lists.length === 0 ? (
        <EmptyState
          icon={List}
          title={t('listsTab.emptyTitle')}
          body={t('listsTab.emptyText')}
          className="rounded-group border border-border bg-card py-16"
        />
      ) : (
        <ManageGroup data-list-list>
          {lists.map((list) => (
            <ListRow
              key={list.id}
              list={list}
              canEdit={canEdit}
              canExport={canExport}
              onView={() => view(list)}
              onExport={() => void exportPeople(list)}
              onDelete={() => void remove(list)}
            />
          ))}
        </ManageGroup>
      )}

      <NewListDialog open={newOpen} onOpenChange={setNewOpen} onCreated={() => load()} />
    </ContactsPage>
  );
}

/** One list as a row: its name (opens the people in it), its size and one "..." menu (View people, Export for admins, Delete for agents and up). */
export function ListRow({ list, canEdit, canExport, onView, onExport, onDelete }: {
  list: ListSummary;
  canEdit: boolean;
  canExport: boolean;
  onView: () => void;
  onExport: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations('Contacts.redesign');
  const locale = useLocale();
  // v3.1-b: still being filled, or never filled, there is nobody to see or export.
  const ready = !list.freeze_state;
  const exportable = canExport && ready;
  return (
    <ManageRow
      data-list-row
      icon={<List />}
      name={<>{list.name}{ready && <span className="sr-only">, {t('segmentsTab.view')}</span>}</>}
      title={list.name}
      href={ready ? `/contacts?list=${list.id}` : undefined}
      detail={list.freeze_state === 'pending' ? (
        <p role="status" className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          {t('listsTab.copying')}
        </p>
      ) : list.freeze_state === 'failed' ? (
        <p className="text-[13px] text-amber-700 dark:text-amber-300">{t('listsTab.copyFailed')}</p>
      ) : undefined}
      value={ready ? <PeopleCount count={list.member_count.toLocaleString(locale)} unit={t('segmentsTab.people', { count: list.member_count })} /> : undefined}
      menuLabel={t('segmentsTab.actionsFor', { name: list.name })}
      menu={(canEdit || exportable) && (
        <>
          {ready && (
            <DropdownMenuItem onClick={onView}>
              <Users className="size-4" />
              {t('segmentsTab.view')}
            </DropdownMenuItem>
          )}
          {exportable && (
            <DropdownMenuItem onClick={onExport}>
              <Download className="size-4" />
              {t('segmentsTab.export')}
            </DropdownMenuItem>
          )}
          {canEdit && (
            <>
              {ready && <DropdownMenuSeparator className="bg-border" />}
              <DropdownMenuItem variant="destructive" onClick={onDelete}>
                <Trash2 className="size-4" />
                {t('segmentsTab.delete')}
              </DropdownMenuItem>
            </>
          )}
        </>
      )}
    />
  );
}
