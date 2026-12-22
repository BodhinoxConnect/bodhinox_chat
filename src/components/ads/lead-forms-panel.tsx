'use client';

// Forms tab of the Ads page: the Meta instant forms this workspace knows
// (GET /api/meta-ads/leads/forms: forms made here, plus forms leads came from),
// each opening its leads. Admins with ad creation on make a new form on the
// connected Page (LeadFormDialog, POST /api/meta-ads/leadforms). While
// AD_LEAD_FOLLOWUP_ENABLED is on, each form also shows its auto-reply (LeadFollowupDialog).

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClipboardList, MessageSquareReply, Plus, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import type { LeadFollowupSettings } from '@/lib/meta-ads/lead-followup';
import { LeadFollowupDialog } from './lead-followup-dialog';
import { LeadFormDialog } from './lead-form-dialog';

/** Below sm a row's button is a 44px square with an icon. */
const PHONE_ICON_BUTTON = 'max-sm:size-11 max-sm:px-0';

export interface LeadFormOption { id: string; name: string | null }

/** The loaded forms: an empty state (with New form for admins), or one row per form opening its leads. */
export function LeadFormsList({ forms, newForm, followup, onViewLeads }: {
  forms: LeadFormOption[];
  newForm?: ReactNode;
  /** The auto-reply of each form: whether it is on, and opening it. Absent while the feature is off. */
  followup?: { isOn: (formId: string) => boolean; onOpen: (form: LeadFormOption) => void };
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
            // The auto-reply state goes under the name and the two buttons are icons on a phone, so the name keeps its room.
            subtitle={followup ? (
              <>
                <span className="block truncate">{form.id}</span>
                <Badge className="mt-1" variant={followup.isOn(form.id) ? 'default' : 'outline'}>{followup.isOn(form.id) ? t('followup.on') : t('followup.off')}</Badge>
              </>
            ) : form.id}
            trailing={(
              <span className="flex items-center gap-2">
                {followup && (
                  <Button type="button" size="sm" variant="outline" className={PHONE_ICON_BUTTON} onClick={() => followup.onOpen(form)}
                    aria-label={t('followup.buttonNamed', { form: form.name || form.id })}>
                    <MessageSquareReply className="sm:hidden" aria-hidden />
                    <span className="max-sm:hidden">{t('followup.button')}</span>
                  </Button>
                )}
                <Button type="button" size="sm" variant="outline" className={followup && PHONE_ICON_BUTTON} onClick={() => onViewLeads(form.id)}
                  aria-label={t('viewLeadsNamed', { form: form.name || form.id })}>
                  {followup ? (
                    <>
                      <Users className="sm:hidden" aria-hidden />
                      <span className="max-sm:hidden">{t('viewLeads')}</span>
                    </>
                  ) : t('viewLeads')}
                </Button>
              </span>
            )}
          />
        ))}
      </GroupedList>
    </>
  );
}

export function LeadFormsPanel({ canCreate, followupEnabled = false, canManage = false, onViewLeads }: {
  /** Admin, Meta connected and ad creation on. */
  canCreate: boolean;
  /** AD_LEAD_FOLLOWUP_ENABLED (status.leadFollowup). */
  followupEnabled?: boolean;
  /** Admins may change a form's auto-reply; others see it. */
  canManage?: boolean;
  onViewLeads: (formId: string) => void;
}) {
  const t = useTranslations('Ads.forms');
  const [forms, setForms] = useState<LeadFormOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);
  const [followup, setFollowup] = useState<LeadFollowupSettings | null>(null);
  const [editing, setEditing] = useState<LeadFormOption | null>(null);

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

  const loadFollowup = useCallback(async () => {
    try {
      const res = await authFetch('/api/meta-ads/leads/followup', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setFollowup((await res.json()) as LeadFollowupSettings);
    } catch {
      toast.error(t('followup.loadFailed'));
    }
  }, [t]);

  useEffect(() => { if (followupEnabled) void loadFollowup(); }, [followupEnabled, loadFollowup]);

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
        <LeadFormsList forms={forms} newForm={newForm} onViewLeads={onViewLeads}
          followup={followupEnabled && followup ? {
            isOn: (formId) => followup.rules.some((rule) => rule.formId === formId && rule.enabled),
            onOpen: setEditing,
          } : undefined} />
      )}
      {editing && followup && (
        <LeadFollowupDialog key={editing.id} form={editing} settings={followup} canManage={canManage} onClose={() => setEditing(null)}
          onChanged={(formId, rule) => setFollowup((prev) => prev && {
            ...prev, rules: [...prev.rules.filter((r) => r.formId !== formId), ...(rule ? [rule] : [])],
          })} />
      )}
      <LeadFormDialog open={creating} onOpenChange={setCreating} onCreated={(form) => {
        setForms((list) => [...(list ?? []).filter((f) => f.id !== form.id), { id: form.id, name: form.name }]);
      }} />
    </div>
  );
}
