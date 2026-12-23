'use client';

// Forms tab of the Ads page: the Meta instant forms this workspace knows
// (GET /api/meta-ads/leads/forms: forms made here, plus forms leads came from),
// each opening its leads and, for admins who can add ads, a new ad with it. Admins with ad creation on make a new form on the
// connected Page (LeadFormDialog, POST /api/meta-ads/leadforms).

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClipboardList, Megaphone, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { AdsIcon, AdsList, AdsRow } from '@/components/ads/ads-ui';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import { LeadFormDialog } from './lead-form-dialog';

export interface LeadFormOption { id: string; name: string | null }

/** The loaded forms: an empty state (with New form for admins), or one row per form opening its leads. */
export function LeadFormsList({ forms, newForm, onViewLeads, onCreateAd }: {
  forms: LeadFormOption[];
  newForm?: ReactNode;
  onViewLeads: (formId: string) => void;
  onCreateAd?: (formId: string) => void;
}) {
  const t = useTranslations('Ads.forms');
  const tAds = useTranslations('Ads');
  const [search, setSearch] = useState('');
  const wanted = search.trim().toLowerCase();
  const shown = wanted ? forms.filter((f) => (f.name ?? '').toLowerCase().includes(wanted) || f.id === wanted) : forms;
  if (forms.length === 0) {
    return (
      <div className="rounded-group border border-separator bg-grouped-surface">
        <EmptyState icon={ClipboardList} title={t('empty')} action={newForm} />
      </div>
    );
  }
  return (
    <div className="space-y-4">
    <div className="relative w-full sm:w-72">
      <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input type="search" value={search} maxLength={200} onChange={(e) => setSearch(e.target.value)} aria-label={t('search')} placeholder={t('search')} className="ps-9" />
    </div>
    {shown.length === 0 ? <p role="status" className="px-4 text-sm text-muted-foreground">{t('searchEmpty')}</p> : (
    <AdsList>
      {shown.map((form) => (
        <AdsRow
          key={form.id}
          leading={<AdsIcon icon={ClipboardList} />}
          name={form.name || t('unnamed')}
          detail={form.name ? undefined : form.id}
          action={(
            <Button type="button" size="sm" variant="outline" onClick={() => onViewLeads(form.id)}
              aria-label={t('viewLeadsNamed', { form: form.name || form.id })}>
              {t('viewLeads')}
            </Button>
          )}
          actions={onCreateAd && [{ label: tAds('links.adWithForm'), icon: <Megaphone className="size-4" aria-hidden />, onSelect: () => onCreateAd(form.id) }]}
          actionsLabel={tAds('actionsFor', { name: form.name || form.id })}
        />
      ))}
    </AdsList>
    )}
    </div>
  );
}

export function LeadFormsPanel({ canCreate, adding, onAddingChange, onViewLeads, onCreateAd, pageName }: {
  /** Admin, Meta connected and ad creation on. */
  canCreate: boolean;
  adding: boolean;
  onAddingChange: (open: boolean) => void;
  onViewLeads: (formId: string) => void;
  /** Left out when this member cannot add ads. */
  onCreateAd?: (formId: string) => void;
  /** For the new form's preview. */
  pageName?: string | null;
}) {
  const t = useTranslations('Ads.forms');
  const [forms, setForms] = useState<LeadFormOption[] | null>(null);
  const [failed, setFailed] = useState(false);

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
    <Button type="button" size="sm" variant="outline" onClick={() => onAddingChange(true)}>
      {t('new')}
    </Button>
  ) : undefined;

  return (
    <div data-support-area="ads.lead-forms" className="space-y-3" data-testid="ads-forms">
      {failed ? (
        <InlineError message={t('loadFailed')} onRetry={() => void load()} />
      ) : forms === null ? (
        <PageLoading />
      ) : (
        <LeadFormsList forms={forms} newForm={newForm} onViewLeads={onViewLeads} onCreateAd={onCreateAd} />
      )}
      <LeadFormDialog open={canCreate && adding} onOpenChange={onAddingChange} pageName={pageName} onCreated={(form) => {
        setForms((list) => [...(list ?? []).filter((f) => f.id !== form.id), { id: form.id, name: form.name }]);
      }} />
    </div>
  );
}
