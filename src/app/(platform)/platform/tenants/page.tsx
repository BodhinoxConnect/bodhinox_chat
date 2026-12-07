'use client';

// Console: Subscribers, in two views kept in the URL (?view=owners|workspaces). By owner (the
// default): one row per workspace owner that opens to their workspaces (owners-view.tsx). All
// workspaces: every workspace, newest first, searchable by name, link name, owner email or id,
// filtered by subscription state and plan (the overview's counts link here with ?state= or ?plan=,
// which opens this view). Plan, subscription state and dates, lifecycle, members, connected
// channels, newest member sign-in. Stored columns only; no customer content.

import { Fragment, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Building2, Camera, ChevronRight, MessageCircle, Search } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { TenantListRow, TenantPage } from '@/lib/platform/tenants';
import { TENANT_STATE_FILTERS, type PlatformDemo } from '@/types/platform';
import { platformApi } from '../../_components/platform-api';
import { usePlatformCan } from '../../_components/platform-role';
import {
  ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleTable, DetailsRow, Initials, lifecycleTone, PlanBadge, StatusPill,
  StatusMessage, subscriptionLabel, subscriptionStateTone, TableSkeleton, Tag, Td, Th, Tr, usePlanLabel, usePlanNames, widestHide,
  type DetailItem,
} from '../../_components/console-ui';
import { parseStateFilter, parseView, type SubscriberView } from '../../_components/console-model';
import { ExportButton } from './export-button';
import { OwnersView } from './owners-view';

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
  const to = useTranslations('Platform.owners');
  const planLabel = usePlanLabel();
  const format = useFormatter();
  const router = useRouter();
  const params = useSearchParams();
  // An unknown ?state= (an old or mistyped link) is ignored rather than sent.
  const state = parseStateFilter(params.get('state'));
  const plan = params.get('plan') ?? '';
  const query = params.get('search') ?? '';
  // A state or plan link (from the overview) means the workspace list, which is the one they filter.
  const view: SubscriberView = state || plan ? 'workspaces' : parseView(params.get('view'));
  const owners = view === 'owners';
  const [search, setSearch] = useState(query);
  // Plan ids and names only, which every console role may read (the full catalogue needs 'plans').
  const plans = usePlanNames().plans ?? [];
  const [rows, setRows] = useState<TenantListRow[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  // Which load failed: the first page (nothing to show) or "Load more" (keep the rows, retry the same cursor).
  const [failed, setFailed] = useState<'first' | 'more' | null>(null);
  const [busy, setBusy] = useState(false);
  const [demoId, setDemoId] = useState<string | null>(null);
  const canDemo = usePlatformCan('demo');
  // Only the newest request may write: a slower answer for an older filter is dropped.
  const latest = useRef(0);

  const load = useCallback(async (after: string | null) => {
    const request = ++latest.current;
    setBusy(true);
    setFailed(null);
    if (!after) setRows(null);
    try {
      const q = new URLSearchParams();
      if (query) q.set('search', query);
      if (state) q.set('state', state);
      if (plan) q.set('plan', plan);
      if (after) q.set('cursor', after);
      const page = await platformApi<TenantPage>(`/api/platform/tenants?${q}`);
      if (request !== latest.current) return;
      setRows((prev) => (after && prev ? [...prev, ...page.tenants] : page.tenants));
      setCursor(page.nextCursor);
    } catch {
      if (request === latest.current) setFailed(after ? 'more' : 'first');
    } finally {
      if (request === latest.current) setBusy(false);
    }
  }, [query, state, plan]);
  useEffect(() => {
    if (!owners) void load(null);
  }, [load, owners]);
  // Only to tag the demo workspace in the list (roles that may see the Demo page).
  useEffect(() => {
    if (!canDemo) return;
    platformApi<{ demo: PlatformDemo | null }>('/api/platform/demo').then((d) => setDemoId(d.demo?.account_id ?? null), () => setDemoId(null));
  }, [canDemo]);

  /** Filters live in the URL, so the overview can link to them and a reload keeps them. */
  const setFilter = (key: 'state' | 'plan' | 'search' | 'view', value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    // The "being deleted" notice belongs to the visit that ordered the deletion, not to a new filter.
    next.delete('deleted');
    router.replace(`/platform/tenants${next.size ? `?${next}` : ''}`);
  };
  const planName = (id: string) => plans.find((p) => p.id === id)?.name ?? null;
  const filtered = !!(state || plan || query);
  const setView = (next: SubscriberView) => {
    const q = new URLSearchParams();
    if (query) q.set('search', query);
    if (next === 'workspaces') q.set('view', 'workspaces');
    router.replace(`/platform/tenants${q.size ? `?${q}` : ''}`);
  };
  // Set by the workspace page after a deletion was ordered.
  const deleted = params.get('deleted') === '1';

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.tenants">
      <ConsolePageHeader title={t('title')} description={owners ? to('description') : t('description')}
        // The owners view's search reads differently, so it exports every workspace.
        actions={<ExportButton search={owners ? '' : query} state={owners ? '' : state} plan={owners ? '' : plan} />}>
        <SegmentedControl<SubscriberView> aria-label={to('viewLabel')} value={view} onValueChange={setView}
          options={[{ value: 'owners', label: to('viewOwners') }, { value: 'workspaces', label: to('viewWorkspaces') }]} />
      </ConsolePageHeader>
      {deleted && <StatusMessage>{t('deletedNotice')}</StatusMessage>}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center" role="search">
        <form
          className="flex w-full min-w-0 gap-2 sm:w-auto sm:flex-[1_1_20rem]"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter('search', search.trim());
          }}
        >
          <div className="relative min-w-0 flex-1">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" aria-hidden />
            <Input value={search} maxLength={200} placeholder={owners ? to('searchPlaceholder') : t('searchPlaceholder')} onChange={(e) => setSearch(e.target.value)}
              aria-label={owners ? to('searchPlaceholder') : t('searchPlaceholder')} className="min-h-11 pl-9 sm:min-h-9" />
          </div>
          <Button type="submit" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy}>
            {t('search')}
          </Button>
        </form>
        {owners ? <p className="text-footnote text-muted-foreground">{to('filtersNote')}</p> : <div className="flex gap-2">
          <Select value={state || ALL} onValueChange={(v) => setFilter('state', !v || v === ALL ? '' : String(v))}>
            <SelectTrigger className="min-h-11 min-w-0 flex-1 sm:min-h-9 sm:w-52 sm:flex-none" aria-label={t('stateFilter')}>
              <SelectValue>{(v: string | null) => (!v || v === ALL ? t('allStates') : tp(`states.${v}`))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('allStates')}</SelectItem>
              {TENANT_STATE_FILTERS.map((s) => <SelectItem key={s} value={s}>{tp(`states.${s}`)}</SelectItem>)}
            </SelectContent>
          </Select>
          <Select value={plan || ALL} onValueChange={(v) => setFilter('plan', !v || v === ALL ? '' : String(v))}>
            <SelectTrigger className="min-h-11 min-w-0 flex-1 sm:min-h-9 sm:w-40 sm:flex-none" aria-label={t('planFilter')}>
              <SelectValue>{(v: string | null) => (!v || v === ALL ? t('allPlans') : planLabel(v, planName(v)))}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>{t('allPlans')}</SelectItem>
              {plans.map((p) => <SelectItem key={p.id} value={p.id}>{planLabel(p.id, p.name)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>}
        {filtered && (
          <Button type="button" variant="ghost" className="min-h-11 sm:min-h-9"
            onClick={() => { setSearch(''); router.replace(owners ? '/platform/tenants' : '/platform/tenants?view=workspaces'); }}>
            {t('clearFilters')}
          </Button>
        )}
      </div>

      {owners && <OwnersView search={query} />}
      {!owners && failed === 'first' && <ConsoleError message={t('loadFailed')} onRetry={() => void load(null)} />}
      {!owners && rows === null && !failed && <TableSkeleton columns={7} />}
      {!owners && rows !== null && rows.length === 0 && <ConsoleEmpty icon={Building2} title={t('empty')} />}
      {!owners && rows !== null && rows.length > 0 && (
        <ConsoleTable label={t('title')} testId="platform-tenants">
          <thead>
            <tr>
              <Th>{t('columns.workspace')}</Th>
              <Th hide="5xl">{t('columns.owner')}</Th>
              <Th hide="md">{t('columns.plan')}</Th>
              <Th>{t('columns.subscription')}</Th>
              <Th hide="2xl">{t('columns.lifecycle')}</Th>
              <Th hide="4xl" align="right">{t('columns.members')}</Th>
              <Th hide="4xl" align="right">{t('columns.channels')}</Th>
              <Th hide="7xl">{t('columns.created')}</Th>
              <Th hide="7xl">{t('columns.lastSignIn')}</Th>
              <Th className="w-10"><span className="sr-only">{t('open')}</span></Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const href = `/platform/tenants/${row.accountId}`;
              // The hidden columns' values, stacked under the row on a narrow table.
              const details: DetailItem[] = [
                [t('columns.plan'), <PlanBadge key="p" id={row.planId} name={planName(row.planId)} version={row.planVersion} />, 'md'],
                [t('columns.members'), <span key="m" className="tabular-nums">{format.number(row.memberCount)}</span>, '4xl'],
                [t('columns.channels'), t('channelCounts', { whatsapp: row.whatsappNumbers, instagram: row.instagramAccounts }), '4xl'],
                [t('columns.owner'), row.ownerEmail ?? '-', '5xl'],
                [t('columns.lastSignIn'), <ConsoleDate key="l" value={row.lastSignInAt} />, '7xl'],
              ];
              return (
                <Fragment key={row.accountId}>
                <Tr onOpen={() => router.push(href)} testId="platform-tenant-row" joined={widestHide(details)}>
                  <Td>
                    <div className="flex max-w-[10.5rem] min-w-0 items-center gap-2 @md:max-w-[15rem]">
                      <Link href={href} className="text-foreground truncate font-medium hover:underline">{row.name}</Link>
                      {row.accountId === demoId && <Tag tone="primary">{t('demoTag')}</Tag>}
                    </div>
                    {/* The Status column is hidden on a narrow table: a held workspace still says so here. */}
                    {row.lifecycleStatus !== 'active' && (
                      <StatusPill tone={row.deletionOrdered ? 'red' : lifecycleTone(row.lifecycleStatus)} className="my-1 @2xl:hidden">
                        {row.deletionOrdered ? t('deleting') : t(`lifecycle.${row.lifecycleStatus}`)}
                      </StatusPill>
                    )}
                    <div className="text-muted-foreground max-w-[10.5rem] truncate text-xs @md:max-w-[15rem]">{row.slug ? `/w/${row.slug}` : t('noLinkName')}</div>
                  </Td>
                  <Td hide="5xl">
                    <div className="flex max-w-[12rem] min-w-0 items-center gap-2.5">
                      <Initials name={row.ownerName} email={row.ownerEmail} className="size-7 text-[11px]" />
                      <div className="min-w-0">
                        <div className="text-foreground truncate">{row.ownerName ?? '-'}</div>
                        <div className="text-muted-foreground truncate text-xs" title={row.ownerEmail ?? undefined}>{row.ownerEmail ?? '-'}</div>
                      </div>
                    </div>
                  </Td>
                  <Td hide="md"><PlanBadge id={row.planId} name={planName(row.planId)} version={row.planVersion} /></Td>
                  <Td>
                    {(() => {
                      const shown = subscriptionLabel(row.subscriptionState, row.planId);
                      const until = row.subscriptionState === 'trial' ? row.trialEndsAt : row.currentPeriodEnd;
                      return (
                        <>
                          <StatusPill tone={subscriptionStateTone(shown)} title={tp(`states.${shown}`)}>
                            {tp(`statesShort.${shown}`)}
                          </StatusPill>
                          {until && (
                            <div className="text-muted-foreground mt-1 text-xs whitespace-nowrap"
                              title={format.dateTime(new Date(until), { dateStyle: 'full', timeStyle: 'long' })}>
                              {t(row.subscriptionState === 'trial' ? 'trialUntil' : 'until', { date: format.dateTime(new Date(until), { dateStyle: 'medium' }) })}
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </Td>
                  <Td hide="2xl">
                    <div className="flex flex-wrap gap-1">
                      {row.deletionOrdered
                        ? <StatusPill tone="red">{t('deleting')}</StatusPill>
                        : <StatusPill tone={lifecycleTone(row.lifecycleStatus)}>{t(`lifecycle.${row.lifecycleStatus}`)}</StatusPill>}
                      {row.blockManual && <StatusPill tone="red">{t('manualBlocked')}</StatusPill>}
                      {row.purgeDue && !row.deletionOrdered && <StatusPill tone="amber">{t('purgeDue')}</StatusPill>}
                    </div>
                  </Td>
                  <Td hide="4xl" align="right">{row.memberCount}</Td>
                  <Td hide="4xl" align="right" title={t('channelsHint')}>
                    <span className="inline-flex items-center justify-end gap-3 whitespace-nowrap">
                      <span className={row.whatsappNumbers ? 'text-foreground inline-flex items-center gap-1' : 'text-muted-foreground/70 inline-flex items-center gap-1'}>
                        <MessageCircle className="size-3.5" aria-label={t('whatsapp')} />{row.whatsappNumbers}
                      </span>
                      <span className={row.instagramAccounts ? 'text-foreground inline-flex items-center gap-1' : 'text-muted-foreground/70 inline-flex items-center gap-1'}>
                        <Camera className="size-3.5" aria-label={t('instagram')} />{row.instagramAccounts}
                      </span>
                    </span>
                  </Td>
                  <Td hide="7xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={row.createdAt} /></Td>
                  <Td hide="7xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={row.lastSignInAt} /></Td>
                  <Td className="text-muted-foreground w-10 pl-0"><ChevronRight className="size-4" aria-hidden /></Td>
                </Tr>
                <DetailsRow colSpan={10} items={details} />
                </Fragment>
              );
            })}
          </tbody>
        </ConsoleTable>
      )}
      {!owners && failed === 'more' && <ConsoleError message={t('loadMoreFailed')} onRetry={() => void load(cursor)} />}
      {!owners && rows !== null && rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-footnote text-muted-foreground">{t('shown', { count: rows.length })}</p>
          {cursor && (
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy} onClick={() => void load(cursor)}>
              {t('loadMore')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
