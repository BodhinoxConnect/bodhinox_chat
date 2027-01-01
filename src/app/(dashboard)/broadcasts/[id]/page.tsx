'use client';
import { authFetch } from "@/lib/auth/client";
import { NUMBER_NOT_ALLOWED } from '@/lib/auth/errors';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { createClient } from '@/lib/data/client';
import { Broadcast, BroadcastRecipient, RecipientStatus } from '@/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  ChevronLeft,
  Loader2,
  Download,
  Radio,
  PlayCircle,
  RotateCcw,
  MousePointerClick,
  HelpCircle,
  ShoppingBag,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  getBroadcastStatus,
  getRecipientStatus,
} from '@/lib/broadcast-status';
import { useTranslations } from 'next-intl';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { useSendGuard } from '@/hooks/use-send-guard';
import { numberLabel, useWhatsAppNumbers } from '@/components/settings/numbers/use-whatsapp-numbers';
import { numberLeftOut, resumeToast } from '@/components/broadcasts/resume-toast';
import { ButtonClicksCard } from '@/components/broadcasts/button-clicks-card';
import { BackupSmsLine } from '@/components/broadcasts/backup-sms';
import { CampaignCostCard } from '@/components/broadcasts/campaign-cost';
import { CampaignReportCard } from '@/components/broadcasts/campaign-report-card';
import { CampaignSpendCard } from '@/components/broadcasts/campaign-spend';
import { BROADCAST_STATUS_TONE as STATUS_TONE, SearchField, StatusPill } from '@/components/broadcasts/campaign-ui';
import { BroadcastActionsMenu, primaryAction, useBroadcastActions, useRefusalText } from '@/components/broadcasts/broadcast-actions';
import { fetchSentTemplates } from '@/lib/whatsapp/sent-templates-client';
import { CampaignLabelChips, useCampaignLabels } from '@/components/broadcasts/campaign-organise';
import { CampaignPaymentsCard } from '@/components/broadcasts/campaign-payments';
import { CampaignOrdersDialog } from '@/components/broadcasts/campaign-orders-dialog';
import { BroadcastMessageCard } from '@/components/broadcasts/broadcast-message-card';
import { ChannelDot, FailedTagNote, broadcastStarted, campaignFunnel, pauseReasonKey } from '@/components/broadcasts/broadcast-display';
import { formatClock } from '@/lib/notifications/quiet-hours';
import { canGoOnNow, waitsForNextDay, waitText } from '@/components/broadcasts/daily-limit-ui';
import { CampaignNumbersCard } from '@/components/broadcasts/campaign-numbers-card';
import { AbResultsCard, useAbResults } from '@/components/broadcasts/ab-results-card';
import { revenueText, useCampaignSales } from '@/components/broadcasts/campaign-sales';
import { campaignFailureTagPublicEnabled } from '@/lib/broadcasts/failure-tag-flag';
import { cn } from '@/lib/utils';
import { planAllows, usePlan } from '@/lib/billing/client';
import { FINAL_RECIPIENT_CODES } from '@/lib/whatsapp/send-refusal-codes';
import { recipientFailure } from '@/lib/broadcasts/recipient-failure';
import { csvText } from '@/lib/audience/csv-cell';
import { heldByMeta } from '@/lib/broadcasts/campaign-client';
import { RescheduleRow } from '@/components/broadcasts/reschedule-row';
import { smsPauseKey, smsRecipientReason } from '@/components/broadcasts/sms/sms-client';

// Chip order follows the prototype: furthest along first.
const RECIPIENT_STATUSES: readonly RecipientStatus[] = [
  'replied',
  'read',
  'delivered',
  'sent',
  'failed',
  'pending',
  // Held back by an A/B test until a version wins (v1.4-m).
  'held',
  // "Cancel remaining" (batch 7): never sent.
  'cancelled',
];
const RECIPIENT_PAGE = 12;

/** A recipient Meta did not confirm (GET /api/whatsapp/broadcast/[id]/reconcile). */
interface UncertainRecipient {
  id: string;
  contact_name: string | null;
  contact_phone: string | null;
}

function downloadBlob(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function BroadcastDetailPage() {
  const params = useParams();
  const router = useRouter();
  const t = useTranslations('Broadcasts.detail');
  const tc = useTranslations('Campaigns');
  const tSection = useTranslations('Sidebar');
  const tStatus = useTranslations('Broadcasts.status');
  const tn = useTranslations('whatsappNumbers');
  const tReason = useTranslations('FailureReasons.reasons');
  const tl = useTranslations('Campaigns.dailyLimit');
  const tst = useTranslations('Campaigns.sendTime');
  const { formatDate, timeZone } = useWorkspaceTime();
  const tSms = useTranslations('Campaigns.sms');
  const tSmsReason = useTranslations('Sms.reasons');
  // A failure with a Meta code (or an unclear outcome) reads from the failure catalogue; our own skip reasons keep their stored text.
  // `full` adds Meta's own text, for the CSV and the cell's tooltip.
  const recipientReason = (r: BroadcastRecipient, full = false): string | null => {
    const smsReason = broadcast?.channel === 'sms' ? smsRecipientReason(r.error_message) : null;
    if (smsReason) return tSmsReason(smsReason);
    const failure = recipientFailure(r);
    if (!failure || 'text' in failure) return failure?.text ?? null;
    const text = `${tReason(`${failure.reason.id}.title`)}. ${tReason(`${failure.reason.id}.advice`)}`;
    const coded = failure.code === null ? text : `${text} (${failure.code})`;
    return full && failure.metaText ? `${coded}: ${failure.metaText}` : coded;
  };
  const canOpenOrders = useCan('send-messages');
  const canSend = useFeature('campaigns.send') && canOpenOrders;
  const plan = usePlan();
  // Reconciling uncertain sends is an admin action (the route checks it too).
  const canReconcile = useCan('edit-settings');
  // "Send from" only matters when the workspace has more than one number.
  const { numbers } = useWhatsAppNumbers();
  const tnum = useTranslations('Campaigns.numbers');
  const refusalText = useRefusalText();
  // Set after mount so the server render and the first client render match.
  const [origin, setOrigin] = useState('');
  useEffect(() => setOrigin(window.location.origin), []);
  const broadcastId = params.id as string;

  const [broadcast, setBroadcast] = useState<Broadcast | null>(null);
  const [recipients, setRecipients] = useState<BroadcastRecipient[]>([]);
  // The name of the tag failed contacts get (v1.3-p); null hides the line.
  const [failedTagName, setFailedTagName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // 'heldByMeta' is no status: these people are "sent", and Meta still holds their message (backlog 70 b).
  const [statusFilter, setStatusFilter] = useState<RecipientStatus | 'all' | 'heldByMeta'>(
    'all',
  );
  const [recipientQuery, setRecipientQuery] = useState('');
  const [recipientPage, setRecipientPage] = useState(0);
  const [statusCounts, setStatusCounts] = useState<Partial<Record<RecipientStatus, number>>>({});
  const [resumingScope, setResumingScope] = useState<
    'pending' | 'failed' | null
  >(null);
  // Exact counts: the table below loads at most the newest 1,000 recipients.
  const [pendingCount, setPendingCount] = useState(0);
  const [retryableCount, setRetryableCount] = useState(0);
  // Sends Meta never confirmed: left out of "Retry failed" until staff mark them.
  const [uncertainTotal, setUncertainTotal] = useState(0);
  // They could not be read now, so the retry count may hold some of them; the server leaves them out all the same.
  const [uncertainUnread, setUncertainUnread] = useState(false);
  const [uncertain, setUncertain] = useState<UncertainRecipient[]>([]);
  // Recipients Meta rate-limited at least once, and how many were sent on a later automatic pass.
  const [autoRetry, setAutoRetry] = useState<{ retried: number; recovered: number }>({ retried: 0, recovered: 0 });
  // CAMPAIGN_REPORTS_ENABLED, learned from the same call (backlog 312).
  const [reports, setReports] = useState(false);
  // Messages Meta holds to check the reactions; none with the switch off.
  const [metaHeld, setMetaHeld] = useState<{ count: number; since: string | null }>({ count: 0, since: null });
  const [selectedUncertain, setSelectedUncertain] = useState<Set<string>>(new Set());
  // ie-a: marketing sends wait for the workspace's quiet hours to end.
  const sendGuard = useSendGuard();
  const [marketing, setMarketing] = useState(false);
  const confirm = useConfirm();
  const [reconciling, setReconciling] = useState(false);
  const [newTime, setNewTime] = useState('');
  const [scheduleBusy, setScheduleBusy] = useState(false);

  const fetchData = useCallback(async () => {
    try {
      const db = createClient();

      const { data: bc, error: bcError } = await db
        .from('broadcasts')
        .select('*')
        .eq('id', broadcastId)
        .single();

      if (bcError) throw bcError;
      setBroadcast(bc);
      if (campaignFailureTagPublicEnabled() && bc?.failed_tag_id) {
        // An extra: a failed read leaves the line out.
        const { data: tag } = await db.from('tags').select('id,name').eq('id', bc.failed_tag_id).maybeSingle();
        setFailedTagName(tag?.name ?? null);
      }

      const { data: recs, error: recsError } = await db
        .from('broadcast_recipients')
        .select('*, contact:contacts(*)')
        .eq('broadcast_id', broadcastId)
        .order('created_at', { ascending: false });

      if (recsError) throw recsError;
      setRecipients(recs ?? []);

      const countStatus = async (status: RecipientStatus) => {
        const { count, error: countError } = await db
          .from('broadcast_recipients')
          .select('id', { count: 'exact', head: true })
          .eq('broadcast_id', broadcastId)
          .eq('status', status);
        if (countError) throw countError;
        return count ?? 0;
      };
      // Uncertain rows are failed but not retryable; the endpoint also counts rows
      // flagged before the column existed. Without access the list is simply empty.
      let uncertainCount = 0;
      const unc = await authFetch(`/api/whatsapp/broadcast/${broadcastId}/reconcile`).catch(() => null);
      if (unc?.ok) {
        const body = (await unc.json().catch(() => null)) as { total?: number; recipients?: UncertainRecipient[] } | null;
        uncertainCount = body?.total ?? 0;
        setUncertain(body?.recipients ?? []);
      } else {
        setUncertain([]);
      }
      setUncertainTotal(uncertainCount);
      setUncertainUnread(!unc?.ok);
      // An extra: a failed read leaves the line out rather than failing the page.
      const retries = await authFetch(`/api/broadcasts/${broadcastId}/retries`).catch(() => null);
      const retryBody = retries?.ok ? ((await retries.json().catch(() => null)) as { retried?: number; recovered?: number; reports?: true } | null) : null;
      if (retryBody) setReports(retryBody.reports === true);
      setAutoRetry({ retried: retryBody?.retried ?? 0, recovered: retryBody?.recovered ?? 0 });
      setMetaHeld(await heldByMeta(broadcastId));
      setSelectedUncertain(new Set());
      // Exact per-status counts for the recipient chips (the table loads at most 1,000 rows).
      const tallies = Object.fromEntries(await Promise.all(RECIPIENT_STATUSES.map(async (s) => [s, await countStatus(s)] as const))) as Record<RecipientStatus, number>;
      setStatusCounts(tallies);
      setPendingCount(tallies.pending);
      // Meta's final refusals for a person (marketing limit, cannot receive) are never retried either.
      const finalFailed = await db
        .from('broadcast_recipients')
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', broadcastId)
        .eq('status', 'failed')
        .in('error_code', [...FINAL_RECIPIENT_CODES]);
      if (finalFailed.error) throw finalFailed.error;
      setRetryableCount(Math.max(0, tallies.failed - uncertainCount - (finalFailed.count ?? 0)));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('notFound'));
    } finally {
      setLoading(false);
    }
  }, [broadcastId, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Only a marketing template waits, so the template's category is read while quiet hours are switched on.
  const guardedTemplate = sendGuard?.settings.quiet_hours_enabled && broadcast?.status === 'sending' && (broadcast.channel ?? 'whatsapp') === 'whatsapp' ? broadcast.template_name : null;
  useEffect(() => {
    if (!guardedTemplate) return;
    let live = true;
    void fetchSentTemplates({ broadcast: broadcastId }, [guardedTemplate]).catch(() => [])
      .then((rows) => { if (live) setMarketing(String(rows[0]?.category ?? '').toUpperCase() === 'MARKETING'); });
    return () => { live = false; };
  }, [guardedTemplate, broadcastId]);

  const filteredRecipients = useMemo(() => {
    const q = recipientQuery.trim().toLowerCase();
    return recipients.filter((r) => (statusFilter === 'all' || (statusFilter === 'heldByMeta' ? !!r.held_at : r.status === statusFilter)) &&
      (!q || (r.contact?.name ?? '').toLowerCase().includes(q) || (r.contact?.phone ?? '').toLowerCase().includes(q)));
  }, [recipients, statusFilter, recipientQuery]);
  const recipientPages = Math.max(1, Math.ceil(filteredRecipients.length / RECIPIENT_PAGE));
  const currentRecipientPage = Math.min(recipientPage, recipientPages - 1);
  const pagedRecipients = filteredRecipients.slice(currentRecipientPage * RECIPIENT_PAGE, (currentRecipientPage + 1) * RECIPIENT_PAGE);
  // Results per version, for an A/B campaign only (v1.4-l).
  const ab = useAbResults(broadcastId, broadcast);
  const tAb = useTranslations('Campaigns.abTest');
  const versionLabel = (r: BroadcastRecipient) => ab?.versions.find((v) => v.id === r.variant_id)?.label ?? '';
  const [labelsVersion, setLabelsVersion] = useState(0);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const changed = useCallback(() => {
    setLabelsVersion((n) => n + 1);
    return fetchData();
  }, [fetchData]);
  const actions = useBroadcastActions({ onChanged: changed, afterDelete: () => router.push('/broadcasts') });

  const channel = broadcast?.channel ?? 'whatsapp';
  const sms = channel === 'sms';

  function handleExport() {
    if (!broadcast) return;
    const header = [
      t('table.contact'),
      t('table.phone'),
      t('table.status'),
      t('table.sent'),
      t('table.delivered'),
      ...(sms ? [] : [t('table.read')]),
      t('table.error'),
      ...(ab ? [tAb('version')] : []),
    ];
    const rows = recipients.map((r) => [
      r.contact?.name ?? '',
      r.contact?.phone ?? '',
      r.status,
      r.sent_at ?? '',
      r.delivered_at ?? '',
      ...(sms ? [] : [r.read_at ?? '']),
      recipientReason(r, true) ?? '',
      ...(ab ? [versionLabel(r)] : []),
    ]);
    const csv = csvText([header, ...rows]);
    const safeName = broadcast.name.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase();
    downloadBlob(`broadcast-${safeName}-${broadcastId.slice(0, 8)}.csv`, csv);
  }

  /**
   * Queue a worker pass for the pending recipients (Resume) or the failed
   * ones (Retry failed). The route answers with the recipients this request
   * covers; uncertain sends are never part of it.
   */
  async function handleResume(scope: 'pending' | 'failed') {
    setResumingScope(scope);
    try {
      const res = await authFetch(`/api/whatsapp/broadcast/${broadcastId}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope }),
      });
      const payload = await res.json().catch(() => ({}));

      if (!res.ok) {
        toast.error(
          t('toastResumeFailed', {
            error: refusalText(payload?.code) ?? (payload?.error || `HTTP ${res.status}`),
          }),
        );
        return;
      }

      const left = numberLeftOut(payload);
      toast.success([sms && payload.resuming ? tSms('toastQueued') : t(...resumeToast(payload)), ...(left ? [tnum(...left)] : [])].join(' '));
      // The worker sends after the 202, so the counts here are a
      // snapshot; reload to pick up the first of it.
      await fetchData();
    } catch (err) {
      toast.error(
        t('toastResumeFailed', {
          error: err instanceof Error ? err.message : t('unknownError'),
        }),
      );
    } finally {
      setResumingScope(null);
    }
  }

  /** Record what Meta did with the selected uncertain sends, after staff checked. */
  async function handleReconcile(resolution: 'sent' | 'not_sent') {
    setReconciling(true);
    try {
      const res = await authFetch(`/api/whatsapp/broadcast/${broadcastId}/reconcile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution, recipientIds: [...selectedUncertain] }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(t('toastReconcileFailed', { error: payload?.error || `HTTP ${res.status}` }));
        return;
      }
      toast.success(t('toastReconciled', { count: payload.resolved ?? 0 }));
      await fetchData();
    } catch (err) {
      toast.error(t('toastReconcileFailed', { error: err instanceof Error ? err.message : t('unknownError') }));
    } finally {
      setReconciling(false);
    }
  }

  function toggleUncertain(id: string) {
    setSelectedUncertain((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function changeSchedule(method: 'PATCH' | 'DELETE', scheduledAt?: string) {
    setScheduleBusy(true);
    try {
      const res = await authFetch(`/api/broadcasts/${broadcastId}/schedule`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(method === 'PATCH' ? { body: JSON.stringify({ scheduledAt }) } : {}),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.code === NUMBER_NOT_ALLOWED ? tc('actions.errors.number_not_allowed') : payload.error || t('scheduleFailed'));
        return;
      }
      toast.success(method === 'PATCH' ? t('rescheduled') : t('cancelledToast'));
      setNewTime('');
      await fetchData();
    } catch {
      toast.error(t('scheduleFailed'));
    } finally {
      setScheduleBusy(false);
    }
  }

  const salesIds = useMemo(() => [broadcastId], [broadcastId]);
  const sales = useCampaignSales(salesIds)[broadcastId];
  const labels = useCampaignLabels(salesIds, labelsVersion).by_campaign[broadcastId];

  if (loading) {
    return <PageLoading />;
  }

  if (error || !broadcast) {
    return (
      <EmptyState
        icon={Radio}
        title={error ?? t('notFound')}
        action={
          <Button variant="outline" onClick={() => router.push('/broadcasts')}>
            {t('backToBroadcasts')}
          </Button>
        }
      />
    );
  }

  const status = getBroadcastStatus(broadcast.status);
  const linkTags = [['utm_source', broadcast.utm_source], ['utm_medium', broadcast.utm_medium], ['utm_campaign', broadcast.utm_campaign]]
    .flatMap(([key, value]) => (value ? [`${key}=${value}`] : [])).join(', ');
  const lead = primaryAction(broadcast, actions.canSend);

  const notStarted = broadcast.status === 'scheduled' || broadcast.status === 'cancelled' || broadcast.status === 'draft';
  // A campaign whose tab went away sits in 'sending' with recipients
  // still pending and nothing left to move them. Name that state rather
  // than leaving a permanently pulsing "sending" badge.
  // One that waits for the next day (backlog 79) is not stalled: it goes on by itself.
  const waitsUntil = waitsForNextDay(broadcast) ? broadcast.waiting_until : null;
  const isStalled = broadcast.status === 'sending' && pendingCount > 0 && !waitsUntil;
  // People wait by their own number's time zone, so the hint names no time and also follows the stalled text by day.
  const mayWaitForQuietHours = isStalled && marketing && sendGuard?.settings.quiet_hours_enabled === true;
  const waitsForQuietHours = isStalled && marketing && sendGuard?.quiet_now === true;
  // Held back people are not sent to yet either (v1.4-m); they wait on purpose, so they never read as stalled.
  const unsentCount = pendingCount + (statusCounts.held ?? 0);
  const isPaused = broadcast.status === 'paused';
  // The worker holds a campaign the plan no longer covers (broadcastDispatchable): say so instead of "stalled".
  // Before anything is sent there is nothing to count: no row of zeros.
  const showFigures = broadcastStarted(broadcast.status) || broadcast.sent_count > 0;
  const heldForPlan = !planAllows(plan, 'broadcasts')
    && ((broadcast.status === 'sending' && unsentCount > 0) || broadcast.status === 'scheduled');

  return (
    <div data-support-area="campaigns.broadcast-detail" className="flex flex-col gap-6">
      {/* Header */}
      <div data-support-area="campaigns.broadcast-detail.header">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => router.push('/broadcasts')}
          aria-label={t('backToBroadcasts')}
          className="-ms-2 mb-2 gap-0.5 ps-1 text-[13px] text-primary max-lg:hidden"
        >
          <ChevronLeft className="size-4 rtl:-scale-x-100" />
          {tSection('broadcasts')}
        </Button>
        {/* Lead action by status and the More menu (Campaigns redesign; Duplicate is in the menu). Delete is in
            the menu behind a confirmation; a sending campaign must be paused before it can be deleted. */}
        <PageHeader
          className="mb-0"
          title={broadcast.name}
          subtitle={
            <div className="flex flex-col gap-1.5">
              <span className={broadcast.send_route === 'marketing_api' || (actions.organise && broadcast.archived_at) ? 'flex flex-wrap items-center gap-2' : undefined}>
                <StatusPill tone={STATUS_TONE[broadcast.status] ?? 'neutral'} pulse={status.pulse}>
                  {tStatus(status.label)}
                </StatusPill>
                {broadcast.send_route === 'marketing_api' && (
                  <Badge variant="outline" title={t('optimisedDeliveryHint')}>{t('optimisedDelivery')}</Badge>
                )}
                {actions.organise && broadcast.archived_at && <StatusPill>{tc('organise.archivedPill')}</StatusPill>}
              </span>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <ChannelDot channel={channel} />
                  {tc(`channels.${channel}`)}
                </span>
                <span aria-hidden className="max-sm:hidden">·</span>
                {channel === 'whatsapp' && (
                  <>
                    <span>{t('template', { name: broadcast.template_name })}</span>
                    <span aria-hidden className="max-sm:hidden">·</span>
                  </>
                )}
                {channel === 'whatsapp' && numbers.length > 1 && (() => {
                  const id = (broadcast as Broadcast & { whatsapp_config_id?: string | null }).whatsapp_config_id;
                  const n = id ? numbers.find((x) => x.id === id) : undefined;
                  return (
                    <>
                      <span>{tn('picker.sendFrom')}: {broadcast.number_mode ? tnum('several') : n ? numberLabel(n, tn) : '—'}</span>
                      <span aria-hidden className="max-sm:hidden">·</span>
                    </>
                  );
                })()}
                {!showFigures && broadcast.total_recipients > 0 && (
                  <>
                    <span>{tc('summary.people', { count: broadcast.total_recipients })}</span>
                    <span aria-hidden className="max-sm:hidden">·</span>
                  </>
                )}
                <span>
                  {t('createdAt', { date: formatDate(broadcast.created_at, 'day') })}
                </span>
              </div>
              <CampaignLabelChips labels={labels} />
              {failedTagName && <FailedTagNote name={failedTagName} onlyInvalid={broadcast.failed_tag_invalid_only} />}
            </div>
          }
          primaryAction={
            <>
              <BroadcastActionsMenu broadcast={broadcast} actions={actions} inDetail exclude={lead ? [lead] : []} />
              {lead && (() => {
                const Icon = actions.icon(lead);
                return (
                  <Button onClick={() => actions.run(lead, broadcast)} disabled={actions.busy !== null}>
                    {actions.busy === broadcast.id ? <Loader2 className="animate-spin" /> : <Icon />}
                    {actions.label(lead, broadcast)}
                  </Button>
                );
              })()}
            </>
          }
        />
      </div>
      {actions.dialogs}
      {actions.organise && canOpenOrders && <CampaignOrdersDialog campaign={broadcast} open={ordersOpen} onOpenChange={setOrdersOpen} />}

      {/* The report on the left; the message, in its phone, stays in view on the right (below the figures on a phone). */}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_280px] lg:grid-rows-[auto_1fr] xl:gap-x-10">
      <div className="flex min-w-0 flex-col gap-6 empty:hidden">

      {heldForPlan && (
        <div role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
          <p className="font-medium text-foreground">{t('heldPlanTitle')}</p>
          <p className="mt-0.5 text-muted-foreground">{t('heldPlanHint')}</p>
        </div>
      )}

      {/* Scheduled: when it will start, with reschedule and cancel. */}
      {broadcast.status === 'scheduled' && broadcast.scheduled_at && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-primary/10 p-4">
          <p className="text-sm font-medium text-foreground">
            {t('scheduledFor', { when: broadcast.send_time_mode ? formatDate(broadcast.scheduled_at, 'date') : formatDate(broadcast.scheduled_at) })}
            {broadcast.channel === 'instagram' && <span className="mt-0.5 block text-muted-foreground">{tc('wizard.laterRule')}</span>}
            {broadcast.send_time_mode && (
              <span className="mt-0.5 block text-muted-foreground">
                {tst(`confirm.${broadcast.send_time_mode}`, { time: formatClock(broadcast.local_start ?? 0), latest: formatClock(broadcast.local_latest ?? 0) })}
              </span>
            )}
          </p>
          {canSend && <div className="flex flex-wrap items-center gap-2">
            <RescheduleRow value={newTime} onChange={setNewTime} busy={scheduleBusy} dayOnly={!!broadcast.send_time_mode} onReschedule={(at) => void changeSchedule('PATCH', at)} />
            <Button variant="outline" size="sm" disabled={scheduleBusy} onClick={() => changeSchedule('DELETE')}
              className="border-red-500/30 text-red-600 hover:bg-red-500/10 dark:text-red-400">
              {t('cancelSchedule')}
            </Button>
          </div>}
        </div>
      )}

      {autoRetry.retried > 0 && (
        <p data-auto-retry-summary className="text-sm text-muted-foreground">
          {t('autoRetrySummary', { recovered: autoRetry.recovered, retried: autoRetry.retried })}
        </p>
      )}

      {metaHeld.count > 0 && metaHeld.since && (
        <div role="status" data-testid="campaign-held-by-meta" className="rounded-group border border-separator bg-grouped-surface p-4 text-sm">
          <p className="font-medium text-foreground">{t('heldByMetaTitle', { count: metaHeld.count })}</p>
          <p className="mt-0.5 text-muted-foreground">{t('heldByMetaHint', { date: formatDate(metaHeld.since) })}</p>
        </div>
      )}

      {/* Resume / retry (issue #472). Only rendered when there is
          actually something outstanding. */}
      {isPaused && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm">
          <div>
            {/* Paused by the system after a Meta refusal: why, and what to do before resuming. */}
            {sms ? <p className="font-medium text-foreground">{tSms(`pauseReason.${smsPauseKey(broadcast.pause_reason)}`)}</p> : broadcast.pause_reason && (
              <p className="font-medium text-foreground">{t(`pauseReason.${pauseReasonKey(broadcast)}`)}</p>
            )}
            {/* "Resume to keep sending" is wrong while its template is in review, once Meta changed it, once its offer ended, or when it has no products. */}
            {broadcast.pause_reason !== 'awaiting_template' && broadcast.pause_reason !== 'template_changed' && broadcast.pause_reason !== 'offer_ended' && pauseReasonKey(broadcast) !== 'products_missing' && (
              <p className="text-foreground">{tc('pausedHint', { count: unsentCount })}</p>
            )}
          </div>
        </div>
      )}

      {waitsUntil && !heldForPlan && (
        <div role="status" data-testid="campaign-waits" className="flex flex-wrap items-center justify-between gap-3 rounded-group border border-separator bg-grouped-surface p-4">
          <div className="min-w-0 flex-1 basis-56 text-sm">
            <p className="font-medium text-foreground">{waitText(broadcast, waitsUntil, tl, tst, timeZone, formatDate)}</p>
            <p className="mt-0.5 text-muted-foreground">{channel === 'instagram' ? tst('instagramHint') : broadcast.waiting_reason === 'retry' ? tst('retryHint') : canGoOnNow(broadcast) ? tl('waitsHint') : tst('waitsHint')}</p>
          </div>
          {canSend && canGoOnNow(broadcast) && (
            <Button size="sm" onClick={() => actions.run('goOnNow', broadcast)} disabled={actions.busy !== null}>
              {actions.busy === broadcast.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlayCircle className="h-3.5 w-3.5" />}
              {tl('goOnNow')}
            </Button>
          )}
        </div>
      )}

      {canSend && channel === 'whatsapp' && broadcast.kind !== 'api' && (
        <CampaignNumbersCard campaign={broadcast} onMoved={(goOn) => goOn ? handleResume('pending') : fetchData()} />
      )}

      {canSend && !notStarted && !isPaused && !heldForPlan && ((pendingCount > 0 && !waitsUntil) || retryableCount > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-group border border-separator bg-grouped-surface p-4">
          <div className="text-sm">
            <p className="font-medium text-foreground">
              {sms && isStalled ? tSms('waitingTitle') : waitsForQuietHours ? t('quietWaitTitle') : isStalled ? t('resumeStalledTitle') : t('resumeTitle')}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              {sms
                ? tSms(isStalled ? 'waitingHint' : uncertainUnread ? 'retryHintUnread' : 'retryHint', { count: isStalled ? pendingCount : retryableCount })
                : waitsForQuietHours
                ? t('quietWaitHint')
                : isStalled
                ? t('resumeStalledHint', { count: pendingCount })
                : t('resumeHint', { count: retryableCount })}
              {mayWaitForQuietHours && !waitsForQuietHours && ` ${t('quietWaitHint')}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {pendingCount > 0 && !waitsUntil && (
              <Button
                size="sm"
                onClick={() => handleResume('pending')}
                disabled={resumingScope !== null}
              >
                {resumingScope === 'pending' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PlayCircle className="h-3.5 w-3.5" />
                )}
                {t('resumePending', { count: pendingCount })}
              </Button>
            )}
            {retryableCount > 0 && (
              <Button
                variant={pendingCount > 0 && !waitsUntil ? 'outline' : 'default'}
                size="sm"
                onClick={() => handleResume('failed')}
                disabled={resumingScope !== null}
              >
                {resumingScope === 'failed' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
                {t('retryFailed', { count: retryableCount })}
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Failed people whom "Retry failed" does not take, so no card above says why. */}
      {sms && !notStarted && !isPaused && retryableCount === 0 && (statusCounts.failed ?? 0) > uncertainTotal && (
        <p className="text-sm text-muted-foreground">{tSms('retryNone')}</p>
      )}

      {/* Sends Meta never confirmed (audit finding 12): staff check, then mark each one. */}
      {uncertainTotal > 0 && (
        <div className="space-y-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4">
          <div className="flex items-start gap-2 text-sm">
            <HelpCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <div>
              <p className="font-medium text-foreground">{t('uncertainTitle', { count: uncertainTotal })}</p>
              <p className="mt-0.5 text-muted-foreground">{sms ? tSms('uncertainHint') : t('uncertainHint')}</p>
              {uncertainTotal > uncertain.length && (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('uncertainShowing', { shown: uncertain.length, total: uncertainTotal })}
                </p>
              )}
            </div>
          </div>
          <div className="max-h-64 space-y-1 overflow-y-auto">
            {canReconcile && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={uncertain.length > 0 && selectedUncertain.size === uncertain.length}
                  onCheckedChange={(checked) => setSelectedUncertain(checked ? new Set(uncertain.map((r) => r.id)) : new Set())}
                />
                {t('uncertainSelectAll')}
              </label>
            )}
            {uncertain.map((r) => (
              <label key={r.id} className="flex items-center gap-2 text-sm text-foreground">
                {canReconcile && (
                  <Checkbox
                    checked={selectedUncertain.has(r.id)}
                    onCheckedChange={() => toggleUncertain(r.id)}
                    aria-label={t('uncertainSelect', { name: r.contact_name ?? r.contact_phone ?? t('unknownContact') })}
                  />
                )}
                <span className="font-medium">{r.contact_name ?? t('unknownContact')}</span>
                <span className="text-muted-foreground">{r.contact_phone ?? '-'}</span>
              </label>
            ))}
          </div>
          {canReconcile ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="outline" disabled={reconciling || selectedUncertain.size === 0}
                  onClick={() => handleReconcile('sent')}>
                  {t('uncertainMarkSent', { count: selectedUncertain.size })}
                </Button>
                <Button size="sm" variant="outline" disabled={reconciling || selectedUncertain.size === 0}
                  onClick={async () => {
                    if (await confirm({
                      title: t('uncertainNotSentWarning', { count: selectedUncertain.size }),
                      confirmLabel: t('uncertainMarkNotSent', { count: selectedUncertain.size }),
                      destructive: true,
                    })) void handleReconcile('not_sent');
                  }}>
                  {t('uncertainMarkNotSent', { count: selectedUncertain.size })}
                </Button>
              </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('uncertainAdminOnly')}</p>
          )}
        </div>
      )}

      {/* Funnel: everyone it went to, then Sent > Delivered > Read > Replied and Failed, each with its share. */}
      {showFigures && <section data-support-area="campaigns.broadcast-detail.funnel" aria-label={t('funnel')} className="grid grid-cols-2 gap-px overflow-hidden rounded-group border border-separator bg-separator sm:grid-cols-3">
        <div className={cn('flex flex-col gap-1 bg-grouped-surface px-3.5 py-4 sm:px-5', channel !== 'whatsapp' && 'col-span-2')}>
          <span className="text-[13px] font-medium text-muted-foreground">{t('stats.totalRecipients')}</span>
          <b className="text-[28px] leading-8 font-semibold tracking-tight tabular-nums text-foreground">{broadcast.total_recipients.toLocaleString()}</b>
        </div>
        {campaignFunnel(broadcast).map((step) => (
          <div key={step.key} className="flex flex-col gap-1 bg-grouped-surface px-3.5 py-4 sm:px-5">
            <span className="flex items-center justify-between gap-2 text-[13px] font-medium text-muted-foreground">
              <span className="truncate">{t(`stats.${step.key}`)}</span>
              <span className="tabular-nums">{step.percent}%</span>
            </span>
            <b className={cn('text-[28px] leading-8 font-semibold tracking-tight tabular-nums', step.key === 'failed' && step.value > 0 ? 'text-red-600 dark:text-red-400' : 'text-foreground')}>
              {step.value.toLocaleString()}
            </b>
            <span className="mt-1 h-1 overflow-hidden rounded-full bg-foreground/10" aria-hidden>
              <span className={cn('block h-full rounded-full transition-[width] duration-500', step.key === 'failed' ? 'bg-red-500' : 'bg-primary')} style={{ width: `${step.percent}%` }} />
            </span>
          </div>
        ))}
      </section>}

      {channel === 'whatsapp' && showFigures && <BackupSmsLine broadcastId={broadcastId} loaded={broadcast} />}

      <AbResultsCard results={ab} campaign={broadcast} canSend={canSend} onChanged={fetchData} />

      {broadcastStarted(broadcast.status) && sales && (
        <div data-support-area="campaigns.broadcast-detail.sales" className="space-y-1 rounded-group border border-separator bg-grouped-surface p-4 text-sm" data-testid="campaign-sales">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="flex items-center gap-2 font-medium text-foreground">
              <ShoppingBag className="h-4 w-4 text-primary" />
              {t('sales.title')}
            </span>
            <span className="flex items-baseline gap-4 tabular-nums">
              {actions.organise && canOpenOrders && sales.orders > 0 ? (
                <button
                  type="button"
                  aria-haspopup="dialog"
                  aria-label={t('sales.ordersLink', { count: sales.orders })}
                  onClick={() => setOrdersOpen(true)}
                  className="rounded-sm text-primary outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {t('sales.orders', { count: sales.orders })}
                </button>
              ) : (
                <span className="text-muted-foreground">{sales.orders ? t('sales.orders', { count: sales.orders }) : t('sales.none')}</span>
              )}
              {sales.orders > 0 && (
                <span className="text-lg font-semibold text-foreground" aria-label={t('sales.revenue')}>{revenueText(sales)}</span>
              )}
            </span>
          </div>
          <p className="text-xs text-muted-foreground">{t('sales.hint')}</p>
        </div>
      )}

      {canSend && showFigures && channel === 'whatsapp' && (
        <CampaignPaymentsCard campaign={broadcast} refreshKey={`${broadcast.status}:${broadcast.sent_count}`} />
      )}

      {broadcast.tracked_url && (
        <div data-support-area="campaigns.broadcast-detail.clicks" className="flex flex-wrap items-center justify-between gap-3 rounded-group border border-separator bg-grouped-surface p-4 text-sm">
          <div className="flex items-center gap-2">
            <MousePointerClick className="h-4 w-4 text-primary" />
            <span className="font-medium text-foreground">
              {t('clicks', { count: broadcast.click_count ?? 0, sent: broadcast.sent_count })}
            </span>
          </div>
          <span className="truncate text-xs text-muted-foreground" title={broadcast.tracked_url}>
            {t('trackedTo', { url: broadcast.tracked_url })}
          </span>
          {linkTags && (
            <span className="w-full truncate text-xs text-muted-foreground" title={linkTags}>{t('utmTags', { tags: linkTags })}</span>
          )}
        </div>
      )}

      {showFigures && channel === 'whatsapp' && <ButtonClicksCard broadcastId={broadcast.id} status={broadcast.status} />}

      {broadcast.kind === 'api' && (
        <div data-support-area="campaigns.broadcast-detail.api" className="space-y-2 rounded-group border border-separator bg-grouped-surface p-4">
          <p className="text-sm font-medium text-foreground">{t('apiTitle')}</p>
          <p className="text-xs text-muted-foreground">{t('apiHint')}</p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs text-foreground">{`curl -X POST ${origin}/api/v1/broadcasts/${broadcast.id}/recipients \\
  -H "Authorization: Bearer <API key with broadcasts:send>" \\
  -H "Content-Type: application/json" \\
  -d '{"recipients":[{"to":"+14155550123","params":["Jane"]}]}'`}</pre>
        </div>
      )}

      {/* Instagram and SMS campaigns have no Meta charge. The cap of an API campaign cannot be changed: only the monthly limit applies,
          and an admin can allow its people without a price. */}
      {channel === 'whatsapp' && (
        <CampaignSpendCard
          broadcastId={broadcast.id}
          refreshKey={`${broadcast.status}:${broadcast.sent_count}`}
          canSend={canSend && ['scheduled', 'sending', 'paused'].includes(broadcast.status)}
          canCap={broadcast.kind !== 'api'}
          isAdmin={canReconcile}
        />
      )}
      {!sms && <CampaignCostCard broadcastId={broadcast.id} />}
      {reports && <CampaignReportCard campaignId={broadcast.id} sms={sms} status={broadcast.status} />}
      </div>

      <BroadcastMessageCard broadcast={broadcast} versions={ab?.versions} className="lg:sticky lg:top-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:self-start" />

      {/* Recipients Table */}
      <div data-support-area="campaigns.broadcast-detail.recipients" className="min-w-0 self-start overflow-hidden rounded-group border border-separator bg-grouped-surface">
        <div className="space-y-3 border-b border-separator px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-semibold text-foreground">
              {statusFilter !== 'all' || recipientQuery.trim()
                ? t('recipientsHeader', { filtered: filteredRecipients.length, total: recipients.length })
                : t('recipientsHeaderAll', { total: recipients.length })}
            </h2>
            {recipients.length > 0 && <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
              <SearchField
                ariaLabel={tc('recipients.search')}
                placeholder={tc('recipients.search')}
                value={recipientQuery}
                onChange={(v) => { setRecipientQuery(v); setRecipientPage(0); }}
                className="sm:w-56"
              />
              <Button
                variant="outline"
                size="sm"
                onClick={handleExport}
                disabled={recipients.length === 0}
                className="border-border text-muted-foreground hover:bg-muted"
              >
                <Download className="h-3.5 w-3.5" />
                {t('exportCsv')}
              </Button>
            </div>}
          </div>
          {recipients.length > 0 && <div className="flex flex-wrap gap-1.5" role="group" aria-label={tc('recipients.filter')}>
            {(['all', ...RECIPIENT_STATUSES.filter((s) => (statusCounts[s] ?? 0) > 0 || statusFilter === s),
              ...(metaHeld.count > 0 || statusFilter === 'heldByMeta' ? ['heldByMeta' as const] : [])] as const).map((s) => {
              const on = statusFilter === s;
              const n = s === 'all' ? broadcast.total_recipients : s === 'heldByMeta' ? metaHeld.count : statusCounts[s] ?? 0;
              return (
                <button
                  key={s}
                  type="button"
                  aria-pressed={on}
                  onClick={() => { setStatusFilter(s); setRecipientPage(0); }}
                  className={cn(
                    'inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    on ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground',
                  )}
                >
                  {s === 'all' ? t('allStatuses') : s === 'heldByMeta' ? t('heldByMeta') : tStatus(getRecipientStatus(s).label)}
                  <b className="tabular-nums">{n.toLocaleString()}</b>
                </button>
              );
            })}
          </div>}
        </div>

        {filteredRecipients.length === 0 ? (
          <div className="flex h-32 items-center justify-center">
            <p className="text-sm text-muted-foreground">
              {recipients.length === 0
                ? t('noRecipients')
                : t('noRecipientsFilter')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-separator hover:bg-transparent">
                  <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.contact')}</TableHead>
                  <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.status')}</TableHead>
                  {ab && <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{tAb('version')}</TableHead>}
                  <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.sent')}</TableHead>
                  <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.delivered')}</TableHead>
                  {!sms && <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.read')}</TableHead>}
                  <TableHead className="h-9 px-4 text-xs font-medium text-muted-foreground">{t('table.error')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody data-support-redact="">
                {pagedRecipients.map((recipient) => {
                  const rStatus = getRecipientStatus(recipient.status);
                  return (
                    <TableRow key={recipient.id} className="border-border/70 transition-colors duration-150 hover:bg-muted/60">
                      <TableCell className="px-4 leading-snug font-medium text-foreground">
                        {recipient.contact?.name ?? t('unknownContact')}
                        {recipient.contact?.phone && <span className="block text-xs font-normal text-muted-foreground tabular-nums">{recipient.contact.phone}</span>}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${rStatus.classes}`}
                        >
                          {tStatus(rStatus.label)}
                        </span>
                        {metaHeld.count > 0 && recipient.held_at && <span className="mt-0.5 block text-xs text-muted-foreground">{t('heldByMeta')}</span>}
                      </TableCell>
                      {ab && <TableCell className="text-muted-foreground">{versionLabel(recipient) || '-'}</TableCell>}
                      <TableCell className="text-muted-foreground">
                        {recipient.sent_at ? formatDate(recipient.sent_at) : '-'}
                      </TableCell>
                      <TableCell className="text-muted-foreground">
                        {recipient.delivered_at ? formatDate(recipient.delivered_at) : '-'}
                      </TableCell>
                      {!sms && <TableCell className="text-muted-foreground">
                        {recipient.read_at ? formatDate(recipient.read_at) : '-'}
                      </TableCell>}
                      <TableCell className="max-w-xs truncate text-xs text-red-600 dark:text-red-400" title={recipientReason(recipient, true) ?? undefined}>
                        {recipientReason(recipient) ?? '-'}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <div className="flex items-center justify-between gap-2 border-t border-border px-4 py-2.5">
              <small className="text-xs tabular-nums text-muted-foreground">
                {tc('recipients.range', {
                  start: currentRecipientPage * RECIPIENT_PAGE + 1,
                  end: currentRecipientPage * RECIPIENT_PAGE + pagedRecipients.length,
                  total: filteredRecipients.length,
                })}
              </small>
              <span className="flex gap-1.5">
                <Button variant="outline" size="sm" disabled={currentRecipientPage === 0} onClick={() => setRecipientPage(currentRecipientPage - 1)}>
                  {tc('recipients.previous')}
                </Button>
                <Button variant="outline" size="sm" disabled={currentRecipientPage >= recipientPages - 1} onClick={() => setRecipientPage(currentRecipientPage + 1)}>
                  {tc('recipients.next')}
                </Button>
              </span>
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
