'use client';

/**
 * Below Analytics > Campaigns while CAMPAIGN_REPORTS_ENABLED is on (backlog 312, GET /api/analytics/messages-by-tag): messages that
 * belong to no campaign, by the tags the customers have today, with a download. A customer with two tags is in both lines, so the
 * total stands apart. Heavy, so nothing is asked for until the block comes near the window.
 */
import { Download } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';

import { useReport } from '@/components/analytics/shared';
import { Skeleton } from '@/components/dashboard/skeleton';
import { Bdi } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import type { MessagesByTag as Report } from '@/lib/analytics/campaign-reports';
import { INBOX_REPORT_MAX_DAYS } from '@/lib/analytics/inbox-reports-config';
import { Block } from '../kit/block';
import { downloadCsv } from './csv';
import { useNear } from './inbox-reports';
import { Empty, SortableTable, type Column } from './parts';

/** Rows shown before "Show all". */
const PREVIEW = 10;
interface Row { id: string | null; name: string; messages: number; customers: number }

export function MessagesByTag({ query }: { query: string }) {
  const [near, place] = useNear();
  return near ? <MessagesByTagBody query={query} /> : <div ref={place} className="col-span-12"><Skeleton className="h-64 w-full" /></div>;
}

export function MessagesByTagBody({ query }: { query: string }) {
  const t = useTranslations('Analytics.campaignReports');
  const ti = useTranslations('Analytics.inboxReports');
  const tt = useTranslations('Analytics.insights.team');
  const tc = useTranslations('Analytics.insights.conversations');
  const format = useFormatter();
  const report = useReport<{ range: { startDay: string; endDay: string }; report: Report }>('messages-by-tag', query, true, true);
  const [all, setAll] = useState(false);
  const code = report.refusal?.code;
  if (code === 'range_too_long') return <Block title={t('tagTitle')}><Empty title={ti('tooLong', { days: INBOX_REPORT_MAX_DAYS })} /></Block>;
  if (code === 'busy') return <Block title={t('tagTitle')}><InlineError message={ti('busy')} onRetry={report.retry} /></Block>;

  const data = report.data?.report, range = report.data?.range;
  const rows: Row[] = data ? [...data.tags, ...(data.untagged.messages ? [{ id: null, name: t('noTag'), ...data.untagged }] : [])] : [];
  const columns: Column<Row>[] = [
    { key: 'tag', label: t('tag'), sort: (r) => r.name.toLowerCase(), cell: (r) => <span className="[overflow-wrap:anywhere]"><Bdi>{r.name}</Bdi></span> },
    { key: 'messages', label: tt('cols.messages'), numeric: true, sort: (r) => r.messages, cell: (r) => format.number(r.messages) },
    { key: 'customers', label: t('customers'), numeric: true, sort: (r) => r.customers, cell: (r) => format.number(r.customers) },
  ];
  const download = () => downloadCsv(`messages by tag ${range?.startDay ?? ''} ${range?.endDay ?? ''}`, columns.map((c) => c.label), rows.map((r) => [r.name, r.messages, r.customers]));
  return (
    <Block title={t('tagTitle')} sub={data && t('tagSub', { messages: data.messages, customers: data.customers })} flush={rows.length > 0}
      loading={report.loading} refreshing={report.refreshing} error={report.error} onRetry={report.retry}
      tools={<Button size="sm" variant="outline" className="pointer-coarse:min-h-11" onClick={download} disabled={!rows.length}><Download aria-hidden />{tt('exportCsv')}</Button>}>
      {rows.length ? (
        <>
          <SortableTable caption={t('tagTitle')} columns={columns} rows={rows} rowKey={(r) => r.id ?? 'none'} initial={{ key: 'messages', dir: -1 }} limit={all ? undefined : PREVIEW} />
          {rows.length > PREVIEW && (
            <button type="button" aria-expanded={all} onClick={() => setAll(!all)}
              className="m-3 rounded-md px-2 py-1 text-[13px] font-medium text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11">
              {all ? tc('showFewer') : tc('showAll', { count: rows.length })}
            </button>
          )}
          <div className="grid gap-1 border-t border-separator px-4 py-3 text-xs text-muted-foreground">
            {!!data?.more && <p>{t('tagMore', { count: data.more })}</p>}
            {data?.limited && <p>{t('limited')}</p>}
            <p>{t('tagNote')}</p>
          </div>
        </>
      ) : <Empty title={t('tagEmpty')} text={data?.limited ? t('limited') : undefined} />}
    </Block>
  );
}
