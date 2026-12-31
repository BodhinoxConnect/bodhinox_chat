'use client';

// The Leads tab's "From chats" list: people who came from click-to-WhatsApp
// ads, latest click first. A row opens their chat, or the contact when there is
// no chat the member may see. "Message these people" (agents and above) saves
// the "clicked any ad" segment and opens a new broadcast to it. Opened from one
// ad's details it lists, and messages, only that ad's people, until its chip is removed.
// While AD_LEAD_DEALS_ENABLED is on: also each person's pipeline stage, the filter by it,
// "Add to pipeline" (lead-deal.tsx) and, for admins, the CSV export.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Download, Loader2, Megaphone, MessageCircle, UserRound } from 'lucide-react';

import { FilterChips } from '@/components/commerce/filter-panel';
import { SegmentBuilderDialog } from '@/components/contacts/segment-builder-dialog';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import type { ChatLeadDto } from '@/lib/meta-ads/chat-leads';
import { cn } from '@/lib/utils';
import { AdsList, AdsRow, PersonAvatar } from './ads-ui';
import { StageChip, useLeadDeals } from './lead-deal';

export interface LeadsAd { id: string; name: string | null }

export function ChatLeadsList({ canSegment, ad, onClearAd, leadDeals = false, onExport }: {
  canSegment: boolean; ad?: LeadsAd; onClearAd?: () => void;
  /** AD_LEAD_DEALS_ENABLED (status.leadDeals). */
  leadDeals?: boolean;
  /** Saves the list as CSV, given its filters as a query string; left out for members who may not export. */
  onExport?: (search: string) => Promise<void>;
}) {
  const t = useTranslations('Ads');
  const { formatWith } = useWorkspaceTime();
  const router = useRouter();
  const [people, setPeople] = useState<ChatLeadDto[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [messaging, setMessaging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [stage, setStage] = useState('');
  const deals = useLeadDeals(leadDeals, (contactId, deal) => setPeople((prev) => prev.map((p) => (p.contactId === contactId ? { ...p, deal } : p))));

  const adId = ad?.id;
  // Only the newest load may change the list: an older stage's answer can arrive last.
  const latest = useRef(0);
  const load = useCallback(async (after: string | null) => {
    const token = ++latest.current;
    setLoading(true);
    setFailed(false);
    try {
      const params = new URLSearchParams({ ...(adId ? { adId } : {}), ...(stage ? { stage } : {}), ...(after ? { cursor: after } : {}) }).toString();
      const res = await authFetch(`/api/meta-ads/referrals/people${params ? `?${params}` : ''}`);
      if (!res.ok) throw new Error('load');
      const body = (await res.json()) as { people: ChatLeadDto[]; nextCursor: string | null };
      if (token !== latest.current) return;
      // Someone who clicked again between two pages is listed once.
      setPeople((prev) => (after
        ? [...prev, ...body.people.filter((p) => !prev.some((q) => q.contactId === p.contactId))]
        : body.people));
      setCursor(body.nextCursor);
    } catch {
      if (token === latest.current) setFailed(true);
    } finally {
      if (token === latest.current) setLoading(false);
    }
  }, [adId, stage]);

  useEffect(() => {
    void load(null);
  }, [load]);

  // Another stage is another list: nobody of the old one stays, also when the new one cannot be read.
  const pickStage = (next: string) => {
    if (next === stage) return; // picked again: no new load would fill the emptied list
    setPeople([]);
    setCursor(null);
    setLoading(true);
    setStage(next);
  };

  async function exportCsv() {
    setExporting(true);
    const params = new URLSearchParams({ ...(adId ? { adId } : {}), ...(stage ? { stage } : {}) }).toString();
    await onExport?.(params ? `?${params}` : '');
    setExporting(false);
  }

  const adChip = ad && onClearAd && (
    <FilterChips chips={[{ key: 'ad', label: `${t('leads.ad')}: ${ad.name ?? ad.id}`, clear: onClearAd }]} onClearAll={onClearAd} />
  );

  return (
    <>
      {!canSegment && !deals.shown && !onExport && adChip}
      {(canSegment || deals.shown || onExport) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {adChip}
          {deals.shown && <div className="w-40">{deals.filter(stage, pickStage)}</div>}
          {canSegment && (
            <Button type="button" variant="outline" className="ms-auto pointer-coarse:min-h-11" disabled={people.length === 0 || !!stage} onClick={() => setMessaging(true)}
              aria-describedby={stage ? 'chat-leads-campaign-note' : undefined}>
              <Megaphone className="size-4" />
              {t('chatLeads.message')}
            </Button>
          )}
          {onExport && (
            <Button type="button" variant="outline" className={cn('pointer-coarse:min-h-11', !canSegment && 'ms-auto')} disabled={exporting} onClick={() => void exportCsv()}>
              {exporting ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
              {t('exportCsv')}
            </Button>
          )}
        </div>
      )}
      {canSegment && stage && <p id="chat-leads-campaign-note" className="text-xs text-muted-foreground">{t('leads.pipeline.campaignStage')}</p>}

      {failed ? (
        <InlineError message={t('loadFailed')} onRetry={() => void load(people.length ? cursor : null)} />
      ) : !loading && people.length === 0 ? (
        <div data-testid="chat-leads-empty" className="rounded-group border border-separator bg-grouped-surface">
          <EmptyState icon={MessageCircle} title={t(stage ? 'leads.noMatch' : ad ? 'chatLeads.emptyAd' : 'chatLeads.empty')} />
        </div>
      ) : null}

      {people.length > 0 && (
        <AdsList data-testid="chat-leads-list">
          {people.map((p) => (
            <AdsRow
              key={p.contactId}
              data-testid="chat-lead-row"
              leading={<PersonAvatar name={p.name} icon={UserRound} />}
              name={p.name || p.phone || t('chatLeads.noName')}
              badge={(p.isNew || p.deal) && (
                <>
                  {p.isNew && <span className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">{t('chatLeads.new')}</span>}
                  {p.deal && <StageChip deal={p.deal} />}
                </>
              )}
              detail={[
                p.adName || p.adId,
                formatWith(p.lastClickAt, { dateStyle: 'medium', timeStyle: 'short' }),
                p.clicks > 1 && t('chatLeads.clicks', { count: p.clicks }),
              ].filter(Boolean).join(' · ')}
              onOpen={() => router.push(p.conversationId
                ? `/inbox?c=${encodeURIComponent(p.conversationId)}`
                : `/contacts?contact=${encodeURIComponent(p.contactId)}`)}
              actions={deals.actions({ contactId: p.contactId, name: p.name || p.phone || t('chatLeads.noName'), deal: p.deal })}
              actionsLabel={t('actionsFor', { name: p.name || p.phone || t('chatLeads.noName') })}
            />
          ))}
        </AdsList>
      )}

      {loading && (people.length === 0 ? <PageLoading rows={4} /> : <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />)}
      {cursor && !loading && !failed && (
        <Button type="button" variant="outline" size="sm" className="pointer-coarse:min-h-11" onClick={() => load(cursor)}>{t('leads.loadMore')}</Button>
      )}

      {deals.dialog}

      {canSegment && (
        <SegmentBuilderDialog
          open={messaging}
          onOpenChange={setMessaging}
          segment={null}
          initialConditions={[{ field: 'ad', op: 'clicked_any', adIds: ad ? [ad.id] : [] }]}
          initialName={ad ? t('table.retargetName', { name: ad.name ?? ad.id }) : t('chatLeads.segmentName')}
          onSaved={(segment) => router.push(`/broadcasts/new?segmentId=${encodeURIComponent(segment.id)}`)}
        />
      )}
    </>
  );
}
