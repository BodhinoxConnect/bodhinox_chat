'use client';

import { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { createClient } from '@/lib/data/client';
import { Broadcast, BroadcastStatus } from '@/types';
import { Button } from '@/components/ui/button';
import Link from 'next/link';
import { Archive, CalendarClock, ChartColumn, Check, ChevronLeft, ChevronRight, Pause, PencilLine, Plus, Radio, Search, Send, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import {
  CampaignEmpty,
  PillTabs,
  SearchField,
  PILL_TONES,
  BROADCAST_STATUS_TONE as STATUS_TONE,
} from '@/components/broadcasts/campaign-ui';
import { BroadcastActionsMenu, useBroadcastActions } from '@/components/broadcasts/broadcast-actions';
import { CampaignLabelChips, campaignIdsForLabel, organiseEnabled, organiseKnown, useCampaignLabels } from '@/components/broadcasts/campaign-organise';
import { filterByTab } from '@/components/broadcasts/campaign-organise-ui';
import { ChannelDot, broadcastStarted, broadcastWhen, sentPercent, shouldRefreshCounts, statusSignature } from '@/components/broadcasts/broadcast-display';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { MonthlyCostLimit } from '@/components/broadcasts/monthly-cost-limit';
import { DailyLimits } from '@/components/broadcasts/daily-limits';
import { waitsForNextDay, waitText } from '@/components/broadcasts/daily-limit-ui';
import { NumberHealthBar } from '@/components/broadcasts/number-health-bar';
import { revenueText, useCampaignSales } from '@/components/broadcasts/campaign-sales';
import type { CampaignSales } from '@/lib/broadcasts/attribution';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { ApiCampaignDialog } from '@/components/broadcasts/api-campaign-dialog';
import { CombinedReportDialog } from '@/components/broadcasts/combined-report-dialog';
import { campaignFailureTagPublicEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { NewBroadcastMenu } from '@/components/broadcasts/new-broadcast-menu';
import { planAllows, usePlan } from '@/lib/billing/client';
import { UpgradeBadge } from '@/components/ui/upgrade-badge';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { GatedButton } from '@/components/ui/gated-button';
import { getBroadcastStatus } from '@/lib/broadcast-status';
import { cn } from '@/lib/utils';
import { useTranslations } from 'next-intl';
import { InlineError } from '@/components/ui/inline-error';
import { GroupedList } from '@/components/ui/grouped-list';
import { OptionSelect } from '@/components/ui/option-select';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { storedInstagramContent } from '@/lib/broadcasts/instagram-content-flag';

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
// (Failed, Cancelled) sit under "More" in the same row, so there is one status control.
const MAIN_TABS: Tab[] = ['all', 'draft', 'scheduled', 'sending', 'sent', 'paused'];
const MORE_STATUSES: Tab[] = ['failed', 'cancelled'];
const TABS: Tab[] = [...MAIN_TABS, ...MORE_STATUSES];

// The totals strip reads the campaigns of the last 30 days, or only the newest ones when there are more than one sales request takes
// (MAX_SALES_CAMPAIGNS in lib/broadcasts/attribution, a server module).
const SUMMARY_DAYS = 30;
const SUMMARY_LIMIT = 50;
type RecentCampaign = Pick<Broadcast, 'id' | 'channel' | 'sent_count' | 'delivered_count' | 'read_count' | 'replied_count'>;

/** Each campaign's icon says where it stands; the line under its name says it in words. */
const STATUS_ICON: Record<BroadcastStatus, LucideIcon> = {
  draft: PencilLine,
  scheduled: CalendarClock,
  sending: Send,
  sent: Check,
  paused: Pause,
  failed: TriangleAlert,
  cancelled: X,
};

/** The figures' columns, shared by the list's heading and its rows. */
const FIGURES = 'hidden shrink-0 grid-cols-[72px_88px] gap-4 text-end sm:grid';

/** One total in the panel at the top: a label, a large number and the figure behind it. */
function SummaryFigure({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="min-w-0 bg-grouped-surface px-5 py-4">
      <dt className="truncate text-[13px] font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1 truncate text-[28px] leading-8 font-semibold tracking-tight tabular-nums text-foreground">{value}</dd>
      <dd className="mt-1 truncate text-xs tabular-nums text-muted-foreground">{detail}</dd>
    </div>
  );
}

/** Orders and revenue of several campaigns together; revenue stays one amount per currency. */
function addSales(all: CampaignSales[]): CampaignSales {
  const byCurrency = new Map<string, number>();
  let orders = 0;
  for (const s of all) {
    orders += s.orders;
    for (const r of s.revenue) byCurrency.set(r.currency, (byCurrency.get(r.currency) ?? 0) + r.minor);
  }
  return { orders, revenue: [...byCurrency].map(([currency, minor]) => ({ currency, minor })).sort((a, b) => b.minor - a.minor) };
}

const readRate = (read: number, sent: number) => (sent ? `${Math.round((read / sent) * 100)}%` : '–');

export default function BroadcastsPage() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.page');
  const tc = useTranslations('Campaigns');
  // The page is named after its own tab (Broadcasts), not the section (Campaigns).
  const tSection = useTranslations('Sidebar');
  const tl = useTranslations('Campaigns.dailyLimit');
  const tst = useTranslations('Campaigns.sendTime');
  const { timeZone, formatDate } = useWorkspaceTime();
  const tStatus = useTranslations('Broadcasts.status');
  const tGate = useTranslations('GatedButton');
  const tn = useTranslations('whatsappNumbers');
  // "Send from" only matters when the workspace has more than one number.
  const { numbers } = useWhatsAppNumbers();
  const showSendFrom = numbers.length > 1;
  const tnum = useTranslations('Campaigns.numbers');
  const sendFromOf = (b: Broadcast): string => {
    if (b.number_mode) return tnum('several');
    const id = (b as Broadcast & { whatsapp_config_id?: string | null }).whatsapp_config_id;
    const n = id ? numbers.find((x) => x.id === id) : undefined;
    return n ? numberLabel(n, tn) : '—';
  };
  const canCreateFeature = useFeature('campaigns.send');
  const canCreate = useCan('send-messages') && canCreateFeature;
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
  // The last 30 days at a glance (sent, read rate, replies, revenue), read once when the page opens.
  const [recent, setRecent] = useState<RecentCampaign[] | null>(null);
  // More campaigns than the strip adds up: it then says so instead of "Last 30 days".
  const [recentCut, setRecentCut] = useState(false);
  useEffect(() => {
    let live = true;
    void (async () => {
      const since = new Date(Date.now() - SUMMARY_DAYS * 86_400_000).toISOString();
      const { data } = await createClient().from('broadcasts').select('id,channel,sent_count,delivered_count,read_count,replied_count')
        .gte('created_at', since).order('created_at', { ascending: false }).limit(SUMMARY_LIMIT + 1);
      if (!live) return;
      const rows = (data ?? []) as RecentCampaign[];
      setRecent(rows.slice(0, SUMMARY_LIMIT));
      setRecentCut(rows.length > SUMMARY_LIMIT);
    })().catch(() => { if (live) setRecent([]); });
    return () => { live = false; };
  }, []);
  const recentSales = useCampaignSales(useMemo(() => (recent ?? []).map((b) => b.id), [recent]));
  const summary = useMemo(() => {
    if (!recent?.length) return null;
    const sum = (key: 'sent_count' | 'delivered_count' | 'read_count' | 'replied_count', of = recent) => of.reduce((n, b) => n + (b[key] ?? 0), 0);
    // A rate is a share of the campaigns that can have the result: an SMS is never "read", and only WhatsApp answers are counted.
    const whatsapp = recent.filter((b) => (b.channel ?? 'whatsapp') === 'whatsapp'), readable = recent.filter((b) => b.channel !== 'sms');
    return { sent: sum('sent_count'), delivered: sum('delivered_count'), read: sum('read_count', readable), readable: sum('sent_count', readable),
      replied: whatsapp.length ? sum('replied_count', whatsapp) : null, repliable: sum('sent_count', whatsapp), sales: addSales(Object.values(recentSales)) };
  }, [recent, recentSales]);
  const summaryTitle = recentCut ? tc('summary.newest', { count: SUMMARY_LIMIT }) : tc('summary.title');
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

  const header = (
      <PageHeader
        className="mb-0!"
        titleInBar
        title={tSection('broadcasts')}
        moreActions={showCombined ? [{ label: tc('combined.button'), icon: ChartColumn, onSelect: () => setCombinedOpen(true) }] : []}
        primaryAction={
          <>
            {canCreate ? (
              <>
                {!canApi && <UpgradeBadge />}
                <NewBroadcastMenu canApi={canApi} onApi={() => setApiOpen(true)} numbers={numbers} />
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
      >
        {!loading && summary ? <h2 className="text-[15px] font-semibold text-foreground">{summaryTitle}</h2> : null}
      </PageHeader>
  );

  if (loading) {
    // The page's own shape while it loads: its header, then list rows.
    return (
      // The same boxes as the loaded page: the header is kept, so a menu opened meanwhile stays open.
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">{header}</div>
        <PageLoading />
      </div>
    );
  }

  if (error && broadcasts.length === 0) {
    return <InlineError message={t('errorLoad')} onRetry={() => { setLoading(true); void fetchBroadcasts(); }} />;
  }

  // Each row shows its own real sent progress; there is no page-wide bar.
  return (
    <div data-support-area="campaigns.broadcasts" className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
      {header}

      {summary && (
        <section aria-label={summaryTitle} data-support-area="campaigns.broadcasts.summary">
          {/* One panel; the 1px gaps let the line colour through as hairlines. */}
          <dl className="bg-separator border-separator grid grid-cols-2 gap-px overflow-hidden rounded-group border lg:grid-cols-4">
            <SummaryFigure label={tc('stats.sent')} value={num(summary.sent)} detail={`${tc('stats.delivered')} ${num(summary.delivered)}`} />
            <SummaryFigure label={tc('summary.readRate')} value={readRate(summary.read, summary.readable)} detail={`${tc('stats.read')} ${num(summary.read)}`} />
            <SummaryFigure label={tc('stats.replied')} value={summary.replied === null ? '–' : num(summary.replied)} detail={readRate(summary.replied ?? 0, summary.repliable)} />
            <SummaryFigure label={tc('stats.revenue')} value={revenueText(summary.sales, { compact: true })} detail={`${tc('stats.orders')} ${num(summary.sales.orders)}`} />
          </dl>
        </section>
      )}
      <MonthlyCostLimit isAdmin={isAdmin} />
      <DailyLimits isAdmin={isAdmin} />
      <NumberHealthBar />
      </div>

      {showCombined && <CombinedReportDialog open={combinedOpen} onOpenChange={setCombinedOpen} />}

      <ApiCampaignDialog open={apiOpen} onOpenChange={setApiOpen} onCreated={(id) => router.push(`/broadcasts/${id}`)} />

      {/* One status control (the end states under its "More") + name search */}
      <div data-support-area="campaigns.broadcasts.filters" className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-2">
          <PillTabs
            // Six pills and More can be wider than a tablet row: it scrolls instead of pushing the search off-screen.
            aria-label={t('tabsLabel')}
            value={tab}
            onValueChange={(key) => { setTab(key); setPage(0); }}
            options={MAIN_TABS.map((key) => ({ value: key, label: key === 'all' ? t('tabAll') : tStatus(key), count: counts[key] || undefined }))}
            more={moreStatuses.map((key) => ({ value: key, label: key === 'archived' ? tc('organise.archivedTab') : tStatus(key), count: counts[key] || undefined }))}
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
        {/* The columns are named once, above the rows. */}
        <div aria-hidden className="border-separator text-muted-foreground hidden items-center gap-3 border-b px-4 py-2 text-xs font-medium sm:flex">
          <span className="min-w-0 flex-1 truncate">{t('table.name')}</span>
          <span className={FIGURES}>
            <span className="truncate">{tc('summary.readRate')}</span>
            <span className="truncate">{tc('stats.revenue')}</span>
          </span>
          <span className="w-14 shrink-0" />
        </div>
        <ul data-support-area="campaigns.broadcasts.list" aria-label={t('title')}>
          {broadcasts.map((broadcast) => {
            const status = getBroadcastStatus(broadcast.status);
            const StatusIcon = STATUS_ICON[broadcast.status] ?? Radio;
            const started = broadcastStarted(broadcast.status);
            const pct = sentPercent(broadcast);
            const channel = broadcast.channel ?? 'whatsapp';
            return (
              <li
                key={broadcast.id}
                className="before:bg-separator relative flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors duration-150 before:absolute before:start-16 before:end-0 before:top-0 before:h-px first:before:hidden hover:bg-foreground/[0.04]"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('a,button,[role="menu"]')) return;
                  router.push(`/broadcasts/${broadcast.id}`);
                }}
              >
                <span aria-hidden className={cn('grid size-9 shrink-0 place-items-center rounded-full', PILL_TONES[STATUS_TONE[broadcast.status] ?? 'neutral'])}>
                  <StatusIcon className={cn('size-4', status.pulse && 'animate-pulse motion-reduce:animate-none')} />
                </span>
                <div className="flex min-w-0 flex-1 flex-col leading-snug">
                  <Link href={`/broadcasts/${broadcast.id}`} className="rounded-sm max-sm:line-clamp-2 sm:-my-1 sm:truncate sm:py-1 text-[15px] font-medium text-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring">
                    {broadcast.name}
                  </Link>
                  <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
                    <ChannelDot channel={channel} />
                    <span className="truncate">
                      {broadcastWhen(broadcast, tc, timeZone)}
                      {' · '}
                      {channel === 'sms' ? tc('channels.sms') : channel === 'instagram' ? storedInstagramContent(broadcast.template_variables)?.name ?? tc('textMessage') : broadcast.template_name}
                      {' · '}
                      {tc('summary.people', { count: broadcast.total_recipients })}
                      {showSendFrom && channel === 'whatsapp' ? ` · ${tn('picker.sendFrom')}: ${sendFromOf(broadcast)}` : ''}
                    </span>
                  </span>
                  {broadcast.waiting_until && waitsForNextDay(broadcast) && (
                    <span className="mt-0.5 text-[13px] text-foreground">{waitText(broadcast, broadcast.waiting_until, tl, tst, timeZone, formatDate)}</span>
                  )}
                  <CampaignLabelChips labels={labels.by_campaign[broadcast.id]} className="mt-1" />
                  {(broadcast.status === 'sending' || broadcast.status === 'paused') && (
                    <span className="mt-1.5 flex items-center gap-2">
                      <span
                        className="h-1 w-32 overflow-hidden rounded-full bg-foreground/10"
                        role="progressbar"
                        aria-label={tc('sentProgress')}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                      >
                        <span className="block h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${pct}%` }} />
                      </span>
                      <span className="text-xs tabular-nums text-muted-foreground">{pct}%</span>
                    </span>
                  )}
                </div>
                {/* Nothing sent yet, nothing to show. */}
                <div className={cn(FIGURES, 'text-[15px] tabular-nums text-foreground')}>
                  <span><span className="sr-only">{tc('summary.readRate')} </span>{started ? (channel === 'sms' ? '–' : readRate(broadcast.read_count, broadcast.sent_count)) : ''}</span>
                  <span><span className="sr-only">{tc('stats.revenue')} </span>{started ? revenueText(sales[broadcast.id], { compact: true }) : ''}</span>
                </div>
                <span className="shrink-0">
                  <BroadcastActionsMenu broadcast={broadcast} actions={actions} />
                </span>
                <ChevronRight aria-hidden className="hidden size-4 shrink-0 text-muted-foreground/60 sm:block rtl:-scale-x-100" />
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
