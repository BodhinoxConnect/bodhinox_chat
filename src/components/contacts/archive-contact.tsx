'use client';

/** Archiving and restoring one contact (A07, 152): the question, the request, and the bar on the page of an archived contact. */
import { useCallback } from 'react';
import { Archive } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { apiRequest } from '@/components/appointments/shared';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import type { Contact } from '@/types';

type Archived = Pick<Contact, 'archived_at' | 'archived_by'>;

/** Asks before archiving, because running sequences end; restoring starts nothing and does not ask. Null: not done, and the member knows. */
export function useArchiveContact() {
  const t = useTranslations('Contacts.archive');
  const tTags = useTranslations('Settings.tagsAndFields.manage');
  const confirm = useConfirm();
  return useCallback(async (id: string, archived: boolean): Promise<Archived | null> => {
    if (archived && !(await confirm({ title: t('title', { count: 1 }), body: t('body'), confirmLabel: t('archive') }))) return null;
    const r = await apiRequest<{ contact: Archived }>(`/api/contacts/${encodeURIComponent(id)}/archive`, { method: 'POST', body: { archived } });
    if (!r.ok) {
      toast.error(r.status === 429 ? tTags('tooFast') : t('failed'));
      return null;
    }
    toast.success(t(archived ? 'done' : 'restored'));
    return { archived_at: r.data.contact.archived_at, archived_by: r.data.contact.archived_by };
  }, [t, tTags, confirm]);
}

export function ArchivedBar({ date, by, blocked, onRestore }: {
  date: string;
  /** Who archived it; null: not known. */
  by: string | null;
  /** A message from a blocked person does not bring them back, so the bar does not say it. */
  blocked: boolean;
  /** Absent for a member who may not change contacts. */
  onRestore?: () => void;
}) {
  const t = useTranslations('Contacts.archive');
  return (
    <div data-archived-bar data-support-area="contacts.profile.archived" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-muted px-4 py-3">
      <Archive className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-[13px] font-semibold text-foreground [overflow-wrap:anywhere]">{by ? t('onBy', { date, name: by }) : t('on', { date })}</p>
        {!blocked && <p className="text-[13px] text-muted-foreground">{t('hint')}</p>}
      </div>
      {onRestore && <Button variant="outline" size="sm" className="pointer-coarse:h-11" onClick={onRestore}>{t('restore')}</Button>}
    </div>
  );
}
