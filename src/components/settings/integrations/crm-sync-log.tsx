'use client';

// What was sent to the CRM and how it ended, with "Try again" for what did not arrive (v2.1-d).
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { AreaLink } from '@/components/auth/area-link';
import { useCrmCodeText } from '@/components/inbox/crm-proposals';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { TablePagination } from '@/components/ui/table-pagination';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { authFetch } from '@/lib/auth/client';
import { formatDate } from '@/lib/format/date';
import { CRM_PROVIDER_NAMES, type CrmLogPage, type CrmLogRow, type CrmProvider } from '@/lib/integrations/crm/providers';
import { useCrmErrorText } from './crm-card';

export function CrmSyncLogSheet({ provider, open, onClose }: { provider: CrmProvider; open: boolean; onClose: () => void }) {
  const t = useTranslations('Crm.log');
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent size="lg" className="w-full gap-4 overflow-y-auto p-4">
        <SheetHeader className="p-0 pe-8">
          <SheetTitle>{t('title', { provider: CRM_PROVIDER_NAMES[provider] })}</SheetTitle>
          <SheetDescription>{t('text')}</SheetDescription>
        </SheetHeader>
        {open && <SyncLog provider={provider} />}
      </SheetContent>
    </Sheet>
  );
}

function SyncLog({ provider }: { provider: CrmProvider }) {
  const t = useTranslations('Crm.log');
  const tp = useTranslations('Contacts.page');
  const errorText = useCrmErrorText();
  const [page, setPage] = useState(0);
  const [data, setData] = useState<CrmLogPage | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const res = await authFetch(`/api/integrations/crm/${provider}/log?page=${page}`, { cache: 'no-store' });
      const json = await res.json().catch(() => ({}));
      if (res.ok) setData(json as CrmLogPage);
      else setFailed(errorText(json.code));
    } catch {
      setFailed(errorText(null));
    }
  }, [provider, page, errorText]);
  useEffect(() => { void load(); }, [load]);

  const retry = async (row: CrmLogRow) => {
    setBusy(row.id);
    try {
      const res = await authFetch(`/api/integrations/crm/${provider}/log/${row.id}/retry`, { method: 'POST' });
      if (res.ok) toast.success(t('retried'));
      else toast.error(errorText((await res.json().catch(() => ({}))).code));
      await load();
    } catch {
      toast.error(errorText(null));
    } finally {
      setBusy(null);
    }
  };

  if (failed) return <InlineError message={failed} onRetry={() => void load()} />;
  if (!data) return <PageLoading rows={4} />;
  if (data.total === 0) return <p className="py-6 text-center text-sm text-muted-foreground">{t('empty')}</p>;
  return (
    <>
      <ul className="divide-y divide-separator rounded-group border border-separator bg-grouped-surface">
        {data.items.map((row) => <CrmLogItem key={row.id} row={row} provider={provider} busy={busy !== null} onRetry={() => void retry(row)} />)}
      </ul>
      <TablePagination page={data.page} totalPages={Math.ceil(data.total / data.page_size)} onPageChange={setPage} summary={t('summary', { count: data.total })}
        labels={{ nav: tp('paginationLabel'), previous: tp('previousPage'), next: tp('nextPage'), page: (n) => tp('goToPage', { page: n }) }} />
    </>
  );
}

/** One row. An unclear outcome says so and asks the admin to look in the CRM first. */
export function CrmLogItem({ row, provider, busy, onRetry }: { row: CrmLogRow; provider: CrmProvider; busy: boolean; onRetry: () => void }) {
  const t = useTranslations('Crm');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  const name = CRM_PROVIDER_NAMES[provider];
  const codeText = useCrmCodeText(provider);
  // v3.4-e: a value the AI proposed is never sent again from here; an unclear one is settled under Needs review.
  const review = row.kind === 'ai_update' && row.status === 'unknown';
  const reason = review ? <>{t('proposals.unclear')} <Link href="/settings?tab=needs-review" className="text-primary hover:underline">{t('proposals.openReview')}</Link></>
    : row.status === 'unknown' ? t('log.unknownHint', { provider: name }) : row.code ? codeText(row.code) : null;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3" data-crm-log-status={row.status}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
          {row.contact
            ? <AreaLink className="truncate text-primary hover:underline" href={`/contacts/${encodeURIComponent(row.contact.id)}`}>{row.contact.name || t('log.unnamed')}</AreaLink>
            : <span className="truncate text-muted-foreground">{t('log.deleted')}</span>}
          <Badge variant={row.status === 'done' ? 'secondary' : 'outline'}>{t(`statuses.${row.status}`)}</Badge>
        </div>
        {reason && <p className="mt-0.5 text-xs text-muted-foreground">{reason}</p>}
        <p className="mt-0.5 text-xs text-muted-foreground">
          {t(`kinds.${row.kind}`)} · {formatDate(row.updated_at, { style: 'datetime', locale, timeZone })}
          {row.record_url && <> · <a className="text-primary hover:underline" href={row.record_url} target="_blank" rel="noopener noreferrer">{t('log.open', { provider: name })}</a></>}
        </p>
      </div>
      {row.can_retry && <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={busy} onClick={onRetry}>{t('log.retry')}</Button>}
    </li>
  );
}
