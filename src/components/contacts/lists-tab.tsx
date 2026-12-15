'use client';

// Contacts > Lists: the static lists as cards with their size, a way to open
// the people in each, export them and delete the list (the contacts stay).
// Same endpoints as the People table's list picker (GET/POST /api/lists,
// DELETE /api/lists/[id]).
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Download, List, MoreHorizontal, Plus, Trash2, Users } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { authFetch } from '@/lib/auth/client';
import { fetchLists, type ListSummary } from '@/lib/audience/client';
import { planAllows, usePlan } from '@/lib/billing/client';
import { useCan } from '@/hooks/use-can';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoading } from '@/components/ui/page-loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { ContactsPage } from './contacts-header';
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
  const canExport = canEditSettings && planAllows(plan, 'contact_export');

  const [lists, setLists] = useState<ListSummary[] | null>(null);
  const [newOpen, setNewOpen] = useState(false);

  /** Reads the lists again after a change on this page. */
  const load = useCallback(async () => {
    const loaded = await fetchLists().catch(() => null);
    if (!loaded) toast.error(tp('lists.loadFailed'));
    setLists(loaded ?? []);
  }, [tp]);

  useEffect(() => {
    let live = true;
    fetchLists()
      .then((loaded) => {
        if (live) setLists(loaded);
      })
      .catch(() => {
        if (!live) return;
        toast.error(tp('lists.loadFailed'));
        setLists([]);
      });
    return () => {
      live = false;
    };
  }, [tp]);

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

  const newButton = (variant: 'default' | 'outline') => canEdit && (
    <Button variant={variant} onClick={() => setNewOpen(true)}>
      <Plus className="size-4" />
      {tp('lists.newList')}
    </Button>
  );

  return (
    <ContactsPage data-support-area="contacts.lists" title={tSide('lists')} primaryAction={newButton('default')}>
      {lists === null ? (
        <PageLoading rows={4} />
      ) : lists.length === 0 ? (
        <EmptyState
          icon={List}
          title={t('listsTab.emptyTitle')}
          body={t('listsTab.emptyText')}
          className="rounded-group border border-border bg-card py-16"
          action={newButton('outline')}
        />
      ) : (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(260px,100%),1fr))]">
          {lists.map((list) => (
            <ListCard
              key={list.id}
              list={list}
              canEdit={canEdit}
              canExport={canExport}
              onView={() => view(list)}
              onExport={() => void exportPeople(list)}
              onDelete={() => void remove(list)}
            />
          ))}
        </div>
      )}

      <NewListDialog open={newOpen} onOpenChange={setNewOpen} onCreated={() => load()} />
    </ContactsPage>
  );
}

/** One list as a card: its size, View, and a menu with Export (admins) and Delete (agents and up). */
export function ListCard({ list, canEdit, canExport, onView, onExport, onDelete }: {
  list: ListSummary;
  canEdit: boolean;
  canExport: boolean;
  onView: () => void;
  onExport: () => void;
  onDelete: () => void;
}) {
  const t = useTranslations('Contacts.redesign');
  const locale = useLocale();
  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
      <div className="flex min-w-0 items-start justify-between gap-2">
        <h2 className="min-w-0 truncate text-[15px] font-semibold text-foreground" title={list.name}>{list.name}</h2>
        {(canEdit || canExport) && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" className="-mr-1 -mt-1 shrink-0 text-muted-foreground" aria-label={t('segmentsTab.actionsFor', { name: list.name })} />}
            >
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="bg-popover border-border">
              {canExport && (
                <DropdownMenuItem onClick={onExport}>
                  <Download className="size-4" />
                  {t('segmentsTab.export')}
                </DropdownMenuItem>
              )}
              {canExport && canEdit && <DropdownMenuSeparator className="bg-border" />}
              {canEdit && (
                <DropdownMenuItem variant="destructive" onClick={onDelete}>
                  <Trash2 className="size-4" />
                  {t('segmentsTab.delete')}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <div className="flex min-w-0 items-baseline gap-2">
        <strong className="text-[26px] leading-none font-bold tracking-tight tabular-nums text-foreground">{list.member_count.toLocaleString(locale)}</strong>
        <span className="text-[13px] text-muted-foreground">{t('segmentsTab.people', { count: list.member_count })}</span>
      </div>
      <div>
        <Button variant="outline" size="sm" onClick={onView}>
          <Users className="size-3.5" />
          {t('segmentsTab.view')}
        </Button>
      </div>
    </article>
  );
}
