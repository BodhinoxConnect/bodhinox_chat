'use client';

/**
 * Analytics > Team: who carries the load. Headline figures, a ranking of who
 * did the most, reply speed, and a searchable, sortable teammates table with
 * CSV export. Selecting a member opens their detail: figures, handled and
 * resolved over time, a by-channel split, an export and a link to their chats.
 */

import { useEffect, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { AreaLink } from '@/components/auth/area-link';
import { Button, buttonVariants } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { GroupRow, MemberDetail, Presence, TeamMemberRow } from '@/lib/analytics/insights';
import { reportQuery, useDuration, useReport } from '@/components/analytics/shared';
import { cn } from '@/lib/utils';
import { Availability, MemberAvailability } from './availability';
import { Block, PageGrid } from '../kit/block';
import { MetricStrip, type Metric } from '../kit/metric-strip';
import { MIN_MEMBER } from '../kit/rules';
import { ShareBar } from '../kit/share-bar';
import { BarList, CHART_COLORS, ColorKey, XYChart, type BarRow, type ChannelKey } from './charts';
import { useAnalyticsFilters } from './context';
import { downloadCsv } from './csv';
import { useBucketLabels, useDelta, usePercent } from './format';
import { MemberNumbers } from './member-numbers';
import { Empty, Loadable, MiniToggle, SortableTable, type Column } from './parts';
import { ReplyMeasureControl } from './reply-measure';

interface TeamResponse {
  range: { startDay: string; endDay: string; days: number; timezone: string };
  previousRange: { startDay: string; endDay: string };
  members: TeamMemberRow[];
  previous: TeamMemberRow[];
  /** The team's median first reply over every answered wait, in seconds. */
  firstReply?: number | null;
  previousFirstReply?: number | null;
}

type Ranked = 'resolved' | 'handled' | 'msgs';

const sum = (rows: TeamMemberRow[], key: Ranked) => rows.reduce((a, r) => a + r[key], 0);
/** A member's median first reply and how many waits it covers, in clock time or business hours. */
const speedOf = (r: TeamMemberRow, open: boolean) =>
  (open ? { median: r.frtOpenMedian, count: r.frtOpenCount } : { median: r.frtMedian, count: r.frtCount });
/** Members' median business-hours first replies weighted by how many each measured (the server sends the team's own median in clock time only). */
function weightedOpenReply(rows: TeamMemberRow[]): number | null {
  const measured = rows.map((r) => speedOf(r, true)).filter((r) => r.median != null && r.count > 0);
  const w = measured.reduce((a, r) => a + r.count, 0);
  return w ? measured.reduce((a, r) => a + r.median! * r.count, 0) / w : null;
}

const presenceClass: Record<Presence, string> = {
  online: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-400',
  away: 'bg-amber-500/15 text-amber-700 dark:text-amber-400',
  offline: 'bg-muted text-muted-foreground',
};

function Initials({ name }: { name: string }) {
  const letters = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?';
  return <span aria-hidden className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-[color-mix(in_srgb,var(--primary)_70%,black)] dark:text-primary">{letters}</span>;
}

export function TeamTab() {
  const t = useTranslations('Analytics.insights.team');
  const tRoles = useTranslations('Sidebar');
  const format = useFormatter();
  const duration = useDuration();
  const delta = useDelta();
  const tm = useTranslations('Analytics.insights.replyMeasure');
  const percent = usePercent();
  const { query, compare, setShown, measure, measuring } = useAnalyticsFilters();
  const byOpen = measure === 'open';
  const named = (label: string) => (byOpen ? tm('named', { name: label }) : label);
  const team = useReport<TeamResponse>('team', query, true, true);
  const [rank, setRank] = useState<Ranked>('resolved');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<TeamMemberRow | null>(null);
  const data = team.data;
  useEffect(() => {
    if (data) setShown({ range: data.range, previousRange: data.previousRange });
  }, [data, setShown]);

  const n = (v: number) => format.number(v);
  const roleKey: Record<string, string> = { owner: 'roleOwner', admin: 'roleAdmin', agent: 'roleAgent', viewer: 'roleViewer' };
  const role = (r: string) => (roleKey[r] ? tRoles(roleKey[r]) : r);
  const name = (m: TeamMemberRow) => m.name || t('unnamed');
  const members = data?.members ?? [];
  const previous = data?.previous ?? [];
  const q = search.trim().toLowerCase();
  const rows = members.filter((m) => !q || name(m).toLowerCase().includes(q) || role(m.role).toLowerCase().includes(q));
  const firstReply = byOpen ? weightedOpenReply(members) : data?.firstReply ?? null;
  const firstReplyBefore = byOpen ? weightedOpenReply(previous) : data?.previousFirstReply ?? null;
  const change = (current: number | null, before: number | null, lowerIsBetter = false) =>
    data && compare ? delta(current, before, lowerIsBetter) : null;
  const total = (key: Ranked, label: string): Metric => ({
    key, label, value: data ? n(sum(members, key)) : '–', delta: change(sum(members, key), sum(previous, key)),
  });

  const stats: Metric[] = [
    total('handled', t('stats.handled')),
    total('resolved', t('stats.resolved')),
    { key: 'frt', label: named(t('stats.firstResponse')), value: data ? duration(firstReply) : '–', delta: change(firstReply, firstReplyBefore, true) },
    total('msgs', t('stats.messages')),
    { key: 'online', label: t('stats.online'), value: data ? t('onlineOf', { online: members.filter((m) => m.presence === 'online').length, total: members.length }) : '–' },
  ];

  const person = (m: TeamMemberRow, value: number, text: string): BarRow => ({
    key: m.userId, name: name(m), value, text, lead: <Initials name={name(m)} />, onClick: () => setOpen(m), action: t('openMember', { name: name(m) }),
  });
  const ranked = [...members].sort((a, b) => b[rank] - a[rank]).map((m) => ({ ...person(m, m[rank], n(m[rank])), share: percent(m[rank], sum(members, rank)) }));
  // A median of one or two waits says little about a person, so they are named but not ranked.
  const speed = (m: TeamMemberRow) => speedOf(m, byOpen);
  const timed = (m: TeamMemberRow) => speed(m).count >= MIN_MEMBER && speed(m).median != null;
  const fastest = members.filter(timed).sort((a, b) => speed(a).median! - speed(b).median!).map((m) => ({ ...person(m, speed(m).median!, duration(speed(m).median)), lead: undefined }));
  const untimed = members.filter((m) => !timed(m)).map(name);

  const columns: Column<TeamMemberRow>[] = [
    {
      key: 'name', label: t('cols.member'), sort: (r) => name(r).toLowerCase(),
      cell: (r) => (
        <button type="button" onClick={(e) => { e.stopPropagation(); setOpen(r); }} aria-label={t('openMember', { name: name(r) })}
          className="flex min-w-0 items-center gap-2.5 rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
          <Initials name={name(r)} />
          <span className="flex min-w-0 flex-col">
            <strong className="truncate font-semibold">{name(r)}</strong>
            <small className="truncate text-xs text-muted-foreground">{role(r.role)}</small>
          </span>
        </button>
      ),
    },
    { key: 'handled', label: t('cols.handled'), numeric: true, sort: (r) => r.handled, cell: (r) => n(r.handled) },
    { key: 'msgs', label: t('cols.messages'), numeric: true, sort: (r) => r.msgs, cell: (r) => n(r.msgs) },
    { key: 'resolved', label: t('cols.resolved'), numeric: true, sort: (r) => r.resolved, cell: (r) => n(r.resolved) },
    { key: 'frt', label: t('cols.firstResponse'), numeric: true, sort: (r) => r.frtMedian ?? Number.MAX_SAFE_INTEGER, cell: (r) => duration(r.frtMedian) },
    ...(measuring ? [{ key: 'frtOpen', label: tm('column'), numeric: true, sort: (r: TeamMemberRow) => r.frtOpenMedian ?? Number.MAX_SAFE_INTEGER, cell: (r: TeamMemberRow) => duration(r.frtOpenMedian) }] : []),
    {
      key: 'presence', label: t('cols.status'), numeric: true, sort: (r) => ({ online: 0, away: 1, offline: 2 })[r.presence],
      cell: (r) => <span className={cn('inline-flex rounded-full px-2 py-0.5 text-xs font-medium', presenceClass[r.presence])}>{t(`presence.${r.presence}`)}</span>,
    },
  ];
  const exportTeam = () => downloadCsv(`${t('fileName')} ${data?.range.startDay ?? ''} ${data?.range.endDay ?? ''}`,
    [t('cols.member'), t('cols.role'), t('cols.handled'), t('cols.messages'), t('cols.resolved'), t('cols.firstResponseSeconds'), ...(measuring ? [tm('seconds')] : []), t('cols.status')],
    members.map((m) => [name(m), role(m.role), m.handled, m.msgs, m.resolved, m.frtMedian ?? '', ...(measuring ? [m.frtOpenMedian ?? ''] : []), t(`presence.${m.presence}`)]));

  const state = { loading: team.loading, refreshing: team.refreshing, error: team.error, onRetry: team.retry };

  return (
    <div className="space-y-7" data-support-area="analytics.team">
      <ReplyMeasureControl />
      <MetricStrip items={stats} loading={team.loading} refreshing={team.refreshing} />
      <PageGrid>
        <Block picture title={t('rankTitle')} span={7} height="h-48" {...state}
          tools={<MiniToggle label={t('rankMode')} value={rank} onChange={setRank}
            options={[['resolved', t('rank.resolved')], ['handled', t('rank.handled')], ['msgs', t('rank.msgs')]]} />}>
          {members.length ? <BarList label={t('rankTitle')} rows={ranked} /> : <Empty title={t('noMembers')} />}
        </Block>
        <Block picture title={named(t('speedTitle'))} sub={t('speedSub')} span={5} height="h-48" {...state}>
          {fastest.length > 0 && <BarList label={t('speedTitle')} rows={fastest} />}
          {untimed.length > 0 ? (
            <div className={cn('text-[13px] text-muted-foreground', fastest.length > 0 && 'mt-3 border-t border-separator pt-3')}>
              <p className="font-medium text-foreground">{t('speedNone')}</p>
              <p className="mt-0.5">{format.list(untimed)}</p>
            </div>
          ) : !members.length && <Empty title={t('noMembers')} />}
        </Block>
        <Block title={t('tableTitle')} sub={t('tableSub')} flush {...state}
          tools={
            <>
              <label className="relative min-w-0 flex-1 basis-44 min-[761px]:w-56 min-[761px]:flex-none">
                <span className="sr-only">{t('search')}</span>
                <Search className="pointer-events-none absolute top-1/2 start-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <Input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('search')} className="h-8 ps-8 pointer-coarse:min-h-11" />
              </label>
              <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={exportTeam} disabled={!members.length}><Download aria-hidden />{t('exportCsv')}</Button>
            </>
          }>
          {rows.length ? (
            <SortableTable caption={t('tableTitle')} columns={columns} rows={rows} rowKey={(r) => r.userId}
              initial={{ key: 'resolved', dir: -1 }} onRow={setOpen} />
          ) : (
            <Empty title={t('noMatch')} text={t('noMatchHint')} action={<Button size="sm" variant="ghost" className="pointer-coarse:min-h-11" onClick={() => setSearch('')}>{t('clearSearch')}</Button>} />
          )}
          <p className="border-t border-separator px-4 py-3 text-xs text-muted-foreground">{t('attribution')}</p>
        </Block>
        <Availability onOpen={(userId) => setOpen(members.find((m) => m.userId === userId) ?? null)} />
      </PageGrid>
      {open && <MemberDialog member={open} roleName={role(open.role)} name={name(open)} onClose={() => setOpen(null)} />}
    </div>
  );
}

function MemberDialog({ member, name, roleName, onClose }: { member: TeamMemberRow; name: string; roleName: string; onClose: () => void }) {
  const t = useTranslations('Analytics.insights.team');
  const tc = useTranslations('Analytics.channel');
  const format = useFormatter();
  const duration = useDuration();
  const labels = useBucketLabels();
  const { query } = useAnalyticsFilters();
  const detail = useReport<{ range?: TeamResponse['range']; detail: MemberDetail }>('team', `${query}${query ? '&' : ''}${reportQuery({ member: member.userId })}`, true, true);
  const d = detail.data?.detail;
  const n = (v: number) => format.number(v);
  const bucket = d?.bucket ?? 'day';
  const totals: GroupRow | undefined = d?.totals;
  const trend = d ? [
    { key: 'handled', name: t('cols.handled'), color: CHART_COLORS.primary, area: true, values: d.points.map((p) => p.handled) },
    { key: 'resolved', name: t('cols.resolved'), color: CHART_COLORS.secondary, values: d.points.map((p) => p.resolved) },
  ] : [];
  const exportMember = () => d && downloadCsv(`${name} ${labels.word(bucket)}`, [labels.word(bucket), t('cols.handled'), t('cols.resolved')],
    d.points.map((p) => [labels.long(p.key, bucket), p.handled, p.resolved]));
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>{roleName} · {t(`presence.${member.presence}`)}</DialogDescription>
        </DialogHeader>
        <Loadable loading={detail.loading} error={detail.error} onRetry={detail.retry}>
          {d && totals && (
            <div className="grid min-w-0 gap-4">
              <MetricStrip bare items={[
                { key: 'handled', label: t('cols.handled'), value: n(totals.handled) },
                { key: 'resolved', label: t('cols.resolved'), value: n(totals.resolved) },
                { key: 'frt', label: t('cols.firstResponse'), value: duration(totals.frtMedian) },
                { key: 'msgs', label: t('cols.messages'), value: n(totals.msgs) },
              ]} />
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold">{t('detailChart')}</h3>
                  <ColorKey items={trend.map((s) => [s.name, s.color])} />
                </div>
                <XYChart label={t('detailChart')} height={130} labels={d.points.map((p) => labels.short(p.key, bucket))}
                  long={d.points.map((p) => labels.long(p.key, bucket))} format={(v) => n(v ?? 0)}
                  series={trend} />
              </div>
              <div>
                <h3 className="mb-2 text-sm font-semibold">{t('byChannel')}</h3>
                <ShareBar label={t('byChannel')} format={n} parts={d.channels.map((c) => ({
                  key: c.key, name: tc(c.key as ChannelKey), value: c.handled, color: CHART_COLORS[c.key as ChannelKey],
                }))} />
              </div>
              {d.numbers && <MemberNumbers rows={d.numbers} member={name} range={detail.data?.range} />}
              <MemberAvailability userId={member.userId} member={name} />
              <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 border-t border-border pt-3 text-sm sm:grid-cols-[auto_1fr_auto_auto] sm:[&>dd:nth-of-type(1)]:text-start">
                <dt className="text-muted-foreground">{t('medianResolution')}</dt><dd className="text-end tabular-nums">{duration(totals.resMedian)}</dd>
                <dt className="text-muted-foreground">{t('resolutionRate')}</dt>
                <dd className="text-end tabular-nums">{totals.handled ? `${Math.round(Math.min(100, (totals.resolved / totals.handled) * 100))}%` : '–'}</dd>
              </dl>
            </div>
          )}
        </Loadable>
        <DialogFooter>
          <Button variant="outline" className="pointer-coarse:min-h-11" onClick={exportMember} disabled={!d}><Download aria-hidden />{t('exportCsv')}</Button>
          <AreaLink hide href={`/inbox?agent=${encodeURIComponent(member.userId)}`} className={buttonVariants()}>{t('openChats')}</AreaLink>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
