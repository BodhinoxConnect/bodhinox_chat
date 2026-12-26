'use client';

/** The chats behind one point of a chart: a list alone (to sit in another sheet) and the sheet around it. */

import { useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { InlineError } from '@/components/ui/inline-error';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Skeleton } from '@/components/dashboard/skeleton';
import { useReport } from '@/components/analytics/shared';
import type { GroupId } from '@/lib/analytics/explore/catalogue';
import type { ExploreFilter } from '@/lib/analytics/explore/types';
import type { Channel } from '@/lib/analytics/insights';
import { useFormatter } from '@/lib/format/use-formatter';
import type { ConversationChannel } from '@/types';
import { useAnalyticsFilters } from './context';

export interface ChartPoint {
  metric: 'new' | 'resolved' | 'firstReply' | 'failed';
  group: GroupId;
  key: string;
  title: string;
  channel?: Channel | null;
  /** The filters of the chart. */
  where?: ExploreFilter[];
}

interface PointRow {
  id: string;
  channel: ConversationChannel;
  status: 'open' | 'pending' | 'closed';
  name: string | null;
  phone: string | null;
  at: string;
}

/** `expected` is the number on the chart: fewer rows than that means some chats are hidden from this member. */
export function PointChats({ point, expected }: { point: ChartPoint; expected?: number }) {
  const t = useTranslations('Analytics.point');
  const tc = useTranslations('Analytics.channel');
  const ta = useTranslations('Analytics');
  const format = useFormatter();
  const params = new URLSearchParams(useAnalyticsFilters().query);
  params.set('metric', point.metric);
  params.set('group', point.group);
  params.set('key', point.key);
  if (point.where?.length) params.set('where', JSON.stringify(point.where));
  if (point.channel) {
    params.set('channel', point.channel);
    if (point.channel === 'instagram') params.delete('number');
  }
  const { data, error, loading, retry } = useReport<{ rows: PointRow[]; more: boolean }>('point', params.toString());
  if (loading) return <Skeleton className="h-40 w-full" />;
  if (error || !data) return <InlineError message={ta('loadFailed')} onRetry={retry} />;
  if (!data.rows.length) return <p className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
  const note = data.more ? t('newest') : expected !== undefined && expected > data.rows.length ? t('hidden') : null;
  return (
    <div className="space-y-2">
      <ul className="divide-y divide-separator overflow-hidden rounded-group border border-separator bg-grouped-surface">
        {data.rows.map((r) => (
          <li key={r.id}>
            <AreaLink href={`/inbox?c=${encodeURIComponent(r.id)}`}
              className="flex min-h-11 items-center gap-3 px-4 py-2.5 text-sm outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset">
              <ChannelGlyph channel={r.channel} title={tc(r.channel)} />
              <span className="min-w-0 flex-1">
                <bdi className="block truncate font-medium">{r.name || r.phone || t('noName')}</bdi>
                <span className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
                  <span>{t(`status.${r.status}`)}</span>
                  <time dateTime={r.at} className="tabular-nums">{format.dateTime(new Date(r.at), { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</time>
                </span>
              </span>
            </AreaLink>
          </li>
        ))}
      </ul>
      {note && <p className="px-1 text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

export function PointSheet({ point, onClose }: { point: (ChartPoint & { expected?: number }) | null; onClose: () => void }) {
  return (
    <Sheet open={!!point} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent size="md">
        {point && (
          <>
            <SheetHeader className="pe-12">
              <SheetTitle>{point.title}</SheetTitle>
            </SheetHeader>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              <PointChats point={point} expected={point.expected} />
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
