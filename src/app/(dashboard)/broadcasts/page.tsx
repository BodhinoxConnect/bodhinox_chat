'use client';

import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/data/client';
import { Broadcast, BroadcastStatus } from '@/types';
import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { Archive, ChevronLeft, ChevronRight, Plus, Radio, Search } from 'lucide-react';
import {
  CampaignEmpty,
  IconTile,
  SearchField,
  StatusPill,
  BROADCAST_STATUS_TONE as STATUS_TONE,
} from '@/components/broadcasts/campaign-ui';
import { BroadcastActionsMenu, useBroadcastActions } from '@/components/broadcasts/broadcast-actions';
import { CampaignLabelChips, campaignIdsForLabel, organiseEnabled, organiseKnown, useCampaignLabels } from '@/components/broadcasts/campaign-organise';
import { filterByTab } from '@/components/broadcasts/campaign-organise-ui';
import { ChannelDot, broadcastStarted, broadcastWhen, sentPercent, shouldRefreshCounts, statusSignature } from '@/components/broadcasts/broadcast-display';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { MonthlyCostLimit } from '@/components/broadcasts/monthly-cost-limit';
import { NumberHealthBar } from '@/components/broadcasts/number-health-bar';
import { revenueText, useCampaignSales } from '@/components/broadcasts/campaign-sales';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { ApiCampaignDialog } from '@/components/broadcasts/api-campaign-dialog';
import { CombinedReportDialog } from '@/components/broadcasts/combined-report-dialog';
import { campaignFailureTagPublicEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { NewBroadcastMenu } from '@/components/broadcasts/new-broadcast-menu';
import { planAllows, usePlan } from '@/lib/billing/client';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { useCan } from '@/hooks/use-can';
import { GatedButton } from '@/components/ui/gated-button';
import { getBroadcastStatus } from '@/lib/broadcast-status';
import { useTranslations } from 'next-intl';
import { InlineError } from '@/components/ui/inline-error';
import { GroupedList } from '@/components/ui/grouped-list';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { OptionSelect } from '@/components/ui/option-select';

/**
 * Poll cadence while any broadcast is sending. Kept modest so we don't
 * beat on the database — the aggregate trigger in migration 003 keeps
 * counts consistent; we just need to surface the freshest snapshot.
 */
const POLL_INTERVAL_MS = 5_000;
const PAGE_SIZE = 20;
/** 'archived' is no status: it lists the campaigns with archived_at, in any status (v3.1-c, only while that is on). */
type Tab = 'all' | 'archived' | BroadcastStatus;
// The prototype's tabs (All, Draft, Scheduled, Sending, Sent, Paused); the rarer end states
// (Failed, Cancelled) are one status menu beside them, so the row of tabs stays short.
const MAIN_TABS: Tab[] = ['all', 'draft', 'scheduled', 'sending', 'sent', 'paused'];
const MORE_STATUSES: Tab[] = ['failed', 'cancelled'];
const TABS: Tab[] = [...MAIN_TABS, ...MORE_STATUSES];

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex min-w-0 flex-col leading-tight">
      <b className="text-sm font-semibold tabular-nums text-foreground">{value}</b>
      <small className="truncate text-[11px] text-muted-foreground">{label}</small>
    </span>
  );
}

export default function BroadcastsPage() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.page');
  const tc = useTranslations('Campaigns');
  // The page is named after its own tab (Broadcasts), not the section (Campaigns).
  const tSection = useTranslations('Sidebar');
  const { timeZone } = useWorkspaceTime();
  const tStatus = useTranslations('Broadcasts.status');
  const tGate = useTranslations('GatedButton');
  const tn = useTranslations('whatsappNumbers');
  // "Send from" only matters when the workspace has more than one number.
  const { numbers } = useWhatsAppNumbers();
  const showSendFrom = numbers.length > 1;
  const sendFromOf = (b: Broadcast): string => {
    const id = (b as Broadcast & { whatsapp_config_id?: string | null }).whatsapp_config_id;
    const n = id ? numbers.find((x) => x.id === id) : undefined;
    return n ? numberLabel(n, tn) : '—';
  };
  const canCreate = useCan('send-messages');
  const isAdmin = useCan('edit-settings');
  const [broadcasts, setBroadcasts] = useState<Broadcast[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [labelFilter, setLabelFilter] = useState('');
  const [labelsVersion, setLabelsVersion] = useState(0);
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [apiOpen, setApiOpen] = useState(false);
  const showCombined = campaignFailureTagPublicEnabled();
  const [combinedOpen, setCombinedOpen] = useState(false);
  const [counts, setCounts] = useState<Partial<Record<Tab, number>>>({});
  const canApi = planAllows(usePlan(), 'api_campaigns');
  // Each fetch claims a number; only the newest may commit (fast tab/search switching).
  const fetchSeq = useRef(0);
  // The 5-second poll re-reads the tab counts only when a listed status changed or every 30 seconds.
  const countsAt = useRef<number | null>(null);
  const countsSignature = useRef<string | null>(null);

  // Used to kick off polling only while something is actively sending.
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchBroadcasts = useCallback(async (opts?: { poll?: boolean }) => {
    const seq = ++fetchSeq.current;
    try {
      const db = createClient();
      const run = async (organised: boolean) => {
        const labelled = organised && labelFilter ? await campaignIdsForLabel(labelFilter) : null;
        if (labelled && !labelled.length) return { data: [], count: 0, error: null };
        let query = filterByTab(db
          .from('broadcasts')
          .select('*', { count: 'exact' })
          .order('created_at', { ascending: false })
          .range(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE - 1), tab, organised);
        if (labelled) query = query.in('id', labelled);
        const term = search.trim();
        if (term) query = query.ilike('name', `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
        return query;
      };
      // Whether archive and labels are on is asked beside the first read, so with them off that read is all there is.
      const probe = organiseEnabled();
      let organised = organiseKnown() === true;
      let result = await run(organised);
      if (!organised && (await probe)) {
        organised = true;
        result = await run(true);
      }
      const { data, count, error: fetchError } = result;
      if (seq !== fetchSeq.current) return;
      if (fetchError) throw fetchError;
      const last = Math.max(0, Math.ceil((count ?? 0) / PAGE_SIZE) - 1);
      // The list shrank under us (filters, deletes): step back to the last real page.
      if (page > last) { setPage(last); return; }
      setBroadcasts(data ?? []);
      setTotal(count ?? 0);
      setError(null);
      const signature = `${tab}|${statusSignature(data ?? [])}`;
      const refresh = shouldRefreshCounts({
        poll: opts?.poll === true, prevSignature: countsSignature.current, nextSignature: signature, lastAt: countsAt.current, now: Date.now(),
      });
      countsSignature.current = signature;
      if (!refresh) return;
      countsAt.current = Date.now();
      // Per-status counts for the tabs (head-only counts; no rows are read).
      const tallies = await Promise.all((organised ? [...TABS, 'archived' as const] : TABS).map(async (key) => {
        const { count: n } = await filterByTab(db.from('broadcasts').select('id', { count: 'exact', head: true }), key, organised);
        return [key, n ?? 0] as const;
      }));
      if (seq === fetchSeq.current) setCounts(Object.fromEntries(tallies));
    } catch (err) {
      // A plain sentence, never the raw database error.
      if (seq === fetchSeq.current) setError(t('errorLoad'));
    } finally {
      if (seq === fetchSeq.current) setLoading(false);
    }
  }, [page, tab, search, labelFilter, t]);

  useEffect(() => {
    void fetchBroadcasts();
  }, [fetchBroadcasts]);
  const refetch = useCallback(() => {
    setLabelsVersion((n) => n + 1);
    return fetchBroadcasts();
  }, [fetchBroadcasts]);

  // Orders and revenue for the visible page: one request, re-read when the page's campaigns change.
  const ids = useMemo(() => broadcasts.map((b) => b.id), [broadcasts]);
  const sales = useCampaignSales(ids);
  const labels = useCampaignLabels(ids, labelsVersion);
  const totalPages = Math.ceil(total / PAGE_SIZE);
  const actions = useBroadcastActions({ onChanged: refetch });
  const num = (n: number) => n.toLocaleString();
  const moreStatuses: Tab[] = actions.organise ? [...MORE_STATUSES, 'archived'] : MORE_STATUSES;

  const anySending = useMemo(
    () => broadcasts.some((b) => b.status === 'sending'),
    [broadcasts],
  );

  useEffect(() => {
    function startPolling() {
      if (pollTimer.current) return;
      pollTimer.current = setInterval(() => void fetchBroadcasts({ poll: true }), POLL_INTERVAL_MS);
    }
    function stopPolling() {
      if (!pollTimer.current) return;
      clearInterval(pollTimer.current);
      pollTimer.current = null;
    }

    // Pause polling while the tab is hidden — keeps the database quiet when
    // the user is away, and ensures a fresh fetch the moment they
    // refocus so they don't see stale data on return.
    function handleVisibilityChange() {
      if (!anySending) return;
      if (document.visibilityState === 'hidden') {
        stopPolling();
      } else {
        void fetchBroadcasts({ poll: true });
        startPolling();
      }
    }

    if (anySending && document.visibilityState === 'visible') {
      startPolling();
    } else {
      stopPolling();
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [anySending, fetchBroadcasts]);

  if (loading) {
    return <PageLoading />;
  }

  if (error && broadcasts.length === 0) {
    return <InlineError message={t('errorLoad')} onRetry={() => { setLoading(true); void fetchBroadcasts(); }} />;
  }

  // Each row shows its own real sent progress; there is no page-wide bar.
  return (
    <div data-support-area="campaigns.broadcasts" className="space-y-6">
      <PageHeader
        className="mb-0"
        title={tSection('broadcasts')}
        subtitle={tc('blurbs.broadcasts')}
        primaryAction={
          <>
            {showCombined && <Button variant="outline" onClick={() => setCombinedOpen(true)}>{tc('combined.button')}</Button>}
            {canCreate ? (
              <>
                {!canApi && <UpgradeBadge />}
                <NewBroadcastMenu canApi={canApi} onApi={() => setApiOpen(true)} />
              </>
            ) : (
              <GatedButton
                canAct={false}
                gateReason={tGate('reasons.createBroadcasts')}
              >
                <Plus className="h-4 w-4" />
                {t('newBroadcast')}
              </GatedButton>
            )}
          </>
        }
      />

      <MonthlyCostLimit isAdmin={isAdmin} />

      <NumberHealthBar />

      {showCombined && <CombinedReportDialog open={combinedOpen} onOpenChange={setCombinedOpen} />}

      <ApiCampaignDialog open={apiOpen} onOpenChange={setApiOpen} onCreated={(id) => router.push(`/broadcasts/${id}`)} />

      {/* Status filter (segmented, plus a menu for the end states) + name search */}
      <div data-support-area="campaigns.broadcasts.filters" className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <SegmentedControl
            // Six tabs can be wider than a tablet row: shrink and scroll instead of pushing the search off-screen.
            className="min-w-0"
            aria-label={t('tabsLabel')}
            value={tab}
            onValueChange={(key) => { setTab(key); setPage(0); }}
            options={MAIN_TABS.map((key) => ({ value: key, label: key === 'all' ? t('tabAll') : tStatus(key), count: counts[key] }))}
          />
          <OptionSelect
            aria-label={t('moreStatuses')}
            placeholder={t('moreStatuses')}
            value={moreStatuses.includes(tab) ? tab : ''}
            onValueChange={(value) => { setTab((value || 'all') as Tab); setPage(0); }}
            className={`h-9 w-auto shrink-0 ${moreStatuses.includes(tab) ? 'border-primary bg-primary/5 text-foreground' : 'bg-muted text-muted-foreground'}`}
            options={[
              { value: '', label: t('moreStatuses') },
              ...moreStatuses.map((key) => ({
                value: key,
                label: `${key === 'archived' ? tc('organise.archivedTab') : tStatus(key)}${counts[key] != null ? ` (${counts[key]!.toLocaleString()})` : ''}`,
              })),
            ]}
          />
          {actions.organise && (labels.labels.length > 0 || labelFilter) && (
            <OptionSelect
              aria-label={tc('organise.labelsTitle')}
              value={labelFilter}
              onValueChange={(value) => { setLabelFilter(value); setPage(0); }}
              className={`h-9 w-auto max-w-48 shrink-0 ${labelFilter ? 'border-primary bg-primary/5 text-foreground' : 'bg-muted text-muted-foreground'}`}
              options={[
                { value: '', label: tc('organise.allLabels') },
                ...labels.labels.map((label) => ({ value: label.name, label: `${label.name} (${num(label.campaigns)})` })),
                // The chosen label was just taken off its last campaign.
                ...(labelFilter && !labels.labels.some((label) => label.name === labelFilter) ? [{ value: labelFilter, label: labelFilter }] : []),
              ]}
            />
          )}
        </div>
        <SearchField
          ariaLabel={t('searchLabel')}
          value={search}
          onChange={(v) => { setSearch(v); setPage(0); }}
          placeholder={t('searchPlaceholder')}
        />
      </div>

      {error && (
        <p role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-600 dark:text-red-400">{error}</p>
      )}

      {broadcasts.length === 0 && (tab !== 'all' || search.trim() || labelFilter) ? (
        <CampaignEmpty
          icon={Search}
          title={t('noMatches')}
          description={tc('noMatchesHint')}
          action={
            <Button variant="outline" onClick={() => { setTab('all'); setSearch(''); setLabelFilter(''); setPage(0); }}>
              {tc('clearFilters')}
            </Button>
          }
        />
      ) : broadcasts.length === 0 && actions.organise && (counts.archived ?? 0) > 0 ? (
        <CampaignEmpty
          icon={Archive}
          title={tc('organise.allArchived')}
          description={tc('organise.allArchivedHint')}
          action={
            <Button variant="outline" onClick={() => { setTab('archived'); setPage(0); }}>
              {tc('organise.showArchived')}
            </Button>
          }
        />
      ) : broadcasts.length === 0 ? (
        <CampaignEmpty
          icon={Radio}
          title={t('noBroadcastsYet')}
          description={t('createFirst')}
          action={
            <GatedButton
              canAct={canCreate}
              gateReason={tGate('reasons.createBroadcasts')}
              onClick={() => router.push('/broadcasts/new')}
              variant="outline"
            >
              <Plus className="h-4 w-4" />
              {t('newBroadcast')}
            </GatedButton>
          }
        />
      ) : (
        <GroupedList>
        <ul data-support-area="campaigns.broadcasts.list" className="@container" aria-label={t('title')}>
          {broadcasts.map((broadcast) => {
            const status = getBroadcastStatus(broadcast.status);
            const started = broadcastStarted(broadcast.status);
            const pct = sentPercent(broadcast);
            const v = (n: number) => (started ? num(n) : '–');
            const instagram = broadcast.channel === 'instagram';
            return (
              <li
                key={broadcast.id}
                className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-border/70 px-3 py-3 transition-colors duration-150 first:border-t-0 hover:bg-muted/60 sm:px-4 @5xl:flex-nowrap"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('a,button,[role="menu"]')) return;
                  router.push(`/broadcasts/${broadcast.id}`);
                }}
              >
                <div className="order-1 flex min-w-0 flex-[1_1_calc(100%-60px)] items-center gap-3 @5xl:order-none @5xl:flex-[1_1_220px]">
                  <IconTile icon={Radio} />
                  <div className="flex min-w-0 flex-col leading-snug">
                    <Link href={`/broadcasts/${broadcast.id}`} className="truncate rounded-sm font-semibold text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring">
                      {broadcast.name}
                    </Link>
                    <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                      <ChannelDot channel={instagram ? 'instagram' : 'whatsapp'} />
                      <span className="truncate">
                        {instagram ? tc('textMessage') : broadcast.template_name}
                        {' · '}
                        {broadcastWhen(broadcast, tc, timeZone)}
                        {showSendFrom && !instagram ? ` · ${tn('picker.sendFrom')}: ${sendFromOf(broadcast)}` : ''}
                      </span>
                    </span>
                    <CampaignLabelChips labels={labels.by_campaign[broadcast.id]} className="mt-1" />
                  </div>
                </div>
                <span className="order-3 shrink-0 @5xl:order-none @5xl:w-24">
                  <StatusPill tone={STATUS_TONE[broadcast.status] ?? 'neutral'} pulse={status.pulse}>
                    {tStatus(status.label)}
                  </StatusPill>
                </span>
                <div className="order-6 grid flex-[1_1_100%] grid-cols-4 gap-2 sm:grid-cols-7 sm:pl-12 @5xl:order-none @5xl:flex-none @5xl:grid-cols-[repeat(5,64px)_56px_80px] @5xl:pl-0">
                  <Stat label={tc('stats.audience')} value={num(broadcast.total_recipients)} />
                  <Stat label={tc('stats.sent')} value={v(broadcast.sent_count)} />
                  <Stat label={tc('stats.delivered')} value={v(broadcast.delivered_count)} />
                  <Stat label={tc('stats.read')} value={v(broadcast.read_count)} />
                  <Stat label={tc('stats.replied')} value={v(broadcast.replied_count)} />
                  <Stat label={tc('stats.orders')} value={started && sales[broadcast.id] ? num(sales[broadcast.id].orders) : '–'} />
                  <Stat label={tc('stats.revenue')} value={started ? revenueText(sales[broadcast.id], { compact: true }) : '–'} />
                </div>
                <div
                  className="order-4 h-1.5 min-w-12 max-w-60 flex-1 overflow-hidden rounded-full bg-muted @5xl:order-none @5xl:w-20 @5xl:flex-none"
                  role="progressbar"
                  aria-label={tc('sentProgress')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={started ? pct : 0}
                >
                  <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${started ? pct : 0}%` }} />
                </div>
                <span className="order-5 mr-auto w-9 text-xs tabular-nums text-muted-foreground @5xl:order-none @5xl:mr-0 @5xl:text-right">
                  {started ? `${pct}%` : '–'}
                </span>
                <span className="order-2 shrink-0 @5xl:order-none">
                  <BroadcastActionsMenu broadcast={broadcast} actions={actions} />
                </span>
              </li>
            );
          })}
        </ul>
        </GroupedList>
      )}

      {actions.dialogs}

      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            {t('showing', { start: page * PAGE_SIZE + 1, end: Math.min((page + 1) * PAGE_SIZE, total), total })}
          </p>
          <div className="flex items-center gap-1">
            <Button variant="outline" size="icon-sm" aria-label={t('previousPage')} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
              <ChevronLeft className="size-4" />
            </Button>
            <Button variant="outline" size="icon-sm" aria-label={t('nextPage')} disabled={page >= totalPages - 1} onClick={() => setPage((p) => p + 1)}>
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
