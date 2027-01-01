'use client';

// Forms tab of the Ads page: the Meta instant forms this workspace knows
// (GET /api/meta-ads/leads/forms: forms made here, plus forms leads came from),
// each opening its leads and, for admins who can add ads, a new ad with it. Admins with ad creation on make a new form on the
// connected Page (LeadFormDialog, POST /api/meta-ads/leadforms). While
// AD_LEAD_FOLLOWUP_ENABLED is on, each form also shows its auto-reply (LeadFollowupDialog), and while
// AD_LEAD_SHEET_ENABLED is on, admins choose its Google Sheet in the row's menu (LeadSheetDialog).

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ClipboardList, Megaphone, MessageSquareReply, Search, Table, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { AdsIcon, AdsList, AdsRow } from '@/components/ads/ads-ui';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import type { LeadFollowupSettings } from '@/lib/meta-ads/lead-followup';
import type { LeadSheetSettings } from '@/lib/meta-ads/lead-sheet';
import { LeadFollowupDialog, withSavedRule } from './lead-followup-dialog';
import { LeadSheetDialog } from './lead-sheet-dialog';
import { LeadFormDialog } from './lead-form-dialog';

/** Below sm a row's button is a 44px square with an icon. */
const PHONE_ICON_BUTTON = 'max-sm:size-11 max-sm:px-0';

export interface LeadFormOption { id: string; name: string | null }

/** The loaded forms: an empty state (with New form for admins), or one row per form opening its leads. */
export function LeadFormsList({ forms, newForm, followup, sheet, onViewLeads, onCreateAd }: {
  forms: LeadFormOption[];
  newForm?: ReactNode;
  /** The auto-reply of each form: whether it is on, and opening it. Absent while the feature is off. */
  followup?: { isOn: (formId: string) => boolean; onOpen: (form: LeadFormOption) => void };
  /** The Google Sheet of each form (admins): its state, null without one or when off, and opening it. Absent while the feature is off. */
  sheet?: { stateOf: (formId: string) => 'on' | 'attention' | null; onOpen: (form: LeadFormOption) => void };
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
      {shown.map((form) => {
        const sheetState = sheet?.stateOf(form.id);
        return (
        <AdsRow
          key={form.id}
          leading={<AdsIcon icon={ClipboardList} />}
          name={form.name || t('unnamed')}
          detail={form.name ? undefined : form.id}
          // The auto-reply state goes under the name and the two buttons are icons on a phone, so the name keeps its room.
          note={(followup || sheetState) && (
            <span className="flex flex-wrap gap-1.5">
              {followup && <Badge variant={followup.isOn(form.id) ? 'default' : 'outline'}>{followup.isOn(form.id) ? t('followup.on') : t('followup.off')}</Badge>}
              {sheetState && <Badge className="h-auto min-h-5 max-w-full whitespace-normal text-start" variant={sheetState === 'on' ? 'default' : 'destructive'}>{t(`sheet.${sheetState}`)}</Badge>}
            </span>
          )}
          action={(
            <>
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
            </>
          )}
          actions={[
            ...(onCreateAd ? [{ label: tAds('links.adWithForm'), icon: <Megaphone className="size-4" aria-hidden />, onSelect: () => onCreateAd(form.id) }] : []),
            ...(sheet ? [{ label: t('sheet.button'), icon: <Table className="size-4" aria-hidden />, onSelect: () => sheet.onOpen(form) }] : []),
          ]}
          actionsLabel={tAds('actionsFor', { name: form.name || form.id })}
        />
        );
      })}
    </AdsList>
    )}
    </div>
  );
}

export function LeadFormsPanel({ canCreate, followupEnabled = false, sheetEnabled = false, canManage = false, adding, onAddingChange, onViewLeads, onCreateAd, pageName, multiLogin = false }: {
  /** Admin, Meta connected and ad creation on. */
  canCreate: boolean;
  /** AD_LEAD_FOLLOWUP_ENABLED (status.leadFollowup). */
  followupEnabled?: boolean;
  /** AD_LEAD_SHEET_ENABLED with Google Sheets (status.leadSheet). */
  sheetEnabled?: boolean;
  /** Admins may change a form's auto-reply; others see it. */
  canManage?: boolean;
  adding: boolean;
  onAddingChange: (open: boolean) => void;
  onViewLeads: (formId: string) => void;
  /** Left out when this member cannot add ads. */
  onCreateAd?: (formId: string) => void;
  /** For the new form's preview. */
  pageName?: string | null;
  /** Several logins are on: a new form asks for its Page. */
  multiLogin?: boolean;
}) {
  const t = useTranslations('Ads.forms');
  const [forms, setForms] = useState<LeadFormOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [followup, setFollowup] = useState<LeadFollowupSettings | null>(null);
  const [editing, setEditing] = useState<LeadFormOption | null>(null);
  const [sheets, setSheets] = useState<LeadSheetSettings | null>(null);
  const [editingSheet, setEditingSheet] = useState<LeadFormOption | null>(null);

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

  const loadSheets = useCallback(async () => {
    try {
      const res = await authFetch('/api/meta-ads/leads/sheet', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setSheets((await res.json()) as LeadSheetSettings);
    } catch {
      toast.error(t('sheet.loadFailed'));
    }
  }, [t]);

  const showSheets = sheetEnabled && canManage;
  useEffect(() => { if (showSheets) void loadSheets(); }, [showSheets, loadSheets]);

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
        <LeadFormsList forms={forms} newForm={newForm} onViewLeads={onViewLeads} onCreateAd={onCreateAd}
          followup={followupEnabled && followup ? {
            isOn: (formId) => followup.rules.some((rule) => rule.formId === formId && rule.enabled),
            onOpen: setEditing,
          } : undefined}
          sheet={showSheets && sheets ? {
            stateOf: (formId) => {
              const rule = sheets.rules.find((r) => r.formId === formId);
              return !rule?.enabled ? null : rule.problem || !sheets.connected ? 'attention' : 'on';
            },
            onOpen: setEditingSheet,
          } : undefined} />
      )}
      {editing && followup && (
        <LeadFollowupDialog key={editing.id} form={editing} settings={followup} canManage={canManage} onClose={() => setEditing(null)}
          onChanged={(formId, rule, dailyLimit) => setFollowup((prev) => prev && withSavedRule(prev, formId, rule, dailyLimit))} />
      )}
      {editingSheet && sheets && (
        <LeadSheetDialog key={editingSheet.id} form={editingSheet} settings={sheets} onClose={() => setEditingSheet(null)} onChanged={setSheets} />
      )}
      <LeadFormDialog open={canCreate && adding} onOpenChange={onAddingChange} pageName={pageName} choosePage={multiLogin} onCreated={(form) => {
        setForms((list) => [...(list ?? []).filter((f) => f.id !== form.id), { id: form.id, name: form.name }]);
      }} />
    </div>
  );
}
