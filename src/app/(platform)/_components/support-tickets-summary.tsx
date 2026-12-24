'use client';

// Khaga Support customer tickets: the headline counts (live from the SOP support app, or chat's own
// projection with a "Live stats unavailable" note) shared by the Overview card and /platform/tickets.
// Read only: tickets are assigned and answered in the SOP app.

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import type { PlatformSupportTickets } from '@/lib/platform/support-tickets';
import { usePlatformData } from './platform-api';
import { usePlatformCan } from './platform-role';
import { ConsoleError, ConsoleSection, StatCard, StatsSkeleton, StatusMessage } from './console-ui';

/** A tile for a value the source may not know (breaching, median, CSAT): a dash instead of a number. */
function MaybeTile({ label, value, suffix }: { label: string; value: number | null; suffix?: string }) {
  const format = useFormatter();
  return (
    <div className="rounded-control bg-card-2 flex h-full min-w-0 flex-col justify-center gap-1 px-4 py-3">
      <span className="text-footnote text-muted-foreground font-medium">{label}</span>
      <span className="text-foreground text-[20px] leading-7 font-semibold tracking-tight tabular-nums">
        {value === null ? '–' : `${format.number(value)}${suffix ?? ''}`}
      </span>
    </div>
  );
}

export function TicketCounts({ data }: { data: PlatformSupportTickets }) {
  const t = useTranslations('Platform.tickets');
  const c = data.counts;
  return (
    <div className="flex flex-col gap-3">
      {data.source === 'projection' && <StatusMessage>{t('liveUnavailable')}</StatusMessage>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="ticket-counts">
        <StatCard tile size="sm" label={t('counts.newUnassigned')} value={c.newUnassigned} />
        <StatCard tile size="sm" label={t('counts.open')} value={c.open} />
        <StatCard tile size="sm" label={t('counts.pending')} value={c.pending} />
        <StatCard tile size="sm" label={t('counts.onHold')} value={c.onHold} />
        <MaybeTile label={t('counts.breaching')} value={c.breaching} />
        <StatCard tile size="sm" label={t('counts.solvedToday')} value={c.solvedToday} />
        <MaybeTile label={t('counts.medianFirstResponse')} value={c.medianFirstResponseMin} suffix={` ${t('minutes')}`} />
        <MaybeTile label={t('counts.csat')} value={c.csatPercent} suffix="%" />
      </div>
    </div>
  );
}

/** The Overview card; nothing for a role without 'support'. */
export function SupportTicketsCard() {
  return usePlatformCan('support') ? <Card /> : null;
}

function Card() {
  const t = useTranslations('Platform.tickets');
  const { data, error, retry } = usePlatformData<PlatformSupportTickets>('/api/platform/tickets');
  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <StatsSkeleton count={4} />;
  return (
    <ConsoleSection title={t('title')} description={t('cardHint')} testId="overview-tickets"
      action={<Link href="/platform/tickets" className="text-callout text-primary font-medium hover:underline">{t('viewAll')}</Link>}>
      <TicketCounts data={data} />
    </ConsoleSection>
  );
}
