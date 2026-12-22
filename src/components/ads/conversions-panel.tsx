'use client';

// Conversions API event log and the "Outcome unknown" review list. Events with
// an unknown outcome are never re-sent automatically: an admin checks Events
// Manager and records what happened. Nothing here sends anything to Meta.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { Ban, CircleHelp, Clock, type LucideIcon, Send, TriangleAlert } from 'lucide-react';
import { AppIcon } from '@/components/ai/kit/app-icon';
import type { TileTone } from '@/components/settings/settings-sections';
import { EmptyState } from '@/components/ui/empty-state';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AdsList, AdsRow } from '@/components/ads/ads-ui';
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

const STATUS_TILES: Record<ConversionEventDto['status'], { icon: LucideIcon; tone: TileTone }> = {
  queued: { icon: Clock, tone: 'gray' },
  sent: { icon: Send, tone: 'teal' },
  failed: { icon: TriangleAlert, tone: 'red' },
  unknown: { icon: CircleHelp, tone: 'orange' },
  skipped: { icon: Ban, tone: 'gray' },
};

function StatusTile({ status }: { status: ConversionEventDto['status'] }) {
  const tile = STATUS_TILES[status];
  return <AppIcon icon={tile.icon} tone={tile.tone} className="size-10 rounded-[11px] [&_svg]:size-5" />;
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

export function ConversionsPanel({ canResolve }: ConversionsPanelProps) {
  const t = useTranslations('Ads.conversions');
  const tAds = useTranslations('Ads');
  const format = useFormatter();
  const [filter, setFilter] = useState<CapiListFilter | ''>('');
  const [events, setEvents] = useState<ConversionEventDto[] | null>(null);
  const [review, setReview] = useState<ConversionEventDto[]>([]);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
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
      const [list, open] = await Promise.all([fetchConversionsPage(filter), fetchConversionsPage('review')]);
      if (!sequencer.current.isCurrent(token)) return;
      setEvents(list.events);
      setCursor(list.nextCursor);
      setReview(open.events);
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
    } catch {
      toast.error(t('resolve.failed'));
    } finally {
      setBusy(null);
    }
  };

  const eventLabel = (name: string) => (t.has(`events.${name}`) ? t(`events.${name}`) : name);
  const when = (iso: string) => format.dateTime(new Date(iso), { dateStyle: 'medium', timeStyle: 'short' });
  const amount = (e: ConversionEventDto) =>
    e.value === null ? '' : e.currency ? format.number(e.value, { style: 'currency', currency: e.currency }) : format.number(e.value);
  const detail = (e: ConversionEventDto) => {
    if (e.resolution) return e.resolution === 'confirmed_sent' ? t('resolve.confirmedSent') : t('resolve.confirmedNotSent');
    if (e.status === 'skipped' && e.skipReason) return t(`skipReasons.${e.skipReason}`);
    if (e.status === 'failed' && e.errorCode) return t('errorCode', { code: e.errorCode });
    return '';
  };

  if (failed) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-destructive">{tAds('loadFailed')}</p>
        <Button size="sm" variant="outline" onClick={() => void load()}>{tAds('retry')}</Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {review.length > 0 ? (
        <section className="space-y-2" aria-labelledby="capi-review-title">
          <div className="px-4">
            <h2 id="capi-review-title" className="text-[15px] font-semibold text-foreground">{t('reviewTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('reviewHelp')}</p>
          </div>
          <AdsList>
            {review.map((e) => (
              <AdsRow
                key={e.id}
                leading={<StatusTile status="unknown" />}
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
        </section>
      ) : null}

      <div className="flex items-center justify-end gap-2 text-sm">
        <span className="text-muted-foreground" aria-hidden>{t('filterLabel')}</span>
        <OptionSelect
          aria-label={t('filterLabel')}
          className="w-auto min-w-40"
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

      {events === null ? <PageLoading rows={4} /> : events.length === 0 ? (
        <EmptyState icon={Send} title={t('empty')} body={t('emptyBody')} className="rounded-group border border-separator bg-grouped-surface" />
      ) : (
        <AdsList>
          {events.map((e) => (
            <AdsRow
              key={e.id}
              leading={<StatusTile status={e.status} />}
              name={eventLabel(e.eventName)}
              badge={e.status !== 'sent' ? <Badge variant={STATUS_VARIANT[e.status]}>{t(`status.${e.status}`)}</Badge> : undefined}
              detail={`${t(`sources.${e.source}`)} · ${e.contactName ?? t('unknownContact')}`}
              note={detail(e) ? <span className="text-muted-foreground">{detail(e)}</span> : undefined}
              value={
                <>
                  {amount(e) ? <span className="block text-foreground">{amount(e)}</span> : null}
                  <span className="block">{when(e.createdAt)}</span>
                </>
              }
            />
          ))}
        </AdsList>
      )}
      {cursor ? (
        <Button type="button" variant="outline" size="sm" disabled={loadingMore} onClick={() => void loadMore()}>
          {t('loadMore')}
        </Button>
      ) : null}
    </div>
  );
}
