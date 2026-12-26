'use client';

// Console: the append-only platform audit trail, newest first, optionally for
// one workspace (?accountId=). Every platform action also wrote a row to that
// workspace's own audit log.

import { Fragment, Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ScrollText, X } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Button, buttonVariants } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { PlatformAuditRow } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';
import {
  ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleTable, DetailsRow, Initials, keyLabel, TableSkeleton, Td, Th, Tr, useDetailValue,
  widestHide, type DetailItem,
} from '../../_components/console-ui';

export default function PlatformAuditPage() {
  return (
    <Suspense>
      <AuditTrail />
    </Suspense>
  );
}

/** A row's detail as key/value pairs (nested objects flattened; values formatted by useDetailValue). */
function detailPairs(detail: Record<string, unknown>): [string, unknown][] {
  const flat = (prefix: string, value: unknown): [string, unknown][] =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => flat(prefix ? `${prefix}.${k}` : k, v))
      : [[prefix, value]];
  return flat('', detail ?? {});
}

function AuditTrail() {
  const t = useTranslations('Platform.audit');
  const accountId = useSearchParams().get('accountId');
  const [rows, setRows] = useState<PlatformAuditRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);

  const load = useCallback(async (after: string | null) => {
    setBusy(true);
    try {
      const params = new URLSearchParams();
      if (accountId) params.set('accountId', accountId);
      if (after) params.set('cursor', after);
      const page = await platformApi<{ entries: PlatformAuditRow[]; nextCursor: string | null }>(`/api/platform/audit?${params}`);
      setRows((prev) => (after && prev ? [...prev, ...page.entries] : page.entries));
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [accountId]);
  useEffect(() => {
    void load(null);
  }, [load]);

  const actionLabel = (action: string) => (t.has(`actions.${action}`) ? t(`actions.${action}`) : keyLabel(action));
  const detailValue = useDetailValue();

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.audit">
      <ConsolePageHeader title={t('title')} description={t('intro')} audited={false}>
        {accountId && (
          <Link href="/platform/audit" className={buttonVariants({ variant: 'secondary', size: 'sm', className: 'min-h-9 gap-1.5' })}>
            <span>{t('filteredTo', { id: rows?.find((r) => r.accountName)?.accountName ?? accountId.slice(0, 8) })}</span>
            <X className="size-3.5" aria-hidden />
            <span className="sr-only">{t('showAll')}</span>
          </Link>
        )}
      </ConsolePageHeader>
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => { setFailed(false); void load(null); }} />}
      {rows === null && !failed && <TableSkeleton columns={5} />}
      {rows !== null && rows.length === 0 && <ConsoleEmpty icon={ScrollText} title={t('empty')} />}
      {rows !== null && rows.length > 0 && (
        <ConsoleTable label={t('title')} testId="platform-audit">
          <thead>
            <tr>
              <Th>{t('columns.action')}</Th>
              <Th hide="2xl">{t('columns.admin')}</Th>
              <Th hide="4xl">{t('columns.workspace')}</Th>
              <Th hide="5xl">{t('columns.reason')}</Th>
              <Th>{t('columns.when')}</Th>
              <Th className="w-12"><span className="sr-only">{t('columns.detail')}</span></Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const open = expanded === row.id;
              const pairs = detailPairs(row.detail);
              const all = Object.fromEntries(pairs);
              const workspace = row.targetAccountId ? (
                <Link href={`/platform/tenants/${row.targetAccountId}`} title={row.targetAccountId}
                  className={cn('text-foreground hover:underline', row.accountName ? 'line-clamp-1 max-w-[14rem]' : 'font-mono text-xs')}>
                  {row.accountName ?? row.targetAccountId.slice(0, 8)}
                </Link>
              ) : <span className="text-muted-foreground">-</span>;
              // Narrow tables hide the workspace column; show it under the row instead (the open detail already has it).
              const details: DetailItem[] = open || !row.targetAccountId ? [] : [[t('columns.workspace'), workspace, '4xl']];
              return (
                <Fragment key={row.id}>
                  <Tr onOpen={() => setExpanded(open ? null : row.id)} className={open ? 'bg-card-2/60' : undefined} joined={widestHide(details)}>
                    <Td className="max-w-[20rem]">
                      <div className="text-foreground truncate font-medium" title={row.action}>{actionLabel(row.action)}</div>
                      <div className="text-muted-foreground truncate text-xs @2xl:hidden">{row.adminEmail}</div>
                    </Td>
                    <Td hide="2xl" className="max-w-[16rem]">
                      <span className="flex min-w-0 items-center gap-2">
                        <Initials email={row.adminEmail} className="size-6 text-[10px]" />
                        <span className="truncate" title={row.adminEmail}>{row.adminEmail}</span>
                      </span>
                    </Td>
                    <Td hide="4xl">{workspace}</Td>
                    <Td hide="5xl" className="text-muted-foreground max-w-[22rem]"><span className="line-clamp-1" title={row.reason ?? undefined}>{row.reason ?? '-'}</span></Td>
                    <Td className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={row.createdAt} time /></Td>
                    <Td className="w-12 pl-0">
                      <Button type="button" variant="ghost" size="icon" aria-expanded={open} aria-label={open ? t('hideDetail') : t('showDetail')}
                        onClick={() => setExpanded(open ? null : row.id)}>
                        <ChevronDown className={cn('size-4 transition-transform duration-150', open && 'rotate-180')} aria-hidden />
                      </Button>
                    </Td>
                  </Tr>
                  <DetailsRow colSpan={6} items={details} />
                  {open && (
                    <tr>
                      <td colSpan={6} className="bg-card-2/60 border-border border-b px-5 py-4">
                        <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                          <div className="min-w-0"><dt className="text-footnote text-muted-foreground">{t('columns.admin')}</dt><dd className="break-all">{row.adminEmail}</dd></div>
                          <div className="min-w-0">
                            <dt className="text-footnote text-muted-foreground">{t('columns.workspace')}</dt>
                            <dd className="break-all">
                              {row.targetAccountId ? (
                                <Link href={`/platform/tenants/${row.targetAccountId}`} className="text-foreground hover:underline">
                                  {row.accountName ?? t('deletedWorkspace')}
                                  <span className="text-muted-foreground block font-mono text-xs">{row.targetAccountId}</span>
                                </Link>
                              ) : '-'}
                            </dd>
                          </div>
                          {row.targetRef && <div className="min-w-0"><dt className="text-footnote text-muted-foreground">{t('target')}</dt><dd className="font-mono text-xs break-all">{row.targetRef}</dd></div>}
                          <div className="min-w-0 sm:col-span-2 lg:col-span-3"><dt className="text-footnote text-muted-foreground">{t('columns.reason')}</dt><dd className="break-words">{row.reason ?? '-'}</dd></div>
                          {pairs.map(([k, v]) => (
                            <div key={k} className="min-w-0">
                              <dt className="text-footnote text-muted-foreground" title={k}>{keyLabel(k)}</dt>
                              <dd className="break-words">{detailValue(k, v, all)}</dd>
                            </div>
                          ))}
                        </dl>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </ConsoleTable>
      )}
      {cursor && (
        <Button type="button" variant="outline" className="self-start" disabled={busy} onClick={() => void load(cursor)}>
          {t('loadMore')}
        </Button>
      )}
    </div>
  );
}
