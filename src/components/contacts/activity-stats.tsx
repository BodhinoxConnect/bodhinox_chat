'use client';

// A contact's activity details (A07, 170): active or not, and what was sent and received in the last 90 days, in the chats
// this member may see. Shown on the contact profile and in the chat side panel, only while CONTACT_TOOLS_ENABLED is on.
import { useFormatter, useTranslations } from 'next-intl';

import { StatusPill } from '@/components/inbox/panel-records';
import type { ContactActivityStats } from '@/lib/contacts/activity-stats';
import { Row } from './shop-stats';

/** The contact page's title, "Activity, last 90 days": 90 also while the figures load or could not be counted. */
export function ActivityTitle({ stats }: { stats: ContactActivityStats | null | undefined }) {
  return useTranslations('Contacts.activityStats')('title', { days: stats?.days ?? 90 });
}

/** "Active", "Inactive" or "Has not written yet". */
export function ActivityPill({ stats }: { stats: ContactActivityStats }) {
  const t = useTranslations('Contacts.activityStats');
  return <StatusPill tone={stats.status === 'active' ? 'green' : 'grey'}>{t(`status.${stats.status}`)}</StatusPill>;
}

/** The figures; one quiet line when they could not be counted. `period` names the days above them, where the title has no room for it. */
export function ActivityStatsBlock({ stats, period = false }: { stats: ContactActivityStats | null; period?: boolean }) {
  const t = useTranslations('Contacts.activityStats');
  const format = useFormatter();
  if (!stats) return <p className="py-1 text-xs text-muted-foreground">{t('failed')}</p>;
  return (
    <div className="mb-2 text-xs">
      {period && <p className="mb-1 text-muted-foreground">{t('period', { days: stats.days })}</p>}
      <dl className="flex flex-col gap-1">
        {stats.last_wrote_at && <Row label={t('lastWrote')}>{format.dateTime(new Date(stats.last_wrote_at), { dateStyle: 'medium' })}</Row>}
        <Row label={t('received')}>{format.number(stats.messages_received)}</Row>
        <Row label={t('templates')}>{format.number(stats.templates_sent)}</Row>
        <Row label={t('sent')}>{format.number(stats.messages_sent)}</Row>
        <Row label={t('handedOver')}>{format.number(stats.handed_over)}</Row>
      </dl>
      <p className="mt-1.5 text-muted-foreground">{t('note', { days: stats.active_days })}</p>
    </div>
  );
}
