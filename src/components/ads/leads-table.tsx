'use client';

// Leads tab of the Ads page: "From chats" shows the people who came from chat
// ads (chat-leads-list.tsx); "From forms", the default, shows Meta lead-ad
// leads with filters by form, ad and date, keyset paging, CSV export and
// per-lead erasure (admins), and
// "Message these people", which saves a lead-form segment and opens a new
// broadcast (agents and above, as POST /api/segments requires). Leads are
// never opted in to WhatsApp automatically.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useFeature } from '@/hooks/use-feature';
import { toast } from 'sonner';
import { Clock, Download, Inbox, Loader2, type LucideIcon, Megaphone, Trash2, TriangleAlert, UserRound } from 'lucide-react';


import { AreaLink } from '@/components/auth/area-link';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { MoreMenu } from '@/components/ui/page-header';
import { FilterChips, FilterField, FiltersPanel, type FilterChip } from '@/components/commerce/filter-panel';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { GROUP_SURFACE } from '@/components/ai/kit/page-kit';
import { AdsList, AdsRow, PersonAvatar } from './ads-ui';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { ChatLeadsList, type LeadsAd } from './chat-leads-list';
import { StageChip, useLeadDeals } from './lead-deal';
import { useCan } from '@/hooks/use-can';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { LeadDto } from '@/lib/meta-ads/leads';
import { DatePicker } from '@/components/ui/date-picker';

export interface LeadsTableProps {
  /** Admins may export and delete leads. */
  canManage: boolean;
  /** Start filtered to one lead form (Forms tab > View leads). */
  initialFormId?: string;
  /** Start filtered to one ad (an ad's details > View leads). */
  initialAd?: LeadsAd;
  /** The ad's chip was removed on From chats. */
  onClearAd?: () => void;
  /** Answers to forms, or people who came from a chat ad. */
  source?: 'forms' | 'chats';
  /** AD_LEAD_DEALS_ENABLED (status.leadDeals): stages, the filter by stage, deals from leads and the export of people from chats. */
  leadDeals?: boolean;
}

type Filters = { formId: string; adId: string; from: string; to: string; stage: string };
const EMPTY: Filters = { formId: '', adId: '', from: '', to: '', stage: '' };

/** Hands out request tokens; only the latest token may still update state. */
export function createRequestSequencer() {
  let latest = 0;
  return {
    next: () => ++latest,
    isCurrent: (token: number) => token === latest,
  };
}

function query(filters: Filters, cursor?: string | null): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/** What became of the form's auto-reply to this lead; null when there was none (or AD_LEAD_FOLLOWUP_ENABLED is off). */
export function followupText(lead: LeadDto, t: (key: string) => string): string | null {
  if (!lead.followup) return null;
  const { status, reason } = lead.followup;
  return [t(`leads.followup.${status}`), reason && t(`leads.followup.reason.${reason}`)].filter(Boolean).join(': ');
}

/** Whether the lead is in its form's Google Sheet; null when it was never meant to be (or AD_LEAD_SHEET_ENABLED is off). */
export function sheetText(lead: LeadDto, t: (key: string) => string): string | null {
  if (!lead.sheet) return null;
  const { status, reason } = lead.sheet;
  return [t(`leads.sheet.${status}`), reason && t(`leads.sheet.reason.${reason}`)].filter(Boolean).join(': ');
}

/** Saves the matching leads as a CSV file; returns the error to show, or null. */
export async function downloadLeadsCsv(search: string, fallback: string, path = '/api/meta-ads/leads/export'): Promise<string | null> {
  try {
    const res = await authFetch(`${path}${search}`);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return body.message || body.error || fallback;
    }
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'meta-leads.csv';
    link.click();
    URL.revokeObjectURL(url);
    return null;
  } catch {
    return fallback;
  }
}

/** A lead in one line: when, which form and ad, then the answers (or why there are none), its auto-reply and its Google Sheet row. */
export function leadSummary(lead: LeadDto, t: (key: string) => string, when: (iso: string) => string): string {
  const answers = lead.status !== 'fetched'
    ? [t(`leads.status.${lead.status}`)]
    : lead.answers.map((a) => a.values.join(', ')).filter(Boolean);
  return [when(lead.receivedAt), lead.formName || lead.formId, lead.adName || lead.adId, ...answers, followupText(lead, t), sheetText(lead, t)]
    .filter(Boolean)
    .join(' · ');
}

const LEAD_ICONS: Record<LeadDto['status'], LucideIcon> = {
  fetched: UserRound,
  pending: Clock,
  failed: TriangleAlert,
};

const NAME_FIELDS = ['full_name', 'first_name', 'last_name'];

/** The contact's name, else the name they typed in the form; and the other answers for the line under it. */
function describeLead(lead: LeadDto, t: (key: string) => string): { name: string; rest: string; named: boolean } {
  const answer = (key: string) => lead.answers.find((a) => a.name === key)?.values.join(', ') ?? '';
  const typed = answer('full_name') || [answer('first_name'), answer('last_name')].filter(Boolean).join(' ');
  const named = !!(lead.contactName || typed);
  // Until Facebook hands over the answers nobody knows who it is: not the same as having no contact.
  const name = lead.contactName || typed || t(lead.status === 'fetched' ? 'leads.noContact' : 'leads.newLead');
  const rest = lead.answers
    .filter((a) => !(name === typed && NAME_FIELDS.includes(a.name)))
    .map((a) => a.values.join(', '))
    .filter(Boolean)
    .join(' · ');
  return { name, rest, named };
}

/** A form's field key as words: full_name -> Full name. */
function answerLabel(key: string): string {
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function Facts({ items }: { items: [key: string, label: string, value: string][] }) {
  return (
    <dl className={cn(GROUP_SURFACE, 'divide-y divide-separator')}>
      {items.map(([key, label, value]) => (
        <div key={key} className="px-4 py-2.5">
          <dt className="text-xs wrap-break-word text-muted-foreground">{label}</dt>
          <dd className="text-[15px] wrap-anywhere text-foreground">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What the Leads view shows: answers to forms, or people from chats. */
export type LeadsView = 'forms' | 'chats';

export function LeadsSwitch({ value, onChange }: { value: LeadsView; onChange: (view: LeadsView) => void }) {
  const t = useTranslations('Ads.chatLeads');
  return (
    <SegmentedControl aria-label={t('sourceLabel')} value={value} onValueChange={onChange}
      options={[{ value: 'forms', label: t('fromForms') }, { value: 'chats', label: t('fromChats') }]} />
  );
}

export function LeadsTable({ canManage, initialFormId, initialAd, onClearAd, source = 'forms', leadDeals = false }: LeadsTableProps) {
  const t = useTranslations('Ads');
  const tFilters = useTranslations('Commerce.filters');
  const tForm = useTranslations('Pipelines.form');
  const { formatWith } = useWorkspaceTime();
  const receivedWhen = (iso: string) => formatWith(iso, { dateStyle: 'medium', timeStyle: 'short' });
  const router = useRouter();
  const confirm = useConfirm();
  const canExport = useFeature('contacts.export') && canManage;
  // The segment is a contacts part, the campaign it opens belongs to campaigns.
  const canSave = useCan('send-messages', 'contacts');
  const canCampaignFeature = useFeature('campaigns.send');
  const canCampaign = useCan('send-messages', 'campaigns') && canCampaignFeature;
  const canSegment = canSave && canCampaign;
  const [filters, setFilters] = useState<Filters>(() => ({ ...EMPTY, formId: initialFormId ?? '', adId: initialAd?.id ?? '' }));
  const [forms, setForms] = useState<{ id: string; name: string | null }[]>([]);
  const [leads, setLeads] = useState<LeadDto[]>([]);
  // shortcut: the ads of the leads read so far, not every ad with leads; needs a server list once workspaces run many ads.
  const [ads, setAds] = useState<Record<string, string>>(() => (initialAd ? { [initialAd.id]: initialAd.name ?? initialAd.id } : {}));
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  // One person can have sent several forms: each of their rows gets the deal.
  const deals = useLeadDeals(leadDeals && source === 'forms', (contactId, deal) =>
    setLeads((prev) => prev.map((l) => (l.contactId === contactId ? { ...l, deal } : l))));

  useEffect(() => {
    authFetch('/api/meta-ads/leads/forms')
      .then(async (res) => (res.ok ? setForms((await res.json()).forms ?? []) : undefined))
      .catch(() => undefined);
  }, []);

  // A newer load (another filter, or the first page after a filter change)
  // supersedes older ones, so a slow stale response never overwrites or
  // appends to the current results.
  const sequencer = useRef(createRequestSequencer());
  const load = useCallback(async (next: Filters, after: string | null) => {
    const token = sequencer.current.next();
    setLoading(true);
    setFailed(false);
    try {
      const res = await authFetch(`/api/meta-ads/leads${query(next, after)}`);
      if (!res.ok) throw new Error('load');
      const body = (await res.json()) as { leads: LeadDto[]; nextCursor: string | null };
      if (!sequencer.current.isCurrent(token)) return;
      setLeads((prev) => (after ? [...prev, ...body.leads] : body.leads));
      setCursor(body.nextCursor);
      setAds((prev) => body.leads.reduce((all, l) => (l.adId && (l.adName || !all[l.adId]) ? { ...all, [l.adId]: l.adName ?? l.adId } : all), prev));
    } catch {
      if (!sequencer.current.isCurrent(token)) return;
      // The leads already on screen stay; "Load more" is there to try again.
      if (after) toast.error(t('loadFailed'));
      else setFailed(true);
    } finally {
      if (sequencer.current.isCurrent(token)) setLoading(false);
    }
  }, [t]);

  // Reload from the first page whenever a filter changes.
  useEffect(() => {
    void load(filters, null);
  }, [filters, load]);

  async function exportCsv() {
    setBusy('export');
    const error = await downloadLeadsCsv(query(filters), t('loadFailed'));
    if (error) toast.error(error);
    setBusy(null);
  }

  async function exportChats(search: string) {
    const error = await downloadLeadsCsv(search, t('loadFailed'), '/api/meta-ads/referrals/people/export');
    if (error) toast.error(error);
  }

  async function remove(lead: LeadDto) {
    if (!(await confirm({ title: t('leads.deleteConfirm'), confirmLabel: t('leads.deleteLead'), destructive: true }))) return;
    setBusy(lead.id);
    try {
      const res = await authFetch(`/api/meta-ads/leads/${lead.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        toast.error(body.message || body.error || t('loadFailed'));
        return;
      }
      setLeads((prev) => prev.filter((l) => l.id !== lead.id));
      toast.success(t('leads.deleted'));
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setBusy(null);
    }
  }

  async function broadcastToLeads() {
    setBusy('broadcast');
    try {
      const form = forms.find((f) => f.id === filters.formId);
      const res = await authFetch('/api/segments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // With the time, so a second campaign to the same form does not meet a taken name.
          name: `${t('leads.segmentName', { form: form?.name || filters.formId || t('leads.allForms') }).slice(0, 65)} · ${receivedWhen(new Date().toISOString())}`.slice(0, 100),
          filter: { conditions: [{ field: 'lead_form', op: 'submitted_any', formIds: filters.formId ? [filters.formId] : [] }] },
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error || t('leads.segmentFailed'));
        return;
      }
      toast.success(t('leads.segmentCreated'));
      router.push(`/broadcasts/new?segmentId=${encodeURIComponent(body.segment.id)}`);
    } catch {
      toast.error(t('leads.segmentFailed'));
    } finally {
      setBusy(null);
    }
  }

  const set = (key: keyof Filters) => (value: string) => setFilters((prev) => ({ ...prev, [key]: value }));
  // On phones form, ad and dates sit in one Filters panel; each pick shows as a removable chip.
  const chips: FilterChip[] = [
    filters.formId && { key: 'form', label: forms.find((f) => f.id === filters.formId)?.name || filters.formId, clear: () => set('formId')('') },
    filters.adId && { key: 'ad', label: ads[filters.adId] ?? filters.adId, clear: () => set('adId')('') },
    filters.from && { key: 'from', label: `${t('leads.from')} ${filters.from}`, clear: () => set('from')('') },
    filters.to && { key: 'to', label: `${t('leads.to')} ${filters.to}`, clear: () => set('to')('') },
    filters.stage && { key: 'stage', label: deals.filterText(filters.stage), clear: () => set('stage')('') },
  ].filter((c): c is FilterChip => !!c);
  const clearFilters = () => setFilters(EMPTY);
  // A segment knows the form, not the ad or the dates: with those set, a campaign would reach more people than the list shows.
  const narrowed = !!(filters.adId || filters.from || filters.to);
  const noCampaign = busy !== null || narrowed || !!filters.stage || failed || leads.length === 0;
  const open = leads.find((l) => l.id === openId) ?? null;
  const dealActions = open ? deals.actions({ ...open, name: describeLead(open, t).name }) : [];
  // The same fields sit in the row (sm and wider) and in the phone's Filters panel.
  const formField = (
    <OptionSelect aria-label={t('leads.form')} value={filters.formId} onValueChange={set('formId')}
      options={[{ value: '', label: t('leads.allForms') }, ...forms.map((f) => ({ value: f.id, label: f.name || f.id })),
        // A linked form not in the list (still loading, or the list failed) stays named in the box.
        ...(filters.formId && !forms.some((f) => f.id === filters.formId) ? [{ value: filters.formId, label: filters.formId }] : [])]} />
  );
  const adField = (
    <OptionSelect aria-label={t('leads.ad')} value={filters.adId} onValueChange={set('adId')}
      options={[{ value: '', label: t('leads.allAds') }, ...Object.entries(ads).map(([value, label]) => ({ value, label }))]} />
  );
  const dateField = (key: 'from' | 'to') => (
    <DatePicker label={t(`leads.${key}`)} value={filters[key]} onChange={set(key)} variant="field" />
  );

  // Which of the two notes say why no campaign can be sent.
  const campaignNotes = [narrowed && 'leads-campaign-note', filters.stage && 'leads-stage-note'].filter(Boolean).join(' ');

  return (
    <div data-support-area="ads.leads" className="space-y-3">
      {source === 'chats' ? (
        <ChatLeadsList canSegment={canSegment} ad={initialAd} onClearAd={onClearAd} leadDeals={leadDeals} onExport={leadDeals && canExport ? exportChats : undefined} />
      ) : (
      <>
        <div className="flex flex-wrap items-center gap-2">
          <div className="sm:hidden">
            <FiltersPanel count={chips.length} onClear={clearFilters}>
              <FilterField label={t('leads.form')}>{formField}</FilterField>
              <FilterField label={t('leads.ad')}>{adField}</FilterField>
              {deals.shown && <FilterField label={tForm('stage')}>{deals.filter(filters.stage, set('stage'))}</FilterField>}
              <div className="grid gap-2 min-[360px]:grid-cols-2">
                <FilterField label={t('leads.from')}>{dateField('from')}</FilterField>
                <FilterField label={t('leads.to')}>{dateField('to')}</FilterField>
              </div>
            </FiltersPanel>
          </div>
          <div data-testid="leads-filters" className="hidden sm:contents">
            <div className="w-40">{formField}</div>
            <div className="w-40">{adField}</div>
            {deals.shown && <div className="w-40">{deals.filter(filters.stage, set('stage'))}</div>}
            <div className="flex flex-wrap items-center gap-2">
              {(['from', 'to'] as const).map((key) => (
                <div key={key} className="flex items-center gap-1.5">
                  <span className="text-[13px] text-muted-foreground">{t(`leads.${key}`)}</span>
                  <div className="w-36">{dateField(key)}</div>
                </div>
              ))}
            </div>
            {chips.length > 0 && <Button type="button" variant="ghost" onClick={clearFilters}>{tFilters('clear')}</Button>}
          </div>
          {/* Phones: one row, the two actions behind "...". */}
          {canSegment && (
            <div className="ms-auto sm:hidden">
              <MoreMenu actions={[
                { label: t('chatLeads.message'), icon: Megaphone, disabled: noCampaign, onSelect: () => void broadcastToLeads() },
                ...(canExport ? [{ label: t('exportCsv'), icon: Download, disabled: busy !== null, onSelect: () => void exportCsv() }] : []),
              ]} />
            </div>
          )}
          <div className="ms-auto hidden flex-wrap gap-2 sm:flex">
            {canSegment && (
              <Button type="button" variant="outline" disabled={noCampaign} onClick={broadcastToLeads}
                aria-describedby={campaignNotes || undefined}>
                {busy === 'broadcast' ? <Loader2 className="size-4 animate-spin" /> : <Megaphone className="size-4" />}
                {t('chatLeads.message')}
              </Button>
            )}
            {canExport && (
              <Button type="button" variant="outline" disabled={busy !== null} onClick={exportCsv}>
                {busy === 'export' ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
                {t('exportCsv')}
              </Button>
            )}
          </div>
        </div>

        {chips.length > 0 && <div className="sm:hidden"><FilterChips chips={chips} onClearAll={clearFilters} /></div>}
        {canSegment && narrowed && <p id="leads-campaign-note" className="text-xs text-muted-foreground">{t('leads.campaignNarrowed')}</p>}
        {canSegment && filters.stage && <p id="leads-stage-note" className="text-xs text-muted-foreground">{t('leads.pipeline.campaignStage')}</p>}

        {failed ? (
          <InlineError message={t('loadFailed')} onRetry={() => void load(filters, null)} />
        ) : !loading && leads.length === 0 ? (
          <div data-testid="leads-empty" className="rounded-group border border-separator bg-grouped-surface">
            {chips.length > 0
              ? <EmptyState icon={Inbox} title={t('leads.noMatch')} action={<Button type="button" variant="outline" onClick={clearFilters}>{tFilters('clear')}</Button>} />
              : <EmptyState icon={Inbox} title={t('leads.empty')} body={t('leads.emptyHelp')} />}
          </div>
        ) : (
          leads.length > 0 && (
            <AdsList data-testid="leads-list">
              {leads.map((lead) => {
                const { name, rest, named } = describeLead(lead, t);
                return (
                  <AdsRow
                    key={lead.id}
                    data-testid="lead-row"
                    leading={<PersonAvatar name={named ? name : null} icon={LEAD_ICONS[lead.status]} />}
                    name={name}
                    badge={lead.deal && <StageChip deal={lead.deal} />}
                    detail={lead.status !== 'fetched' ? t(`leads.statusHelp.${lead.status}`) : <span className="max-sm:line-clamp-1 max-sm:break-all">{rest}</span>}
                    note={(lead.followup || lead.sheet) && (
                      <span className="text-muted-foreground">
                        {lead.followup && <span className="block">{followupText(lead, (key) => t(key))}</span>}
                        {lead.sheet && <span className={cn('block', (lead.sheet.status === 'failed' || lead.sheet.status === 'unclear') && 'text-destructive')}>{sheetText(lead, (key) => t(key))}</span>}
                      </span>
                    )}
                    value={
                      <>
                        <span className="block wrap-anywhere sm:max-w-56">{lead.formName || lead.formId || '-'}</span>
                        <span className="block">{receivedWhen(lead.receivedAt)}</span>
                      </>
                    }
                    onOpen={() => setOpenId(lead.id)}
                    action={busy === lead.id ? <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden /> : undefined}
                    actions={[...deals.actions({ ...lead, name }), ...(canManage ? [{
                      label: t('leads.deleteLead'), icon: <Trash2 className="size-4" />, destructive: true,
                      disabled: busy !== null, onSelect: () => void remove(lead),
                    }] : [])]}
                    actionsLabel={t('actionsFor', { name })}
                  />
                );
              })}
            </AdsList>
          )
        )}

        {/* First load: placeholders shaped like the list; loading more: a small spinner by the button. */}
        {loading && (leads.length === 0 ? <PageLoading rows={4} /> : <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />)}
        {cursor && !loading && (
          <Button type="button" variant="outline" size="sm" onClick={() => load(filters, cursor)}>{t('leads.loadMore')}</Button>
        )}

        <p className="text-xs text-muted-foreground">{t('leads.notOptedIn')}</p>
      </>
      )}

      <Sheet open={open !== null} onOpenChange={(next) => { if (!next) setOpenId(null); }}>
        <SheetContent size="md" className="w-full overflow-y-auto" data-support-area="ads.leads">
          {open && (
            <>
              <SheetHeader className="pe-12">
                <SheetTitle className="wrap-break-word text-lg font-semibold">{describeLead(open, t).name}</SheetTitle>
              </SheetHeader>
              <div className="space-y-5 px-4 pb-6">
                {open.status !== 'fetched' ? (
                  <p className="text-sm text-muted-foreground">{t(`leads.statusHelp.${open.status}`)}</p>
                ) : open.answers.length > 0 && (
                  <Facts items={open.answers.map((a) => [a.name, answerLabel(a.name), a.values.join(', ') || '-'])} />
                )}
                <Facts items={[
                  ['form', t('leads.form'), open.formName || open.formId || '-'],
                  ['ad', t('leads.ad'), open.adName || open.adId || '-'],
                  ['contact', t('leads.contact'), open.contactName || t('leads.noContact')],
                  ['received', t('leads.receivedAt'), receivedWhen(open.receivedAt)],
                  ...(open.contactId && open.deal !== undefined ? [['stage', tForm('stage'), deals.stageText(open.deal)] as [string, string, string]] : []),
                  ...(open.followup ? [['followup', t('forms.followup.button'), followupText(open, (key) => t(key)) ?? '-'] as [string, string, string]] : []),
                  ...(open.sheet ? [['sheet', t('forms.sheet.button'), sheetText(open, (key) => t(key)) ?? '-'] as [string, string, string]] : []),
                ]} />
                {/* Notes, chats and a template message all start from the contact. */}
                {open.contactId && (
                  <AreaLink hide href={`/contacts?contact=${open.contactId}`} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                    <UserRound className="size-4" /> {t('leads.openContact')}
                  </AreaLink>
                )}
                {dealActions.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {dealActions.map((a) => (
                      <Button key={a.label} type="button" variant="outline" size="sm" onClick={() => { setOpenId(null); a.onSelect(); }}>{a.icon} {a.label}</Button>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
      {deals.dialog}
    </div>
  );
}
