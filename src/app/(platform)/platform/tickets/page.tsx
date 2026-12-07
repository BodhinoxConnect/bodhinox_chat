'use client';

// Console: Khaga Support customer tickets, read only (plan §13). Headline counts (live from the SOP
// support app, or chat's own projection when it is unreachable), open tickets per workspace, the ticket
// list (key, workspace, status, assignee first name, age) with "Open in Support", and the link's health
// with Retry for a failed event. No assignment, reply or status change here: that is the SOP app's job.

import { Fragment, useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, ExternalLink, Ticket } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import type { PlatformSupportTickets, TicketStatus } from '@/lib/platform/support-tickets';
import { platformApi, usePlatformData, useErrorText } from '../../_components/platform-api';
import { PlatformPermissionGate } from '../../_components/platform-role';
import { TicketCounts } from '../../_components/support-tickets-summary';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, ConsoleTable, DetailsRow, keyLabel,
  NoticeMessage, StatsSkeleton, StatusPill, TableSkeleton, Td, Th, Tr, widestHide, type DetailItem, type Notice, type Tone,
} from '../../_components/console-ui';

const STATUS_TONE: Record<TicketStatus, Tone> = { new: 'blue', open: 'blue', pending: 'amber', on_hold: 'amber', solved: 'green', closed: 'neutral' };

function LinkHealth({ link, onRetried }: { link: PlatformSupportTickets['link']; onRetried: () => void }) {
  const t = useTranslations('Platform.tickets.link');
  const errorText = useErrorText();
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  async function retry(id: string) {
    setBusy(id);
    setNotice(null);
    try {
      await platformApi(`/api/platform/tickets/outbox/${id}/retry`, { body: {} });
      setNotice({ text: t('retried') });
      onRetried();
    } catch (error) {
      setNotice({ text: errorText(error, ['not_found', 'not_failed'], (code) => t(`errors.${code}`)), error: true });
    } finally {
      setBusy(null);
    }
  }

  const state = !link.inbound && !link.outbound ? 'off' : link.failed > 0 ? 'failed' : 'ok';
  return (
    <ConsoleSection title={t('title')} description={t('hint')} testId="support-link-health">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={state === 'ok' ? 'green' : state === 'failed' ? 'red' : 'neutral'}>{t(`state.${state}`)}</StatusPill>
          <span className="text-footnote text-muted-foreground">
            {t('directions', { inbound: link.inbound ? t('on') : t('off'), outbound: link.outbound ? t('on') : t('off') })}
          </span>
        </div>
        <dl className="text-callout grid grid-cols-2 gap-x-6 gap-y-2 sm:grid-cols-4">
          <div><dt className="text-footnote text-muted-foreground">{t('pending')}</dt><dd className="tabular-nums">{link.pending}</dd></div>
          <div><dt className="text-footnote text-muted-foreground">{t('failed')}</dt><dd className="tabular-nums">{link.failed}</dd></div>
          <div><dt className="text-footnote text-muted-foreground">{t('lastDelivered')}</dt><dd><ConsoleDate value={link.lastDeliveredAt} relative /></dd></div>
          <div><dt className="text-footnote text-muted-foreground">{t('lastReceived')}</dt><dd><ConsoleDate value={link.lastReceivedAt} relative /></dd></div>
        </dl>
        {link.failedEvents.length > 0 && (
          <ul className="rounded-group border-border divide-border divide-y border" data-testid="support-link-failed">
            {link.failedEvents.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm">
                <span className="text-foreground font-mono text-xs">{e.kind}</span>
                <Link href={`/platform/tenants/${e.accountId}`} className="text-foreground hover:underline">{e.accountName ?? e.accountId}</Link>
                <span className="text-footnote text-muted-foreground tabular-nums">{t('attempts', { count: e.attempts })}</span>
                {e.lastError && <span className="text-footnote text-muted-foreground font-mono">{e.lastError}</span>}
                <span className="text-footnote text-muted-foreground"><ConsoleDate value={e.createdAt} relative /></span>
                <Button type="button" size="sm" variant="outline" className="ml-auto" disabled={busy !== null} onClick={() => void retry(e.id)}>
                  {t('retry')}
                </Button>
              </li>
            ))}
          </ul>
        )}
        <NoticeMessage notice={notice} />
      </div>
    </ConsoleSection>
  );
}

function PlatformTicketsPageContent() {
  const t = useTranslations('Platform.tickets');
  const { data, error, retry } = usePlatformData<PlatformSupportTickets>('/api/platform/tickets');

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.tickets">
      <ConsolePageHeader title={t('title')} description={t('intro')} />
      {error ? <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} /> : null}
      {!data && !error && (
        <>
          <StatsSkeleton count={4} />
          <TableSkeleton columns={5} rows={4} />
          <CardSkeleton count={1} lines={2} />
        </>
      )}
      {data && (
        <>
          <ConsoleSection title={t('headline')}>
            <TicketCounts data={data} />
          </ConsoleSection>

          <section className="flex flex-col gap-3" aria-labelledby="tickets-list">
            <h2 id="tickets-list" className="text-title-3 text-foreground">{t('list')}</h2>
            {data.tickets.length === 0 ? <ConsoleEmpty icon={Ticket} title={t('empty')} body={t('emptyHelp')} /> : (
              <ConsoleTable label={t('list')} testId="tickets-table">
                <thead>
                  <tr>
                    <Th>{t('columns.key')}</Th>
                    <Th>{t('columns.workspace')}</Th>
                    <Th>{t('columns.status')}</Th>
                    <Th hide="md">{t('columns.assignee')}</Th>
                    <Th hide="lg">{t('columns.age')}</Th>
                    <Th><span className="sr-only">{t('columns.open')}</span></Th>
                  </tr>
                </thead>
                <tbody>
                  {data.tickets.map((row) => {
                    const details: DetailItem[] = [
                      [t('columns.assignee'), row.assigneeName ?? t('unassigned'), 'md'],
                      [t('columns.age'), <ConsoleDate key="a" value={row.openedAt} relative />, 'lg'],
                    ];
                    return (
                      <Fragment key={row.ticketKey}>
                        <Tr joined={widestHide(details)}>
                          <Td className="text-foreground font-mono text-xs font-medium">{row.ticketKey}</Td>
                          <Td><Link href={`/platform/tenants/${row.accountId}`} className="text-foreground hover:underline">{row.accountName}</Link></Td>
                          <Td><StatusPill tone={STATUS_TONE[row.status] ?? 'neutral'}>{t.has(`status.${row.status}`) ? t(`status.${row.status}`) : keyLabel(row.status)}</StatusPill></Td>
                          <Td hide="md" className="text-muted-foreground">{row.assigneeName ?? t('unassigned')}</Td>
                          <Td hide="lg" className="text-muted-foreground"><ConsoleDate value={row.openedAt} relative /></Td>
                          <Td align="right">
                            {data.supportTicketUrl && (
                              <a href={`${data.supportTicketUrl}${encodeURIComponent(row.ticketKey)}`} target="_blank" rel="noopener noreferrer"
                                className="text-primary text-callout inline-flex min-h-11 items-center gap-1 font-medium hover:underline sm:min-h-8">
                                {t('openInSupport')}<ExternalLink className="size-3.5" aria-hidden />
                              </a>
                            )}
                          </Td>
                        </Tr>
                        <DetailsRow colSpan={6} items={details} />
                      </Fragment>
                    );
                  })}
                </tbody>
              </ConsoleTable>
            )}
          </section>

          {data.workspaces.length > 0 && (
            <ConsoleSection title={t('byWorkspace')}>
              <ul className="flex flex-col gap-1" data-testid="tickets-workspaces">
                {data.workspaces.map((w) => (
                  <li key={w.accountId} className="text-callout flex items-center justify-between gap-4 py-1.5">
                    <Link href={`/platform/tenants/${w.accountId}`} className="text-foreground truncate hover:underline">{w.accountName ?? w.accountId}</Link>
                    <span className="text-muted-foreground tabular-nums">
                      {t('workspaceOpen', { count: w.open })}{w.breaching ? ` · ${t('workspaceBreaching', { count: w.breaching })}` : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </ConsoleSection>
          )}

          <LinkHealth link={data.link} onRetried={retry} />
          <p className="text-footnote text-muted-foreground flex items-center gap-2">
            <CheckCircle2 className="size-4" aria-hidden />{t('assignInSupport')}
          </p>
        </>
      )}
    </div>
  );
}

export default function PlatformTicketsPage() {
  return <PlatformPermissionGate permission="support"><PlatformTicketsPageContent /></PlatformPermissionGate>;
}
