'use client';

// Console: Subscribers. Every workspace, newest first, searchable by name, link
// name, owner email or id, filtered by subscription state and plan (the
// overview's counts link here with ?state= or ?plan=). Plan, subscription
// state and dates, lifecycle, members, connected channels, newest member
// sign-in. Stored columns only; no customer content.

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Building2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import type { TenantListRow, TenantPage } from '@/lib/platform/tenants';
import { TENANT_STATE_FILTERS, type PlatformPlanRow } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';

const ALL = 'all';

export default function PlatformTenantsPage() {
  return (
    <Suspense>
      <Subscribers />
    </Suspense>
  );
}

function Subscribers() {
  const t = useTranslations('Platform.tenants');
  const tp = useTranslations('Platform');
  const format = useFormatter();
  const router = useRouter();
  const params = useSearchParams();
  const state = params.get('state') ?? '';
  const plan = params.get('plan') ?? '';
  const query = params.get('search') ?? '';
  const [search, setSearch] = useState(query);
  const [plans, setPlans] = useState<PlatformPlanRow[]>([]);
  const [rows, setRows] = useState<TenantListRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (after: string | null) => {
    setBusy(true);
    setFailed(false);
    try {
      const q = new URLSearchParams();
      if (query) q.set('search', query);
      if (state) q.set('state', state);
      if (plan) q.set('plan', plan);
      if (after) q.set('cursor', after);
      const page = await platformApi<TenantPage>(`/api/platform/tenants?${q}`);
      setRows((prev) => (after && prev ? [...prev, ...page.tenants] : page.tenants));
      setCursor(page.nextCursor);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, [query, state, plan]);
  useEffect(() => {
    void load(null);
  }, [load]);
  useEffect(() => {
    platformApi<{ plans: PlatformPlanRow[] }>('/api/platform/plans').then((c) => setPlans(c.plans), () => setPlans([]));
  }, []);

  /** Filters live in the URL, so the overview can link to them and a reload keeps them. */
  const setFilter = (key: 'state' | 'plan' | 'search', value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    router.replace(`/platform/tenants${next.size ? `?${next}` : ''}`);
  };
  const day = (value: string | null) => (value ? format.dateTime(new Date(value), { dateStyle: 'medium' }) : '-');

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title={t('title')} className="mb-0" />
      <div className="flex flex-wrap items-end gap-2">
        <form
          className="flex min-w-0 flex-1 basis-72 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter('search', search.trim());
          }}
        >
          <Input value={search} maxLength={200} placeholder={t('searchPlaceholder')} onChange={(e) => setSearch(e.target.value)} aria-label={t('searchPlaceholder')} />
          <Button type="submit" variant="outline" disabled={busy}>
            {t('search')}
          </Button>
        </form>
        <Select value={state || ALL} onValueChange={(v) => setFilter('state', !v || v === ALL ? '' : String(v))}>
          <SelectTrigger className="min-h-11 w-48 sm:min-h-9" aria-label={t('stateFilter')}>
            <SelectValue>{(v: string | null) => (!v || v === ALL ? t('allStates') : tp(`states.${v}`))}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t('allStates')}</SelectItem>
            {TENANT_STATE_FILTERS.map((s) => <SelectItem key={s} value={s}>{tp(`states.${s}`)}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={plan || ALL} onValueChange={(v) => setFilter('plan', !v || v === ALL ? '' : String(v))}>
          <SelectTrigger className="min-h-11 w-40 sm:min-h-9" aria-label={t('planFilter')}>
            <SelectValue>{(v: string | null) => (!v || v === ALL ? t('allPlans') : v)}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{t('allPlans')}</SelectItem>
            {plans.map((p) => <SelectItem key={p.id} value={p.id}>{p.name} ({p.id})</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
      {failed && <InlineError message={t('loadFailed')} onRetry={() => void load(null)} />}
      {rows === null && !failed && <PageLoading />}
      {rows !== null && rows.length === 0 && <EmptyState icon={Building2} title={t('empty')} />}
      {rows !== null && rows.length > 0 && (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('columns.workspace')}</TableHead>
                <TableHead>{t('columns.owner')}</TableHead>
                <TableHead>{t('columns.plan')}</TableHead>
                <TableHead>{t('columns.subscription')}</TableHead>
                <TableHead>{t('columns.until')}</TableHead>
                <TableHead>{t('columns.lifecycle')}</TableHead>
                <TableHead className="text-right">{t('columns.members')}</TableHead>
                <TableHead className="text-right">{t('columns.channels')}</TableHead>
                <TableHead>{t('columns.created')}</TableHead>
                <TableHead>{t('columns.lastSignIn')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.accountId}>
                  <TableCell>
                    <Link href={`/platform/tenants/${row.accountId}`} className="font-medium hover:underline">
                      {row.name}
                    </Link>
                    {row.slug && <div className="text-muted-foreground text-xs">/w/{row.slug}</div>}
                  </TableCell>
                  <TableCell>
                    <div>{row.ownerName ?? '-'}</div>
                    <div className="text-muted-foreground text-xs">{row.ownerEmail ?? '-'}</div>
                  </TableCell>
                  <TableCell>
                    {row.planId}
                    {row.planVersion !== null && <span className="text-muted-foreground"> v{row.planVersion}</span>}
                  </TableCell>
                  <TableCell>{tp(`states.${row.subscriptionState}`)}</TableCell>
                  <TableCell className="text-muted-foreground">{day(row.subscriptionState === 'trial' ? row.trialEndsAt : row.currentPeriodEnd)}</TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      <Badge variant={row.lifecycleStatus === 'active' ? 'secondary' : 'destructive'}>{t(`lifecycle.${row.lifecycleStatus}`)}</Badge>
                      {row.blockManual && <Badge variant="destructive">{t('manualBlocked')}</Badge>}
                      {row.purgeDue && <Badge variant="outline">{t('purgeDue')}</Badge>}
                    </div>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{row.memberCount}</TableCell>
                  <TableCell className="text-right tabular-nums" title={t('channelsHint')}>{row.whatsappNumbers} · {row.instagramAccounts}</TableCell>
                  <TableCell className="text-muted-foreground">{day(row.createdAt)}</TableCell>
                  <TableCell className="text-muted-foreground">{day(row.lastSignInAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {cursor && (
        <Button type="button" variant="outline" className="self-start" disabled={busy} onClick={() => void load(cursor)}>
          {t('loadMore')}
        </Button>
      )}
    </div>
  );
}
