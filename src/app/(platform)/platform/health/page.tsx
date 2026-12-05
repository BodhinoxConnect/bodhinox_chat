'use client';

// Console: integration health per workspace (stored status columns, counts
// only) and background work that needs a look (failed or overdue jobs,
// unprocessed webhook receipts), plus recent failed jobs, each requeueable
// with a reason (audited; a job with an uncertain send outcome is refused).

import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { PlatformHealth } from '@/lib/platform/health';
import type { PlatformFailedJobRow } from '@/types/platform';
import { platformApi, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import {
  CardSkeleton, ConsoleDate, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, keyLabel, NoticeMessage, StatusPill,
  TableSkeleton, Td, Th, Tr, useEnumLabel, widestHide, type DetailItem, type Notice,
} from '../../_components/console-ui';

const REQUEUE_ERRORS = ['reason_required', 'not_found', 'not_failed', 'needs_reconciliation'] as const;

function AllClear() {
  const t = useTranslations('Platform.health');
  return (
    <p className="text-callout text-muted-foreground flex items-center gap-2">
      <CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
      {t('allClear')}
    </p>
  );
}

/** A count that only draws attention when it is not zero. */
function Count({ value, pill = false }: { value: number; pill?: boolean }) {
  if (pill) return <StatusPill tone={value > 0 ? 'amber' : 'neutral'} className="text-sm">{value}</StatusPill>;
  return <span className={value > 0 ? 'text-foreground font-semibold' : 'text-muted-foreground/70'}>{value}</span>;
}

function PlatformHealthPageContent() {
  const t = useTranslations('Platform.health');
  const label = useEnumLabel();
  const [data, setData] = useState<PlatformHealth | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => platformApi<PlatformHealth>('/api/platform/health').then(setData, () => setFailed(true)), []);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(); }} />}
      {!data && !failed && (
        <>
          <TableSkeleton columns={6} rows={4} />
          <CardSkeleton count={2} lines={1} />
        </>
      )}
      {data && (
        <>
          {!data.sharedKeyCheck && <p className="text-footnote text-muted-foreground">{t('sharedKeyOff')}</p>}

          <section className="flex flex-col gap-3" aria-labelledby="health-integrations">
            <h2 id="health-integrations" className="text-title-3 text-foreground flex items-center gap-2">{t('integrations')}<Count value={data.integrations.length} pill /></h2>
            {data.integrations.length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <ConsoleTable label={t('integrations')}>
                <thead>
                  <tr>
                    <Th>{t('columns.workspace')}</Th>
                    <Th align="right" wrap>{t('columns.disconnectedNumbers')}</Th>
                    <Th align="right" hide="md" wrap>{t('columns.numberErrors')}</Th>
                    <Th align="right" hide="xl">{t('columns.instagram')}</Th>
                    <Th align="right" hide="4xl">{t('columns.metaAds')}</Th>
                    <Th align="right" hide="4xl">{t('columns.meetings')}</Th>
                    <Th align="right" hide="4xl">{t('columns.courier')}</Th>
                    <Th align="right" hide="2xl" wrap>{t('columns.tokensExpiring')}</Th>
                    <Th hide="5xl"><span className="sr-only">{t('sharedKey')}</span></Th>
                  </tr>
                </thead>
                <tbody>
                  {data.integrations.map((row) => {
                    const details: DetailItem[] = [
                      [t('columns.numberErrors'), row.numberHealthErrors, 'md'],
                      [t('columns.instagram'), row.instagramAttention, 'xl'],
                      [t('columns.tokensExpiring'), row.tokensExpiring, '2xl'],
                      [t('columns.metaAds'), row.metaAdsAttention, '4xl'],
                      [t('columns.meetings'), row.meetingsAttention, '4xl'],
                      [t('columns.courier'), row.courierAttention, '4xl'],
                      ...(row.sharedRazorpayKey ? [[t('sharedKey'), <StatusPill key="k" tone="red">{t('sharedKey')}</StatusPill>, '5xl'] as DetailItem] : []),
                    ];
                    return (
                    <Fragment key={row.accountId}>
                    <Tr joined={widestHide(details)}>
                      <Td><Link href={`/platform/tenants/${row.accountId}`} className="text-foreground font-medium hover:underline">{row.accountName}</Link></Td>
                      <Td align="right"><Count value={row.disconnectedNumbers} /></Td>
                      <Td align="right" hide="md"><Count value={row.numberHealthErrors} /></Td>
                      <Td align="right" hide="xl"><Count value={row.instagramAttention} /></Td>
                      <Td align="right" hide="4xl"><Count value={row.metaAdsAttention} /></Td>
                      <Td align="right" hide="4xl"><Count value={row.meetingsAttention} /></Td>
                      <Td align="right" hide="4xl"><Count value={row.courierAttention} /></Td>
                      <Td align="right" hide="2xl"><Count value={row.tokensExpiring} /></Td>
                      <Td hide="5xl">{row.sharedRazorpayKey && <StatusPill tone="red">{t('sharedKey')}</StatusPill>}</Td>
                    </Tr>
                    <DetailsRow colSpan={9} items={details} />
                    </Fragment>
                    );
                  })}
                </tbody>
              </ConsoleTable>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="health-backlog">
            <h2 id="health-backlog" className="text-title-3 text-foreground flex items-center gap-2">{t('backlog')}<Count value={data.backlog.reduce((sum, row) => sum + row.items, 0)} pill /></h2>
            {data.backlog.length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <ConsoleTable label={t('backlog')}>
                <thead>
                  <tr>
                    <Th>{t('columns.type')}</Th>
                    <Th hide="lg">{t('columns.source')}</Th>
                    <Th>{t('columns.status')}</Th>
                    <Th align="right" hide="xl">{t('columns.workspaces')}</Th>
                    <Th align="right">{t('columns.items')}</Th>
                    <Th hide="md">{t('columns.oldest')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {data.backlog.map((row) => {
                    const details: DetailItem[] = [
                      [t('columns.oldest'), <ConsoleDate key="o" value={row.oldest} relative />, 'md'],
                      [t('columns.source'), t(`sources.${row.source}`), 'lg'],
                      [t('columns.workspaces'), row.workspaces ?? '-', 'xl'],
                    ];
                    return (
                    <Fragment key={`${row.source}:${row.type}:${row.status}`}>
                    <Tr joined={widestHide(details)}>
                      <Td className="text-foreground text-xs" title={row.type}>{keyLabel(row.type)}</Td>
                      <Td hide="lg">{t(`sources.${row.source}`)}</Td>
                      <Td><StatusPill tone={row.status === 'failed' ? 'red' : 'amber'}>{label('status', row.status)}</StatusPill></Td>
                      <Td align="right" hide="xl">{row.workspaces ?? '-'}</Td>
                      <Td align="right" className="text-foreground font-semibold">{row.items}</Td>
                      <Td hide="md" className="text-muted-foreground"><ConsoleDate value={row.oldest} relative /></Td>
                    </Tr>
                    <DetailsRow colSpan={6} items={details} />
                    </Fragment>
                    );
                  })}
                </tbody>
              </ConsoleTable>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="health-failed">
            <h2 id="health-failed" className="text-title-3 text-foreground flex items-center gap-2">{t('failed.title')}<Count value={data.failedJobs.length} pill /></h2>
            {data.failedJobs.length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <>
                <p className="text-footnote text-muted-foreground -mt-1">{t('failed.hint')}</p>
                <ul className="rounded-group border-border bg-card divide-border divide-y border">
                  {data.failedJobs.map((job) => <FailedJobRow key={job.id} job={job} onDone={load} />)}
                </ul>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function FailedJobRow({ job, onDone }: { job: PlatformFailedJobRow; onDone: () => Promise<unknown> }) {
  const t = useTranslations('Platform.health');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();

  async function requeue() {
    setBusy(true);
    setMessage(null);
    try {
      await platformApi(`/api/platform/health/jobs/${job.id}/requeue`, { body: { reason: reason.trim() } });
      setMessage({ text: t('failed.requeued') });
      await onDone();
    } catch (error) {
      setMessage({ text: errorText(error, REQUEUE_ERRORS, (code) => t(`failed.errors.${code}`)), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-col gap-3 px-4 py-4 text-sm sm:px-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-foreground font-medium" title={job.type}>{keyLabel(job.type)}</span>
        {job.accountId && <Link href={`/platform/tenants/${job.accountId}`} className="text-foreground hover:underline">{job.accountName ?? job.accountId}</Link>}
        <span className="text-footnote text-muted-foreground tabular-nums">{t('failed.attempts')} {job.attempts}/{job.maxAttempts}</span>
        <span className="text-footnote text-muted-foreground ml-auto">{t('failed.failedAt')} <ConsoleDate value={job.failedAt} relative /></span>
      </div>
      {job.needsReconciliation ? <StatusPill tone="red">{t('failed.reconcile')}</StatusPill> : (
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label={t('failed.reason')} placeholder={t('failed.reason')} maxLength={1000} value={reason}
            className="min-w-0 flex-[1_1_16rem] sm:max-w-md" onChange={(e) => setReason(e.target.value)} />
          <Button type="button" variant="outline" disabled={busy || reason.trim().length < 3} onClick={() => void requeue()}>
            {t('failed.requeue')}
          </Button>
        </div>
      )}
      <NoticeMessage notice={message} />
    </li>
  );
}

export default function PlatformHealthPage() {
  return <PlatformPermissionGate permission="health"><PlatformHealthPageContent /></PlatformPermissionGate>;
}
