'use client';

// Subscribers › By owner: one row per workspace owner (name, email, workspace count, last sign-in),
// newest sign-up first, from GET /api/platform/owners (search covers owner name and email and
// workspace name and link name). An owner with one workspace shows it inline; with several, the row
// opens to list them. "Load more" follows the cursor.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { PlatformOwnerRow } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';
import { ConsoleDate, ConsoleEmpty, ConsoleError, Initials, TableSkeleton } from '../../_components/console-ui';
import { ownerStartsOpen } from '../../_components/console-model';
import { OwnerIconLegend, OwnerWorkspaces } from '../../_components/owner-workspaces';

export function OwnersView({ search }: { search: string }) {
  const t = useTranslations('Platform.owners');
  const [rows, setRows] = useState<PlatformOwnerRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (after: string | null) => {
    setBusy(true);
    setFailed(false);
    try {
      const q = new URLSearchParams();
      if (search) q.set('search', search);
      if (after) q.set('cursor', after);
      const page = await platformApi<{ owners: PlatformOwnerRow[]; nextCursor: string | null }>(`/api/platform/owners?${q}`);
      setRows((prev) => (after && prev ? [...prev, ...page.owners] : page.owners));
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [search]);
  useEffect(() => {
    void load(null);
  }, [load]);

  if (failed && rows === null) return <ConsoleError message={t('loadFailed')} onRetry={() => void load(null)} />;
  if (rows === null) return <TableSkeleton columns={4} />;
  if (rows.length === 0) return <ConsoleEmpty icon={Users} title={t('empty')} />;
  return (
    <>
      <OwnerIconLegend />
      <ul className="rounded-group border-border bg-card divide-border divide-y border" data-testid="platform-owners" aria-label={t('listLabel')}>
        {rows.map((owner) => <OwnerItem key={owner.userId} owner={owner} />)}
      </ul>
      {failed && <ConsoleError message={t('loadFailed')} onRetry={() => void load(cursor)} />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-footnote text-muted-foreground">{t('shown', { count: rows.length })}</p>
        {cursor && (
          <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={() => void load(cursor)}>
            {t('loadMore')}
          </Button>
        )}
      </div>
    </>
  );
}

export function OwnerItem({ owner }: { owner: PlatformOwnerRow }) {
  const t = useTranslations('Platform.owners');
  const inline = ownerStartsOpen(owner);
  const [open, setOpen] = useState(inline);
  const listId = `owner-${owner.userId}-workspaces`;
  const name = owner.name ?? owner.email ?? t('noName');
  return (
    <li data-testid="platform-owner-row" className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5">
        <div className="flex min-w-0 flex-[1_1_16rem] items-center gap-3">
          <Initials name={owner.name} email={owner.email} />
          <div className="min-w-0">
            <Link href={`/platform/owners/${owner.userId}`} className="text-foreground block truncate font-medium hover:underline">{name}</Link>
            <div className="text-muted-foreground truncate text-xs" title={owner.email ?? undefined}>{owner.email ?? '-'}</div>
          </div>
        </div>
        <div className="text-footnote text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>{t('lastSignIn')}: {owner.lastSignInAt ? <ConsoleDate value={owner.lastSignInAt} /> : t('never')}</span>
          {inline ? (
            <span className="tabular-nums">{t('workspaces', { count: owner.workspaceCount })}</span>
          ) : (
            <Button type="button" variant="ghost" size="sm" aria-expanded={open} aria-controls={listId} className="min-h-11 sm:min-h-8"
              onClick={() => setOpen((v) => !v)}>
              <span className="tabular-nums">{t('workspaces', { count: owner.workspaceCount })}</span>
              <ChevronDown className={cn('size-4 transition-transform duration-150', open && 'rotate-180')} aria-hidden />
            </Button>
          )}
        </div>
      </div>
      {open && owner.workspaces.length > 0 && (
        <div className="bg-card-2/60 border-border border-t px-5 py-3 sm:pl-16">
          <OwnerWorkspaces id={listId} workspaces={owner.workspaces} />
        </div>
      )}
    </li>
  );
}
