'use client';

// Forms tab of the Ads page: the Meta instant forms this workspace knows
// (GET /api/meta-ads/leads/forms: forms made here, plus forms leads came from),
// each opening its leads. Admins with ad creation on make a new form on the
// connected Page (LeadFormDialog, POST /api/meta-ads/leadforms).

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClipboardList, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import { LeadFormDialog } from './lead-form-dialog';

export interface LeadFormOption { id: string; name: string | null }

/** The loaded forms: an empty state (with New form for admins), or one row per form opening its leads. */
export function LeadFormsList({ forms, newForm, onViewLeads }: {
  forms: LeadFormOption[];
  newForm?: ReactNode;
  onViewLeads: (formId: string) => void;
}) {
  const t = useTranslations('Ads.forms');
  if (forms.length === 0) {
    return (
      <div className="rounded-group border border-separator bg-grouped-surface">
        <EmptyState icon={ClipboardList} title={t('empty')} action={newForm} />
      </div>
    );
  }
  return (
    <>
      {newForm && <div className="flex justify-end">{newForm}</div>}
      <GroupedList>
        {forms.map((form) => (
          <GroupedListRow
            key={form.id}
            leading={<ClipboardList className="size-4 text-primary" aria-hidden />}
            title={form.name || t('unnamed')}
            subtitle={form.id}
            trailing={(
              <Button type="button" size="sm" variant="outline" onClick={() => onViewLeads(form.id)}
                aria-label={t('viewLeadsNamed', { form: form.name || form.id })}>
                {t('viewLeads')}
              </Button>
            )}
          />
        ))}
      </GroupedList>
    </>
  );
}

export function LeadFormsPanel({ canCreate, onViewLeads }: {
  /** Admin, Meta connected and ad creation on. */
  canCreate: boolean;
  onViewLeads: (formId: string) => void;
}) {
  const t = useTranslations('Ads.forms');
  const [forms, setForms] = useState<LeadFormOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await authFetch('/api/meta-ads/leads/forms', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setForms(((await res.json()) as { forms?: LeadFormOption[] }).forms ?? []);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const newForm = canCreate ? (
    <Button type="button" size="sm" onClick={() => setCreating(true)} data-testid="ads-new-form">
      <Plus className="size-4" /> {t('new')}
    </Button>
  ) : undefined;

  return (
    <div data-support-area="ads.lead-forms" className="space-y-3" data-testid="ads-forms">
      {failed ? (
        <InlineError message={t('loadFailed')} onRetry={() => void load()} />
      ) : forms === null ? (
        <PageLoading />
      ) : (
        <LeadFormsList forms={forms} newForm={newForm} onViewLeads={onViewLeads} />
      )}
      <LeadFormDialog open={creating} onOpenChange={setCreating} onCreated={(form) => {
        setForms((list) => [...(list ?? []).filter((f) => f.id !== form.id), { id: form.id, name: form.name }]);
      }} />
    </div>
  );
}
