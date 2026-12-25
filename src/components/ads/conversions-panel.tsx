'use client';

// Conversions API event log and the "Outcome unknown" review list. Events with
// an unknown outcome are never re-sent automatically: an admin checks Events
// Manager and records what happened. Nothing here sends anything to Meta. The log is in
// Settings > Ads; the review list is there and, while it holds anything, on the Ads page too.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Ban, CircleHelp, Clock, type LucideIcon, Search, Send, TriangleAlert } from 'lucide-react';
import { EmptyState } from '@/components/ui/empty-state';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InlineError } from '@/components/ui/inline-error';
import { AdsFold, AdsIcon, AdsList, AdsRow } from '@/components/ads/ads-ui';
import { authFetch } from '@/lib/auth/client';
import { createRequestSequencer } from '@/components/ads/leads-table';
import type { CapiListFilter, CapiResolution, ConversionEventDto } from '@/lib/meta-ads/capi';

export interface ConversionsPanelProps {
  /** Only admins may resolve an event with an unknown outcome. */
  canResolve: boolean;
}

const FILTERS: CapiListFilter[] = ['queued', 'sent', 'failed', 'unknown', 'skipped'];
const STATUS_VARIANT: Record<ConversionEventDto['status'], 'default' | 'secondary' | 'destructive' | 'outline'> = {
  queued: 'secondary', sent: 'default', failed: 'destructive', unknown: 'outline', skipped: 'secondary',
};

const STATUS_ICONS: Record<ConversionEventDto['status'], LucideIcon> = {
  queued: Clock,
  sent: Send,
  failed: TriangleAlert,
  unknown: CircleHelp,
  skipped: Ban,
};

/** An event's badge: the answer once a person gave one, else its status; nothing while all is well. */
export function eventBadge(e: Pick<ConversionEventDto, 'status' | 'resolution'>) {
  if (e.resolution) return { label: e.resolution === 'confirmed_sent' ? 'resolve.confirmedSent' : 'resolve.confirmedNotSent', variant: 'secondary' } as const;
  return e.status === 'sent' ? null : { label: `status.${e.status}`, variant: STATUS_VARIANT[e.status] } as const;
}

export interface ConversionsPage {
  events: ConversionEventDto[];
  nextCursor: string | null;
}

/** The list URL for a status filter ('' is all) and an optional cursor from the previous page. */
export function conversionsUrl(status: string, cursor: string | null = null): string {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return `/api/meta-ads/conversions${qs ? `?${qs}` : ''}`;
}

export async function fetchConversionsPage(status: string, cursor: string | null = null): Promise<ConversionsPage> {
  const res = await authFetch(conversionsUrl(status, cursor));
  const json = (await res.json().catch(() => ({}))) as Partial<ConversionsPage>;
  if (!res.ok || !Array.isArray(json.events)) throw new Error('load failed');
  return { events: json.events, nextCursor: typeof json.nextCursor === 'string' ? json.nextCursor : null };
}

/** Appends the next page, skipping any row already shown. */
export function appendPage(shown: ConversionEventDto[], next: ConversionEventDto[]): ConversionEventDto[] {
  const ids = new Set(shown.map((e) => e.id));
  return [...shown, ...next.filter((e) => !ids.has(e.id))];
}

/** An event's words, shared by the log and the review list. */
function useEventText() {
  const t = useTranslations('Ads.conversions');
  const format = useFormatter();
  return {
    eventLabel: (name: string) => (t.has(`events.${name}`) ? t(`events.${name}`) : name),
    when: (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' }),
    amount: (e: ConversionEventDto) =>
      e.value === null ? '' : e.currency ? format.number(e.value, { style: 'currency', currency: e.currency }) : format.number(e.value),
  };
}

/**
 * The events whose outcome Meta did not confirm, for an admin to answer. Shows nothing while there are none.
 * `folded` (the Ads page) starts as one line; it cannot be dismissed.
 */
export function ConversionsReview({ folded = false, onResolved }: { folded?: boolean; onResolved?: () => void }) {
  const t = useTranslations('Ads.conversions');
  const tAds = useTranslations('Ads');
  const { eventLabel, when, amount } = useEventText();
  const [page, setPage] = useState<ConversionsPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setPage(await fetchConversionsPage('review'));
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const resolve = async (event: ConversionEventDto, resolution: CapiResolution) => {
    setBusy(event.id);
    try {
      const res = await authFetch(`/api/meta-ads/conversions/${encodeURIComponent(event.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution }),
      });
      // 409: already resolved elsewhere; reload either way.
      if (res.ok) toast.success(t('resolve.done'));
      else if (res.status !== 409) toast.error(t('resolve.failed'));
      await load();
      onResolved?.();
    } catch {
      toast.error(t('resolve.failed'));
    } finally {
      setBusy(null);
    }
  };

  if (failed) return <InlineError message={tAds('loadFailed')} onRetry={() => void load()} />;
  if (!page || page.events.length === 0) return null;

  const list = (
    <AdsList>
      {page.events.map((e) => (
        <AdsRow
          key={e.id}
          leading={<AdsIcon icon={STATUS_ICONS.unknown} />}
          name={`${eventLabel(e.eventName)} · ${t(`sources.${e.source}`)}${amount(e) ? ` · ${amount(e)}` : ''}`}
          detail={[e.contactName ?? t('unknownContact'), when(e.createdAt)].join(' · ')}
          action={
            <>
              <Button size="sm" variant="outline" disabled={busy === e.id} onClick={() => void resolve(e, 'confirmed_sent')}>
                {t('resolve.sent')}
              </Button>
              <Button size="sm" variant="outline" disabled={busy === e.id} onClick={() => void resolve(e, 'confirmed_not_sent')}>
                {t('resolve.notSent')}
              </Button>
            </>
          }
        />
      ))}
    </AdsList>
  );
  if (folded) {
    // A full page of 100 may not be all of them.
    const count = page.events.length;
    return (
      <div data-support-area="ads.conversions">
        <AdsFold icon={TriangleAlert} title={t(page.nextCursor ? 'reviewCountMore' : 'reviewCount', { count })} testId="ads-conversions-review">
          <p className="mb-3 px-4 text-[13px] text-muted-foreground">{t('reviewHelp')}</p>
          {list}
        </AdsFold>
      </div>
    );
  }
  return (
    <section className="space-y-2" aria-labelledby="capi-review-title">
      <div className="px-4">
        <h2 id="capi-review-title" className="text-[15px] font-semibold text-foreground">{t('reviewTitle')}</h2>
        <p className="text-xs text-muted-foreground">{t('reviewHelp')}</p>
      </div>
      {list}
    </section>
  );
}

export function ConversionsPanel({ canResolve }: ConversionsPanelProps) {
  const t = useTranslations('Ads.conversions');
  const tAds = useTranslations('Ads');
  const { eventLabel, when, amount } = useEventText();
  const [filter, setFilter] = useState<CapiListFilter | ''>('');
  const [search, setSearch] = useState('');
  const [events, setEvents] = useState<ConversionEventDto[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // A response for an older filter or reload never overwrites a newer one.
  const sequencer = useRef(createRequestSequencer());

  const load = useCallback(async () => {
    if (!canResolve) return;
    const token = sequencer.current.next();
    setFailed(false);
    setLoadingMore(false);
    try {
      const list = await fetchConversionsPage(filter);
      if (!sequencer.current.isCurrent(token)) return;
      setEvents(list.events);
      setCursor(list.nextCursor);
    } catch {
      if (sequencer.current.isCurrent(token)) setFailed(true);
    }
  }, [canResolve, filter]);

  const loadMore = async () => {
    if (!cursor) return;
    const token = sequencer.current.next();
    setLoadingMore(true);
    try {
      const page = await fetchConversionsPage(filter, cursor);
      if (!sequencer.current.isCurrent(token)) return;
      setEvents((shown) => appendPage(shown ?? [], page.events));
      setCursor(page.nextCursor);
    } catch {
      if (sequencer.current.isCurrent(token)) toast.error(tAds('loadFailed'));
    } finally {
      if (sequencer.current.isCurrent(token)) setLoadingMore(false);
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  if (!canResolve) return <p className="text-sm text-muted-foreground">{t('adminOnly')}</p>;

  const detail = (e: ConversionEventDto) => {
    if (e.status === 'skipped' && e.skipReason) return t(`skipReasons.${e.skipReason}`);
    if (e.status === 'failed' && e.errorCode) return t('errorCode', { code: e.errorCode });
    return '';
  };
  const wanted = search.trim().toLowerCase();
  const shown = events?.filter((e) => !wanted || [e.contactName ?? '', eventLabel(e.eventName), t(`sources.${e.source}`)].some((text) => text.toLowerCase().includes(wanted))) ?? null;

  return (
    <div className="space-y-4">
      <ConversionsReview onResolved={() => void load()} />

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 max-sm:basis-full sm:max-w-64">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" value={search} maxLength={200} onChange={(e) => setSearch(e.target.value)} aria-label={t('search')} placeholder={t('search')} className="ps-9" />
        </div>
        <OptionSelect
          aria-label={t('filterLabel')}
          fit
          value={filter}
          onValueChange={(next) => {
            // Drop the old filter's rows and cursor so "Load more" cannot mix two filters.
            setCursor(null);
            setEvents(null);
            setFilter(next as CapiListFilter | '');
          }}
          options={[{ value: '', label: t('filterAll') }, ...FILTERS.map((f) => ({ value: f, label: t(`status.${f}`) }))]}
        />
      </div>

      {failed ? <InlineError message={tAds('loadFailed')} onRetry={() => void load()} /> : shown === null || events === null ? <PageLoading rows={4} /> : events.length === 0 && !filter ? (
        <EmptyState icon={Send} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />
      ) : shown.length === 0 ? (
        <p role="status" className="px-4 text-sm text-muted-foreground">
          {events.length === 0 ? t('noneWithStatus') : cursor ? t('searchLoaded') : tAds('table.searchEmpty')}
        </p>
      ) : (
        <AdsList>
          {shown.map((e) => {
            const badge = eventBadge(e);
            return (
            <AdsRow
              key={e.id}
              leading={<AdsIcon icon={e.resolution ? (e.resolution === 'confirmed_sent' ? Send : Ban) : STATUS_ICONS[e.status]} />}
              name={eventLabel(e.eventName)}
              badge={badge ? <Badge variant={badge.variant}>{t(badge.label)}</Badge> : undefined}
              detail={`${t(`sources.${e.source}`)} · ${e.contactName ?? t('unknownContact')}`}
              note={detail(e) ? <span className="text-muted-foreground">{detail(e)}</span> : undefined}
              value={
                <>
                  {amount(e) ? <span className="block text-foreground">{amount(e)}</span> : null}
                  <span className="block">{when(e.createdAt)}</span>
                </>
              }
            />
            );
          })}
        </AdsList>
      )}
      {cursor && !failed ? (
        <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
          {t('loadMore')}
        </Button>
      ) : null}
    </div>
  );
}
