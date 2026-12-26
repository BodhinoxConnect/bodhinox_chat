'use client';

/**
 * In a person's detail on Analytics > Team (backlog 315, behind TEAM_REPORTS_ENABLED): their figures per WhatsApp number, with a
 * download. The numbers the reader may not use are one line. First reply is each line's own median, so there is no total for it here.
 */

import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';

import { useDuration } from '@/components/analytics/shared';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import type { MemberNumberRow } from '@/lib/analytics/insights';
import { maskPhonesInText } from '@/lib/inbox/masking';
import { downloadCsv } from './csv';
import { Empty, SortableTable, type Column } from './parts';

export function MemberNumbers({ rows, member, range }: { rows: MemberNumberRow[]; member: string; range?: { startDay: string; endDay: string } }) {
  const t = useTranslations('Analytics.insights.team');
  const ti = useTranslations('Analytics.inboxReports');
  const ts = useTranslations('Analytics.spend');
  const format = useFormatter();
  const duration = useDuration();
  const name = (r: MemberNumberRow) =>
    (r.key === 'hidden' ? ti('otherNumbers') : r.key === 'none' ? ts('noNumber') : r.key === 'other' ? ti('otherChannels') : r.label || ti('unnamedNumber'));
  const count = (key: 'handled' | 'msgs' | 'resolved', label: string): Column<MemberNumberRow> =>
    ({ key, label, numeric: true, sort: (r) => r[key], cell: (r) => format.number(r[key]) });
  const columns: Column<MemberNumberRow>[] = [
    { key: 'number', label: ts('number'), sort: (r) => name(r).toLowerCase(), cell: (r) => <span className="[overflow-wrap:anywhere]"><Bdi>{name(r)}</Bdi></span> },
    count('handled', t('cols.handled')),
    count('msgs', t('cols.messages')),
    count('resolved', t('cols.resolved')),
    { key: 'frt', label: t('cols.firstResponse'), numeric: true, sort: (r) => r.frtMedian ?? Number.MAX_SAFE_INTEGER, cell: (r) => duration(r.frtMedian) },
  ];
  const exportNumbers = () => downloadCsv(`team numbers ${member} ${range?.startDay ?? ''} ${range?.endDay ?? ''}`,
    [t('cols.member'), ts('number'), t('cols.handled'), t('cols.messages'), t('cols.resolved'), t('cols.firstResponseSeconds')],
    rows.map((r) => [member, maskPhonesInText(name(r)), r.handled, r.msgs, r.resolved, r.frtMedian ?? '']));
  return (
    <section className="min-w-0" data-member-numbers="">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{ti('numbersTitle')}</h3>
        <Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={exportNumbers} disabled={!rows.length}
          aria-label={`${t('exportCsv')}: ${ti('numbersTitle')}`}><Download aria-hidden />{t('exportCsv')}</Button>
      </div>
      {rows.length ? (
        <div className="overflow-hidden rounded-xl border border-separator">
          <SortableTable caption={ti('numbersTitle')} columns={columns} rows={rows} rowKey={(r) => r.key} initial={{ key: 'handled', dir: -1 }} />
          <p className="border-t border-separator px-4 py-3 text-xs text-muted-foreground">{t('numbersNote')}</p>
        </div>
      ) : <Empty title={ti('numbersEmpty')} />}
    </section>
  );
}
