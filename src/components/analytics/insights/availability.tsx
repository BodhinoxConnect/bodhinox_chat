'use client';

/**
 * Availability on Analytics > Team (backlog 315, behind TEAM_REPORTS_ENABLED): how long each person had Bodhinox open, and was set to
 * Away or Busy, and in a person's detail the same per day with the first and last time. Time in the app, not working time. Owners and
 * admins see everybody, others only themselves. Recording is turned on in Settings > Team; without it an admin is told where.
 */

import Link from 'next/link';
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { reportQuery, useDuration, useReport } from '@/components/analytics/shared';
import { Button, buttonVariants } from '@/components/ui/button';
import type { AvailabilityDay, AvailabilityPerson, AvailabilityReport } from '@/lib/analytics/availability';
import { Block } from '../kit/block';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { Empty, Loadable, SortableTable, type Column } from './parts';

interface Own { range: { startDay: string; endDay: string; timezone: string }; availability: AvailabilityReport }
interface Response extends Own { availability: AvailabilityReport & { canManage: boolean } }

const STATES = ['online', 'away', 'busy'] as const;
/** Whole minutes for the download; empty when nothing was recorded. */
const minutes = (seconds: number | null) => (seconds === null ? '' : Math.round(seconds / 60));

/** Since when it is measured, what is missing, and what the words mean. */
function Notes({ data }: { data: Own }) {
  const t = useTranslations('Analytics.insights.availability');
  const format = useFormatter();
  const { recording, earlier } = data.availability;
  if (!recording) return null;
  const day = (at: string) => format.dateTime(new Date(at), { dateStyle: 'medium', timeZone: data.range.timezone });
  return (
    <div className="grid gap-1 border-t border-separator px-4 py-3 text-xs text-muted-foreground">
      <p>{t('since', { date: day(recording.since) })}{earlier && ` ${t('earlier')}`}{!recording.enabled && ` ${t('stopped', { date: day(recording.changedAt) })}`}</p>
      <p>{t('meaning')}</p>
    </div>
  );
}

function useStateColumns<R extends Record<(typeof STATES)[number], number | null>>(): Column<R>[] {
  const t = useTranslations('Analytics.insights.availability');
  const duration = useDuration();
  return STATES.map((key) => ({ key, label: t(key), numeric: true, sort: (r) => r[key] ?? -1, cell: (r) => duration(r[key]) }));
}

export function AvailabilityView({ data, onOpen }: { data: Response; onOpen: (userId: string) => void }) {
  const t = useTranslations('Analytics.insights.availability');
  const team = useTranslations('Analytics.insights.team');
  const states = useStateColumns<AvailabilityPerson>();
  const { recording, canManage } = data.availability;
  const people = data.availability.people ?? [];
  const measured = people.some((p) => p.online !== null);
  const name = (p: AvailabilityPerson) => p.name || team('unnamed');
  // Never recorded, or off and nothing in this period: only somebody who can turn it on is told.
  if (!recording?.enabled && !measured && !canManage) return null;
  const columns: Column<AvailabilityPerson>[] = [
    {
      key: 'name', label: team('cols.member'), sort: (r) => name(r).toLowerCase(),
      cell: (r) => (
        <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(r.userId); }} aria-label={team('openMember', { name: name(r) })}
          className="max-w-full rounded-md text-start font-semibold [overflow-wrap:anywhere] outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">{name(r)}</button>
      ),
    },
    ...states,
  ];
  const exportPeople = () => downloadCsv(`${t('title')} ${data.range.startDay} ${data.range.endDay}`,
    [team('cols.member'), ...STATES.map((key) => t('minutes', { name: t(key) }))], people.map((p) => [name(p), ...STATES.map((key) => minutes(p[key]))]));
  return (
    <Block title={t('title')} sub={t('sub')} flush
      tools={measured && <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={exportPeople}
        aria-label={`${team('exportCsv')}: ${t('title')}`}><Download aria-hidden />{team('exportCsv')}</Button>}>
      {measured
        ? <SortableTable caption={t('title')} columns={columns} rows={people} rowKey={(r) => r.userId} initial={{ key: 'online', dir: -1 }} onRow={(r) => onOpen(r.userId)} />
        : (
          <Empty title={t(recording?.enabled ? 'empty' : 'off')} text={recording?.enabled ? undefined : t('offHint')}
            action={canManage && !recording?.enabled && <Link href="/settings?tab=members" className={buttonVariants({ variant: 'outline', size: 'sm' })}>{t('openSettings')}</Link>} />
        )}
      <Notes data={data} />
    </Block>
  );
}

/** The block on the Team page. Nothing until the server says that it is offered here. */
export function Availability({ onOpen }: { onOpen: (userId: string) => void }) {
  const t = useTranslations('Analytics.insights.availability');
  const { options, rangeQuery } = useAnalyticsFilters();
  const report = useReport<Response>('availability', rangeQuery, options?.teamReports === true, true);
  if (!options?.teamReports || report.loading) return null;
  if (!report.data) return <Block title={t('title')} error={report.error} onRetry={report.retry}>{null}</Block>;
  return <AvailabilityView data={report.data} onOpen={onOpen} />;
}

/** `title`: instead of "Availability", on the person's own profile; there a period without a line says so. */
export function MemberAvailabilityView({ data, member, title }: { data: Own; member: string; title?: string }) {
  const t = useTranslations('Analytics.insights.availability');
  const team = useTranslations('Analytics.insights.team');
  const format = useFormatter();
  const states = useStateColumns<AvailabilityDay>();
  const days = data.availability.days ?? [];
  if (!days.length && !title) return null;
  const { timezone } = data.range;
  const time = (at: string) => format.dateTime(new Date(at), { timeStyle: 'short', timeZone: timezone });
  const columns: Column<AvailabilityDay>[] = [
    { key: 'day', label: t('day'), sort: (r) => r.day, cell: (r) => format.dateTime(new Date(`${r.day}T00:00:00Z`), { dateStyle: 'medium', timeZone: 'UTC' }) },
    { key: 'first', label: t('first'), numeric: true, sort: (r) => time24(r.first, timezone), cell: (r) => time(r.first) },
    { key: 'last', label: t('last'), numeric: true, sort: (r) => time24(r.last, timezone), cell: (r) => time(r.last) },
    ...states,
  ];
  const exportDays = () => downloadCsv(`${t('title')} ${member} ${data.range.startDay} ${data.range.endDay}`,
    [team('cols.member'), t('day'), t('first'), t('last'), ...STATES.map((key) => t('minutes', { name: t(key) }))],
    days.map((d) => [member, d.day, time24(d.first, timezone), time24(d.last, timezone), ...STATES.map((key) => minutes(d[key]))]));
  return (
    <section className="min-w-0" data-member-availability="">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{title ?? t('title')}</h3>
        {days.length > 0 && <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={exportDays}
          aria-label={`${team('exportCsv')}: ${t('title')}`}><Download aria-hidden />{team('exportCsv')}</Button>}
      </div>
      <div className="overflow-hidden rounded-xl border border-separator">
        {days.length > 0 ? (
          <div className="max-h-96 overflow-y-auto" tabIndex={0} role="region" aria-label={t('title')}>
            <SortableTable caption={t('title')} columns={columns} rows={days} rowKey={(r) => r.day} initial={{ key: 'day', dir: -1 }} />
          </div>
        ) : <p className="px-4 py-3 text-[13px] text-muted-foreground">{t('empty')}</p>}
        <Notes data={data} />
      </div>
    </section>
  );
}

/** A clock time that sorts, in the workspace's zone ("09:05"). */
function time24(at: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(at));
}

/** In a person's detail: their days. */
export function MemberAvailability({ userId, member }: { userId: string; member: string }) {
  const { options, rangeQuery } = useAnalyticsFilters();
  const report = useReport<Response>('availability', `${rangeQuery}&${reportQuery({ member: userId })}`, options?.teamReports === true, true);
  // Somebody the reader may not see: no section at all.
  if (!options?.teamReports || report.loading || report.status === 404) return null;
  return (
    <Loadable loading={false} error={report.error} onRetry={report.retry}>
      {report.data && <MemberAvailabilityView data={report.data} member={member} />}
    </Loadable>
  );
}
