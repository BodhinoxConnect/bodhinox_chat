'use client';

// Contacts > Segments: every saved segment as one row: its name (opens the people in it), its conditions
// in plain words, its live count and one "..." menu (View people, Use in campaign, Edit, Duplicate,
// Export people, Delete). Counts come from GET /api/segments/overview; writes go through the segment routes.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { useLocale, useTranslations } from 'next-intl';
import { Copy, Download, Filter, Loader2, Megaphone, MoreHorizontal, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { authFetch } from '@/lib/auth/client';
import { createClient } from '@/lib/data/client';
import { fetchLists, type ListSummary, type SegmentSummary } from '@/lib/audience/client';
import type { AudienceCondition } from '@/lib/audience/filter';
import type { RfmOverview } from '@/lib/commerce/rfm';
import type { RfmGroup } from '@/lib/commerce/rfm-groups';
import { planAllows, usePlan } from '@/lib/billing/client';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import type { Tag } from '@/types';
import { ContactsPage } from './contacts-header';
import { EmptyState } from '@/components/ui/empty-state';
import { PageLoading } from '@/components/ui/page-loading';
import { downloadContactsCsv, useCustomFields } from './contacts-client';
import { formatDay } from './format';
import { RfmCards } from './rfm-cards';
import { SegmentBuilderDialog } from './segment-builder-dialog';

interface SegmentCard extends SegmentSummary {
  total: number | null;
  sendable: number | null;
  sample: { id: string; name: string | null }[];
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
  const canEditSettings = useCan('edit-settings');
  const plan = usePlan();
  const canExport = canEditSettings && planAllows(plan, 'contact_export');
  const { data: channels } = useWorkspaceChannels();
  const whatsappOn = channels?.enabled.includes('whatsapp') ?? true;
  const { fields } = useCustomFields();

  const [cards, setCards] = useState<SegmentCard[] | null>(null);
  // v1.4-i: the automatic best-customer groups; null while the switch is off and for a viewer.
  const [rfm, setRfm] = useState<RfmOverview | null>(null);
  const [prefill, setPrefill] = useState<AudienceCondition[] | undefined>();
  const [tags, setTags] = useState<Tag[]>([]);
  const [lists, setLists] = useState<ListSummary[]>([]);
  const [campaigns, setCampaigns] = useState<{ id: string; name: string }[]>([]);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [editing, setEditing] = useState<SegmentSummary | null>(null);
  const [deleting, setDeleting] = useState<SegmentCard | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await authFetch('/api/segments/overview', { cache: 'no-store' }).catch(() => null);
    if (!res?.ok) {
      toast.error(t('segmentsTab.loadFailed'));
      setCards([]);
      return;
    }
    const body = (await res.json()) as { segments: SegmentCard[]; rfm?: RfmOverview | null };
    setCards(body.segments);
    setRfm(body.rfm ?? null);
  }, [t]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const [tagRes, listRes, sentRes] = await Promise.all([
        db.from('tags').select('*').order('name'),
        fetchLists().catch(() => [] as ListSummary[]),
        db.from('broadcasts').select('id,name').in('status', ['sending', 'sent', 'failed']).order('created_at', { ascending: false }).limit(200),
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
      case 'campaign':
        return `${campaigns.find((x) => x.id === c.broadcastId)?.name ?? ts('olderCampaign')} · ${ts(`campaignOps.${c.op}`)}`;
      case 'custom_field': {
        const name = fields.find((f) => f.id === c.fieldId)?.field_name ?? t('segmentsTab.deletedItem');
        return [name, ts(`ops.${c.op}`), c.value ?? ''].join(' ').trim();
      }
      case 'created_at':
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
      case 'shop_spend':
        return `${fieldLabel} ${ts(`ops.${c.op}`)} ${c.value.toLocaleString(locale)}`;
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
      hint={cards && cards.length > 0 ? t('segmentsTab.hint') : undefined}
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
      {cards === null ? (
        <PageLoading rows={4} />
      ) : cards.length === 0 ? (
        <EmptyState
          icon={Filter}
          title={t('segmentsTab.emptyTitle')}
          body={t('segmentsTab.emptyText')}
          className="rounded-group border border-border bg-card py-16"
          action={canEdit && (
            <Button variant="outline" onClick={() => startNew()}>
              <Plus className="size-4" />
              {ts('newTitle')}
            </Button>
          )}
        />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-group border border-border bg-card" data-segment-list>
          {cards.map((card) => {
            const summary = `${card.filter.match === 'any' ? t('segmentsTab.matchesAny') : t('segmentsTab.matchesAll')} ${card.filter.conditions.map(describe).join(' · ')}`;
            return (
              <li key={card.id} data-segment-row className="flex min-w-0 items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-muted/40">
                <div className="min-w-0 flex-1">
                  <Link
                    href={`/contacts?segment=${card.id}`}
                    title={card.name}
                    className="block truncate rounded-sm text-[15px] font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-primary"
                  >
                    {card.name}
                  </Link>
                  {card.total === null ? (
                    <p className="mt-0.5 text-[13px] text-amber-700 dark:text-amber-300">{t('segmentsTab.broken')}</p>
                  ) : (
                    <p className="mt-0.5 truncate text-[13px] text-muted-foreground" title={summary}>{summary}</p>
                  )}
                </div>
                {card.total !== null && (
                  <p className="shrink-0 text-end text-[13px] text-muted-foreground">
                    <strong className="text-[26px] leading-none font-bold tracking-tight tabular-nums text-foreground">{card.total.toLocaleString(locale)}</strong>{' '}
                    <span className="hidden sm:inline">{t('segmentsTab.people', { count: card.total })}</span>
                  </p>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={<Button variant="ghost" size="icon-sm" className="-me-1 shrink-0 text-muted-foreground" aria-label={t('segmentsTab.actionsFor', { name: card.name })} />}
                  >
                    <MoreHorizontal className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="bg-popover border-border min-w-48">
                    <DropdownMenuItem onClick={() => router.push(`/contacts?segment=${card.id}`)}>
                      <Users className="size-4" />
                      {t('segmentsTab.view')}
                    </DropdownMenuItem>
                    {canEdit && whatsappOn && (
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
                  </DropdownMenuContent>
                </DropdownMenu>
              </li>
            );
          })}
        </ul>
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
      />

      <Dialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <DialogContent className="bg-popover border-border text-popover-foreground sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('segmentsTab.deleteTitle', { name: deleting?.name ?? '' })}</DialogTitle>
            <DialogDescription>{t('segmentsTab.deleteText')}</DialogDescription>
          </DialogHeader>
          <DialogFooter className="bg-popover border-border">
            <Button variant="outline" onClick={() => setDeleting(null)}>{ts('cancel')}</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('segmentsTab.delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </ContactsPage>
  );
}
