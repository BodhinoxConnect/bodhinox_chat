'use client';

// Console: integration health per workspace (stored status columns, counts
// only) and background work that needs a look (failed or overdue jobs,
// unprocessed webhook receipts), plus recent failed jobs, each requeueable
// with a reason (audited; a job with an uncertain send outcome is refused) or
// dismissable (an audited acknowledgement; the job is never changed, and
// dismissed failures are hidden unless "Show dismissed" is on), and WhatsApp
// webhook entries no workspace or number took (Meta ids and event names, counted;
// never message content). A headline says
// whether anything needs a look; job type names sit behind "Show technical details".

import { Fragment, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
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

/** A job type in plain words: its area ("Billing task") unless the technical details are shown. */
function useJobLabel(details: boolean) {
  const t = useTranslations('Platform.health');
  return (type: string) => (details || !type.includes('.') ? keyLabel(type) : t('jobArea', { area: keyLabel(type.split('.')[0]) }));
}

/** "Everything is working" or how many things need a look (connections, plus failed jobs not dismissed). */
function Headline({ count }: { count: number }) {
  const t = useTranslations('Platform.health.headline');
  const Icon = count === 0 ? CheckCircle2 : AlertTriangle;
  return (
    <ConsoleSection testId="health-headline">
      <div className="flex items-start gap-3">
        <Icon className={count === 0 ? 'mt-0.5 size-6 shrink-0 text-emerald-600 dark:text-emerald-400' : 'mt-0.5 size-6 shrink-0 text-amber-600 dark:text-amber-400'} aria-hidden />
        <div className="min-w-0">
          <p className="text-title-3 text-foreground">{count === 0 ? t('ok') : t('attention', { count })}</p>
          <p className="text-footnote text-muted-foreground mt-0.5">{count === 0 ? t('okHint') : t('attentionHint')}</p>
        </div>
      </div>
    </ConsoleSection>
  );
}

function Toggle({ checked, onChange, children }: { checked: boolean; onChange: (on: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="text-callout flex min-h-11 items-center gap-2.5 sm:min-h-8">
      <Checkbox checked={checked} onCheckedChange={(v) => onChange(v === true)} />
      {children}
    </label>
  );
}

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
  const [details, setDetails] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const jobLabel = useJobLabel(details);

  const load = useCallback(() => platformApi<PlatformHealth>(`/api/platform/health${showDismissed ? '?dismissed=1' : ''}`).then(setData, () => setFailed(true)),
    [showDismissed]);
  useEffect(() => { void load(); }, [load]);
  const openFailures = data ? data.failedJobs.filter((job) => !job.dismissal).length : 0;

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.health">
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
          <Headline count={data.integrations.length + openFailures} />
          <Toggle checked={details} onChange={setDetails}>{t('showDetails')}</Toggle>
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
                      <Td className="text-foreground text-xs" title={details ? row.type : undefined}>{jobLabel(row.type)}</Td>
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
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <h2 id="health-failed" className="text-title-3 text-foreground flex items-center gap-2">{t('failed.title')}<Count value={openFailures} pill /></h2>
              <Toggle checked={showDismissed} onChange={setShowDismissed}>{t('failed.showDismissed')}</Toggle>
            </div>
            {data.failedJobs.length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <>
                <p className="text-footnote text-muted-foreground -mt-1">{t('failed.hint')}</p>
                <ul className="rounded-group border-border bg-card divide-border divide-y border">
                  {data.failedJobs.map((job) => <FailedJobRow key={`${job.id}:${job.failedAt}`} job={job} label={jobLabel(job.type)} details={details} onDone={load} />)}
                </ul>
              </>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="health-unroutable" data-testid="health-unroutable">
            <h2 id="health-unroutable" className="text-title-3 text-foreground flex items-center gap-2">{t('unroutable.title')}<Count value={data.unroutableWebhooks.length} pill /></h2>
            {data.unroutableWebhooks.length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <>
                <p className="text-footnote text-muted-foreground -mt-1">{t('unroutable.hint')}</p>
                <ConsoleTable label={t('unroutable.title')}>
                  <thead>
                    <tr>
                      <Th>{t('unroutable.columns.field')}</Th>
                      <Th hide="md">{t('unroutable.columns.event')}</Th>
                      <Th>{t('unroutable.columns.reason')}</Th>
                      <Th hide="xl">{t('unroutable.columns.entry')}</Th>
                      <Th hide="2xl">{t('unroutable.columns.phoneNumber')}</Th>
                      <Th align="right">{t('unroutable.columns.hits')}</Th>
                      <Th hide="lg">{t('unroutable.columns.lastSeen')}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.unroutableWebhooks.map((row) => {
                      const items: DetailItem[] = [
                        [t('unroutable.columns.event'), row.event || '-', 'md'],
                        [t('unroutable.columns.lastSeen'), <ConsoleDate key="l" value={row.lastSeenAt} relative />, 'lg'],
                        [t('unroutable.columns.entry'), row.entryId || '-', 'xl'],
                        [t('unroutable.columns.phoneNumber'), row.phoneNumberId || '-', '2xl'],
                      ];
                      return (
                      <Fragment key={`${row.field}:${row.entryId}:${row.phoneNumberId}:${row.event}:${row.reason}`}>
                      <Tr joined={widestHide(items)}>
                        <Td className="text-foreground font-mono text-xs">{row.field}</Td>
                        <Td hide="md" className="font-mono text-xs">{row.event || '-'}</Td>
                        <Td><StatusPill tone={row.reason === 'unhandled' ? 'neutral' : 'amber'}>{t(`unroutable.reasons.${row.reason}`)}</StatusPill></Td>
                        <Td hide="xl" className="font-mono text-xs">{row.entryId || '-'}</Td>
                        <Td hide="2xl" className="font-mono text-xs">{row.phoneNumberId || '-'}</Td>
                        <Td align="right" className="text-foreground font-semibold">{row.hits}</Td>
                        <Td hide="lg" className="text-muted-foreground"><ConsoleDate value={row.lastSeenAt} relative /></Td>
                      </Tr>
                      <DetailsRow colSpan={7} items={items} />
                      </Fragment>
                      );
                    })}
                  </tbody>
                </ConsoleTable>
              </>
            )}
          </section>

          <section className="flex flex-col gap-3" aria-labelledby="health-slow" data-testid="health-slow">
            <h2 id="health-slow" className="text-title-3 text-foreground flex items-center gap-2">{t('slow.title')}</h2>
            {(data.slowQueries ?? []).length === 0 ? <ConsoleSection><AllClear /></ConsoleSection> : (
              <>
                <p className="text-footnote text-muted-foreground -mt-1">{t('slow.hint')}</p>
                <ConsoleTable label={t('slow.title')}>
                  <thead>
                    <tr>
                      <Th>{t('slow.columns.query')}</Th>
                      <Th hide="md">{t('slow.columns.role')}</Th>
                      <Th align="right">{t('slow.columns.hits')}</Th>
                      <Th align="right" hide="md">{t('slow.columns.average')}</Th>
                      <Th align="right">{t('slow.columns.slowest')}</Th>
                      <Th hide="lg">{t('slow.columns.lastSeen')}</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.slowQueries.map((row) => {
                      const average = Math.round(row.totalMs / Math.max(1, row.hits));
                      const items: DetailItem[] = [
                        [t('slow.columns.role'), row.dbRole, 'md'],
                        [t('slow.columns.average'), String(average), 'md'],
                        [t('slow.columns.lastSeen'), <ConsoleDate key="l" value={row.lastSeenAt} relative />, 'lg'],
                      ];
                      return (
                      <Fragment key={row.fingerprint}>
                      <Tr joined={widestHide(items)}>
                        <Td className="text-foreground font-mono text-xs break-all">{row.shape}</Td>
                        <Td hide="md" className="font-mono text-xs">{row.dbRole}</Td>
                        <Td align="right" className="text-foreground font-semibold">{row.hits}</Td>
                        <Td align="right" hide="md">{average}</Td>
                        <Td align="right" className="text-foreground">{row.maxMs}</Td>
                        <Td hide="lg" className="text-muted-foreground"><ConsoleDate value={row.lastSeenAt} relative /></Td>
                      </Tr>
                      <DetailsRow colSpan={6} items={items} />
                      </Fragment>
                      );
                    })}
                  </tbody>
                </ConsoleTable>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function FailedJobRow({ job, label, details, onDone }: { job: PlatformFailedJobRow; label: string; details: boolean; onDone: () => Promise<unknown> }) {
  const t = useTranslations('Platform.health');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Notice>(null);
  const errorText = useErrorText();

  async function act(action: 'requeue' | 'dismiss') {
    setBusy(true);
    setMessage(null);
    try {
      await platformApi(`/api/platform/health/jobs/${job.id}/${action}`, { body: { reason: reason.trim() } });
      setMessage({ text: t(action === 'requeue' ? 'failed.requeued' : 'failed.dismissed') });
      await onDone();
    } catch (error) {
      setMessage({ text: errorText(error, REQUEUE_ERRORS, (code) => t(code === 'failed' && action === 'dismiss' ? 'failed.dismissFailed' : `failed.errors.${code}`)),
        error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="flex flex-col gap-3 px-4 py-4 text-sm sm:px-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-foreground font-medium">{label}</span>
        {details && <span className="text-muted-foreground font-mono text-xs">{job.type}</span>}
        {job.accountId && <Link href={`/platform/tenants/${job.accountId}`} className="text-foreground hover:underline">{job.accountName ?? job.accountId}</Link>}
        <span className="text-footnote text-muted-foreground tabular-nums">{t('failed.attempts')} {job.attempts}/{job.maxAttempts}</span>
        <span className="text-footnote text-muted-foreground ml-auto">{t('failed.failedAt')} <ConsoleDate value={job.failedAt} relative /></span>
      </div>
      {job.dismissal && (
        <p className="text-footnote text-muted-foreground" data-testid="job-dismissal">
          {t('failed.dismissedBy', { email: job.dismissal.byEmail })} · <ConsoleDate value={job.dismissal.at} relative /> · {job.dismissal.reason}
        </p>
      )}
      {job.needsReconciliation ? <StatusPill tone="red">{t('failed.reconcile')}</StatusPill> : (
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label={t('failed.reason')} placeholder={t('failed.reason')} maxLength={500} value={reason}
            className="min-w-0 flex-[1_1_16rem] sm:max-w-md" onChange={(e) => setReason(e.target.value)} />
          <Button type="button" variant="outline" disabled={busy || reason.trim().length < 3} onClick={() => void act('requeue')}>
            {t('failed.requeue')}
          </Button>
          {!job.dismissal && (
            <Button type="button" variant="ghost" disabled={busy || reason.trim().length < 3} onClick={() => void act('dismiss')}>
              {t('failed.dismiss')}
            </Button>
          )}
        </div>
      )}
      <NoticeMessage notice={message} />
    </li>
  );
}

export default function PlatformHealthPage() {
  return <PlatformPermissionGate permission="health"><PlatformHealthPageContent /></PlatformPermissionGate>;
}
