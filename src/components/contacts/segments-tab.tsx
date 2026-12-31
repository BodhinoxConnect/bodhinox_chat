'use client';

// Contacts > Segments: every saved segment as one row: its name (opens the people in it), its conditions
// in plain words, its live count and one "..." menu (View people, Use in campaign, Edit, Duplicate,
// Export people, Delete). Counts come from GET /api/segments/overview; writes go through the segment routes.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { Copy, Download, Filter, ListChecks, Loader2, Megaphone, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { authFetch } from '@/lib/auth/client';
import { formatMoney } from '@/lib/format/money';
import { useStages } from './use-stages';
import { useStoreCurrency } from './use-store-currency';
import { createClient } from '@/lib/data/client';
import { fetchLists, freezeSegment, type ListSummary, type SegmentSummary } from '@/lib/audience/client';
import type { AudienceCondition } from '@/lib/audience/filter';
import { campaignOpKey } from '@/lib/audience/outcomes';
import type { RfmOverview } from '@/lib/commerce/rfm';
import type { RfmGroup } from '@/lib/commerce/rfm-groups';
import { planAllows, usePlan } from '@/lib/billing/client';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { Tag } from '@/types';
import { ContactsPage } from './contacts-header';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { downloadContactsCsv, useCustomFields } from './contacts-client';
import { formatDay } from './format';
import { DeletePicture, ManageGroup, ManageRow, PeopleCount } from './manage-rows';
import { AskWindow } from './profile-section';
import { RfmCards } from './rfm-cards';
import { SegmentBuilderDialog } from './segment-builder-dialog';

interface SegmentCard extends SegmentSummary {
  /** The count failed or took too long: no number, but the segment is not broken. */
  unavailable?: true;
  /** With unavailable: only agents and above may see this segment's people. */
  agents_only?: true;
  total: number | null;
  sendable: number | null;
  sample: { id: string; name: string | null }[];
}

/** Why a segment has no number (a segmentsTab key); null when it has one. */
export function uncountedReason(card: Pick<SegmentCard, 'total' | 'unavailable' | 'agents_only'>): 'broken' | 'agentsOnly' | 'notCounted' | null {
  if (card.total !== null) return null;
  if (!card.unavailable) return 'broken';
  return card.agents_only ? 'agentsOnly' : 'notCounted';
}

export function SegmentsTab() {
  const t = useTranslations('Contacts.redesign');
  const ts = useTranslations('Contacts.segments');
  const tSide = useTranslations('Sidebar');
  const tf = useTranslations('Contacts.filters');
  const locale = useLocale();
  const router = useRouter();
  const db = createClient();
  const canEdit = useCan('send-messages');
  const canCampaignFeature = useFeature('campaigns.send');
  const canCampaign = useCan('send-messages', 'campaigns') && canCampaignFeature;
  const canEditSettings = useCan('edit-settings');
  const plan = usePlan();
  const canExport = useFeature('contacts.export') && canEditSettings && planAllows(plan, 'contact_export');
  const { data: channels } = useWorkspaceChannels();
  const whatsappOn = channels?.enabled.includes('whatsapp') ?? true;
  const { fields } = useCustomFields();

  const [cards, setCards] = useState<SegmentCard[] | null>(null);
  const stages = useStages(Boolean(cards?.some((card) => card.filter.conditions.some((c) => c.field === 'lead_stage'))));
  const [failed, setFailed] = useState(false);
  const currency = useStoreCurrency(!!cards?.some((card) => card.filter.conditions.some((c) => c.field === 'shop_spend')));
  // v1.4-i: the automatic best-customer groups; null while the switch is off and for a viewer.
  const [rfm, setRfm] = useState<RfmOverview | null>(null);
  // v3.1-b: "Freeze as a list" and the two new conditions; the server says so for agents and above.
  const [toolsOn, setToolsOn] = useState(false);
  const [prefill, setPrefill] = useState<AudienceCondition[] | undefined>();
  const [tags, setTags] = useState<Tag[]>([]);
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [campaigns, setCampaigns] = useState<{ id: string; name: string; channel?: string }[]>([]);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [editing, setEditing] = useState<SegmentSummary | null>(null);
  const [deleting, setDeleting] = useState<SegmentCard | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await authFetch('/api/segments/overview', { cache: 'no-store' }).catch(() => null);
    if (!res?.ok) {
      setFailed(true);
      return;
    }
    setFailed(false);
    const body = (await res.json()) as { segments: SegmentCard[]; rfm?: RfmOverview | null; audience_tools?: boolean };
    setCards(body.segments);
    setRfm(body.rfm ?? null);
    setToolsOn(body.audience_tools === true);
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      const [tagRes, listRes, sentRes] = await Promise.all([
        db.from('tags').select('*').order('name'),
        fetchLists().catch(() => [] as ListSummary[]),
        db.from('broadcasts').select('id,name,channel').in('status', ['sending', 'sent', 'failed']).order('created_at', { ascending: false }).limit(200),
      ]);
      if (!live) return;
      setTags((tagRes.data ?? []) as Tag[]);
      setLists(listRes);
      setCampaigns(sentRes.data ?? []);
    })();
    void load();
    return () => {
      live = false;
    };
  }, [db, load]);

  function changed() {
    void load();
  }

  function startNew(conditions?: AudienceCondition[]) {
    setEditing(null);
    setPrefill(conditions);
    setBuilderOpen(true);
  }

  async function duplicate(card: SegmentCard) {
    setBusy(true);
    try {
      let name = t('segmentsTab.copyName', { name: card.name }).slice(0, 100);
      for (let n = 2; cards?.some((c) => c.name.toLowerCase() === name.toLowerCase()) && n < 50; n++)
        name = t('segmentsTab.copyNameN', { name: card.name, n }).slice(0, 100);
      const res = await authFetch('/api/segments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, filter: card.filter }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || t('segmentsTab.duplicateFailed'));
        return;
      }
      toast.success(t('segmentsTab.duplicated'));
      changed();
    } finally {
      setBusy(false);
    }
  }

  /** Copies the people the segment matches now into a new list; a large one is filled by a job. */
  async function freeze(card: SegmentCard) {
    setBusy(true);
    try {
      const { list, queued } = await freezeSegment(card.id);
      const link = <Link href="/contacts/lists" className="font-medium underline">{t('segmentsTab.openLists')}</Link>;
      if (queued) toast.success(t('segmentsTab.frozenQueued', { name: list.name }), { description: link });
      else toast.success(t('segmentsTab.frozenDone', { name: list.name, count: list.member_count }), { description: link });
    } catch (error) {
      toast.error((error instanceof Error && error.message) || t('segmentsTab.freezeFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    const res = await authFetch(`/api/segments/${deleting.id}`, { method: 'DELETE' }).catch(() => null);
    setBusy(false);
    if (!res?.ok) {
      toast.error(t('segmentsTab.deleteFailed'));
      return;
    }
    toast.success(t('segmentsTab.deleted'));
    setDeleting(null);
    changed();
  }

  async function exportPeople(card: SegmentCard) {
    const done = await downloadContactsCsv(`segmentId=${card.id}`);
    if (!done.ok) toast.error(done.error || t('segmentsTab.exportFailed'));
  }

  function startCampaign(card: SegmentCard) {
    if (!card.sendable) {
      toast.error(t('segmentsTab.nobodyToMessage'));
      return;
    }
    router.push(`/broadcasts/new?segmentId=${card.id}`);
  }

  /** One condition in plain words, from the same labels the segment builder uses. */
  function describe(c: AudienceCondition): string {
    const tagNames = (ids: string[]) => ids.map((id) => tags.find((x) => x.id === id)?.name ?? t('segmentsTab.deletedItem')).join(', ');
    if (c.field === 'consent') return `${tf(`consentKind.${c.kind}`)}: ${tf(c.op === 'given' ? 'consentGiven' : 'consentNotGiven')}`;
    const fieldLabel = c.field === 'whatsapp' || c.field === 'instagram_subscription'
      ? tf(c.field === 'whatsapp' ? 'whatsappField' : 'instagramSubscriptionField')
      : ts(`fields.${c.field}`);
    switch (c.field) {
      case 'tags':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${tagNames(c.tagIds)}`;
      case 'list':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${c.listIds.map((id) => lists.find((l) => l.id === id)?.name ?? t('segmentsTab.deletedItem')).join(', ')}`;
      case 'campaign': {
        const campaign = campaigns.find((x) => x.id === c.broadcastId);
        return `${campaign?.name ?? ts('olderCampaign')} · ${ts(campaignOpKey(campaign?.channel, c.op))}`;
      }
      case 'campaign_button':
        return `${campaigns.find((x) => x.id === c.broadcastId)?.name ?? ts('olderCampaign')} · ${ts('buttonTapped', { button: c.button })}`;
      case 'form_answer':
        return fieldLabel;
      case 'custom_field': {
        const name = fields.find((f) => f.id === c.fieldId)?.field_name ?? t('segmentsTab.deletedItem');
        return [name, ts(`ops.${c.op}`), c.value ?? ''].join(' ').trim();
      }
      case 'lead_stage':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${stages?.length ? c.stageIds.map((id) => stages.find((s) => s.id === id)?.name ?? t('segmentsTab.deletedItem')).join(', ') : ''}`.trim();
      case 'created_at':
      case 'last_seen':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${formatDay(`${c.value}T12:00:00Z`, locale, 'UTC')}`;
      case 'opted_out':
      case 'blocked':
        return `${fieldLabel}: ${c.value ? ts('yes') : ts('no')}`;
      case 'ad':
        return `${ts(`ops.${c.op}`)} ${c.adIds.length ? c.adIds.join(', ') : ts('anyAd')}`;
      case 'chat_link':
        return `${ts(`ops.${c.op}`)} ${c.linkIds.length ? ts('chatLinksChosen', { count: c.linkIds.length }) : ts('anyChatLink')}`;
      case 'lead_form':
        return `${ts(`ops.${c.op}`)} ${c.formIds.length ? c.formIds.join(', ') : ts('anyForm')}`;
      case 'instagram':
        return ts(`ops.${c.op}`);
      case 'instagram_profile':
        return `${ts(`igFacts.${c.fact}`)} ${ts(`ops.${c.op}`)}`;
      case 'instagram_followers':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${c.value.toLocaleString(locale)}`;
      case 'instagram_window':
        return `${fieldLabel} ${ts(`ops.${c.op}`)}`;
      case 'whatsapp':
        return c.op === 'has_number' ? tf('hasWhatsApp') : tf('hasNoWhatsApp');
      case 'shop_orders':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${c.value.toLocaleString(locale)}`;
      case 'shop_spend':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${currency ? formatMoney(c.value, currency, { locale }) : '…'}`;
      case 'shop_order_date':
        return `${ts(c.which === 'first' ? 'shopFirstOrder' : 'shopLastOrder')} ${ts(`ops.${c.op}`)} ${formatDay(`${c.value}T12:00:00Z`, locale, 'UTC')}`;
      case 'shop_bought':
        return `${ts(`ops.${c.op}`)} ${c.productId ? ts('shopProductOne') : ts('shopCategoryOne')}`;
      case 'shop_rfm':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${c.groups.map((g) => ts(`rfm.groups.${g}`)).join(', ')}`;
      case 'instagram_subscription':
        return `${fieldLabel}: ${c.op === 'subscribed' ? t('segmentsTab.subscribed') : t('segmentsTab.unsubscribed')}`;
      default:
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${'value' in c && typeof c.value === 'string' ? c.value : ''}`.trim();
    }
  }

  return (
    <ContactsPage data-support-area="contacts.segments"
      title={tSide('segments')}
      primaryAction={canEdit && (
          <Button onClick={() => startNew()}>
            <Plus className="size-4" />
            {ts('newTitle')}
          </Button>
        )}
    >
      {rfm && (
        <RfmCards
          rfm={rfm}
          canCreate={canEdit}
          onCreate={(group: RfmGroup) => startNew([{ field: 'shop_rfm', op: 'in_any', groups: [group] }])}
        />
      )}
      {failed ? (
        <InlineError message={t('segmentsTab.loadFailed')} onRetry={() => { setFailed(false); setCards(null); void load(); }} />
      ) : cards === null ? (
        <PageLoading rows={4} />
      ) : cards.length === 0 ? (
        <EmptyState
          icon={Filter}
          title={t('segmentsTab.emptyTitle')}
          body={t('segmentsTab.emptyText')}
          className="rounded-group border border-border bg-card py-16"
        />
      ) : (
        <section aria-label={rfm ? undefined : tSide('segments')} aria-labelledby={rfm ? 'saved-segments' : undefined}>
          {rfm && <h2 id="saved-segments" className="mb-2 px-4 text-headline text-foreground">{t('segmentsTab.saved')}</h2>}
          <ManageGroup data-segment-list>
            {cards.map((card) => {
              const reason = uncountedReason(card);
              const summary = `${card.filter.match === 'any' ? t('segmentsTab.matchesAny') : t('segmentsTab.matchesAll')} ${card.filter.conditions.map(describe).join(' · ')}`;
              return (
                <ManageRow
                  key={card.id}
                  data-segment-row
                  icon={<Filter />}
                  name={card.name}
                  title={card.name}
                  href={`/contacts?segment=${card.id}`}
                  detail={reason === 'broken' ? (
                    <p className="mt-0.5 text-[13px] text-amber-700 dark:text-amber-300">{t('segmentsTab.broken')}</p>
                  ) : (
                    <>
                      <p className="mt-0.5 truncate text-[13px] text-muted-foreground max-sm:line-clamp-2 max-sm:whitespace-normal" title={summary}>{summary}</p>
                      {reason && <p className="mt-0.5 text-[13px] text-muted-foreground">{t(`segmentsTab.${reason}`)}</p>}
                    </>
                  )}
                  value={card.total === null ? undefined : <PeopleCount count={card.total.toLocaleString(locale)} unit={t('segmentsTab.people', { count: card.total })} />}
                  menuLabel={t('segmentsTab.actionsFor', { name: card.name })}
                  menu={
                    <>
                      <DropdownMenuItem onClick={() => router.push(`/contacts?segment=${card.id}`)}>
                        <Users className="size-4" />
                        {t('segmentsTab.view')}
                      </DropdownMenuItem>
                      {canCampaign && whatsappOn && (
                        <DropdownMenuItem disabled={card.total === null} onClick={() => startCampaign(card)}>
                          <Megaphone className="size-4" />
                          {t('segmentsTab.useInCampaign')}
                        </DropdownMenuItem>
                      )}
                      {canEdit && (
                        <DropdownMenuItem onClick={() => { setEditing(card); setBuilderOpen(true); }}>
                          <Pencil className="size-4" />
                          {t('segmentsTab.edit')}
                        </DropdownMenuItem>
                      )}
                      {canEdit && (
                        <DropdownMenuItem disabled={busy} onClick={() => void duplicate(card)}>
                          <Copy className="size-4" />
                          {t('segmentsTab.duplicate')}
                        </DropdownMenuItem>
                      )}
                      {canEdit && toolsOn && card.total !== null && (
                        <DropdownMenuItem disabled={busy} onClick={() => void freeze(card)}>
                          <ListChecks className="size-4" />
                          {t('segmentsTab.freeze')}
                        </DropdownMenuItem>
                      )}
                      {canExport && (
                        <DropdownMenuItem onClick={() => void exportPeople(card)}>
                          <Download className="size-4" />
                          {t('segmentsTab.export')}
                        </DropdownMenuItem>
                      )}
                      {canEdit && (
                        <>
                          <DropdownMenuSeparator className="bg-border" />
                          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(card)}>
                            <Trash2 className="size-4" />
                            {t('segmentsTab.delete')}
                          </DropdownMenuItem>
                        </>
                      )}
                    </>
                  }
                />
              );
            })}
          </ManageGroup>
          <p className="mt-2 px-4 text-[13px] text-muted-foreground">{t('segmentsTab.hint')}</p>
        </section>
      )}

      <SegmentBuilderDialog
        open={builderOpen}
        onOpenChange={setBuilderOpen}
        segment={editing}
        tags={tags}
        lists={lists}
        campaigns={campaigns}
        customFields={fields.map((f) => ({ id: f.id, field_name: f.field_name, field_type: f.field_type, user_id: '', account_id: '', created_at: f.created_at }))}
        onSaved={changed}
        initialConditions={prefill}
        rfmOn={Boolean(rfm?.refreshed_at)}
        toolsOn={toolsOn}
      />

      <AskWindow open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)} picture={<DeletePicture />}
        title={t('segmentsTab.deleteTitle', { name: deleting?.name ?? '' })} text={t('segmentsTab.deleteText')}>
        <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
          {busy && <Loader2 className="size-4 animate-spin" />}
          {t('segmentsTab.delete')}
        </Button>
        <Button variant="outline" onClick={() => setDeleting(null)} data-ask-cancel>{ts('cancel')}</Button>
      </AskWindow>
    </ContactsPage>
  );
}
