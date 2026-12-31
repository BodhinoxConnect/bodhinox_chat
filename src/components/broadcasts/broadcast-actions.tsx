'use client';

// Row and header actions of a campaign (Campaigns redesign): open, edit or
// reschedule, send now, cancel schedule, pause, resume, cancel remaining,
// retry failed, create a segment from a result, labels, archive (v3.1-c), duplicate and delete. The status decides which ones are offered; every
// action goes through its campaign route (session, role, campaigns.send).

import { useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import {
  Archive, ArchiveRestore, Ban, CalendarClock, Copy, Eye, Loader2, MoreHorizontal, Pause, Pencil, Play, RotateCcw, Send, Tag, Trash2, UsersRound, X,
} from 'lucide-react';
import type { Broadcast } from '@/types';
import { createClient } from '@/lib/data/client';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  archiveCampaign, cancelRemaining, cancelSchedule, createResultSegment, heldByMeta, pauseCampaign, resumeCampaign, sendScheduledNow, unarchiveCampaign,
} from '@/lib/broadcasts/campaign-client';
import { SEGMENT_RESULTS, type SegmentResult } from '@/lib/audience/outcomes';
import { smsCampaignsUiEnabled } from '@/lib/sms/config';
import { ARCHIVABLE_STATUSES } from '@/lib/broadcasts/organise-flag';
import { CampaignLabelsDialog, useOrganiseEnabled } from './campaign-organise';
import { canGoOnNow } from './daily-limit-ui';
import { numberLeftOut, quietHoursToast, resumeToast } from './resume-toast';
import { createSmsResultSegment, SMS_SEGMENT_RESULTS, SmsCampaignError, type SmsSegmentResult } from './sms/sms-client';

export type BroadcastAction =
  | 'open' | 'edit' | 'reschedule' | 'sendNow' | 'cancelSchedule' | 'pause' | 'goOnNow' | 'resume' | 'cancelRemaining' | 'retryFailed'
  | 'createSegment' | 'labels' | 'archive' | 'unarchive' | 'duplicate' | 'delete';

/** Statuses whose recipients have results to split into a segment (matches lib/broadcasts/result-segment). */
const STARTED = new Set(['sending', 'paused', 'sent', 'failed', 'cancelled']);

type ActionRow = Pick<Broadcast, 'id' | 'name' | 'status' | 'failed_count' | 'total_recipients' | 'kind' | 'archived_at' | 'waiting_until' | 'channel'>;

/** Which actions a campaign offers, in menu order (pure; unit-tested). `organise`: labels and the archive are on (v3.1-c).
 *  `canEdit`: an agent or above, also one whose custom role may not send campaigns (as canSend when left out). */
export function availableActions(b: ActionRow, opts: { inDetail?: boolean; canSend: boolean; canEdit?: boolean; organise?: boolean }): BroadcastAction[] {
  const { canEdit = opts.canSend } = opts;
  const list: BroadcastAction[] = [];
  if (!opts.inDetail) list.push('open');
  if (opts.canSend) {
    if (b.status === 'draft') list.push('edit');
    if (b.status === 'scheduled') list.push(...(opts.inDetail ? [] : ['reschedule' as const]), 'sendNow', 'cancelSchedule');
    if (b.status === 'sending' && b.kind !== 'api') list.push('pause');
    // The campaign page has it on its own card.
    if (!opts.inDetail && canGoOnNow(b)) list.push('goOnNow');
    if (b.status === 'paused') list.push('resume');
    // An API campaign only while it waits for the next day.
    if ((b.status === 'sending' || b.status === 'paused') && (b.kind !== 'api' || b.waiting_until)) list.push('cancelRemaining');
    // The campaign page has its own Retry failed card, which counts only what can be retried.
    if (!opts.inDetail && (b.status === 'sent' || b.status === 'failed') && (b.failed_count ?? 0) > 0) list.push('retryFailed');
  }
  if (canEdit && opts.inDetail && STARTED.has(b.status)) list.push('createSegment');
  if (opts.canSend) {
    if (opts.organise) {
      list.push('labels');
      if (b.archived_at) list.push('unarchive');
      else if ((ARCHIVABLE_STATUSES as readonly string[]).includes(b.status)) list.push('archive');
    }
    if (b.kind !== 'api' && (b.channel !== 'sms' || smsCampaignsUiEnabled())) list.push('duplicate');
  }
  // Deleting is an agent write (data contract); a viewer gets no dead menu item.
  if (canEdit) list.push('delete');
  return list;
}

/** The one action the campaign page leads with, by status (none for a finished campaign: its card offers Retry failed). */
export function primaryAction(b: ActionRow, canSend: boolean): BroadcastAction | null {
  if (!canSend) return null;
  if (b.status === 'draft') return 'edit';
  if (b.status === 'scheduled') return 'sendNow';
  if (b.status === 'sending' && b.kind !== 'api') return 'pause';
  if (b.status === 'paused') return 'resume';
  return null;
}

const ICONS: Record<BroadcastAction, typeof Eye> = {
  open: Eye, edit: Pencil, reschedule: CalendarClock, sendNow: Send, cancelSchedule: X, pause: Pause, goOnNow: Play, resume: Play,
  cancelRemaining: Ban, retryFailed: RotateCcw, createSegment: UsersRound, labels: Tag, archive: Archive, unarchive: ArchiveRestore,
  duplicate: Copy, delete: Trash2,
};

/** A refusal in the member's language, for a server `code` that has a text (Campaigns.actions.errors); null for any other. */
export function useRefusalText(): (code: unknown) => string | null {
  const t = useTranslations('Campaigns.actions');
  return (code) => (typeof code === 'string' && t.has(`errors.${code}`) ? t(`errors.${code}`) : null);
}

/**
 * The action runner shared by the list rows and the campaign page: one place
 * for the confirmations (send now, delete) and the calls. `onChanged` reloads
 * the caller's data; `afterDelete` lets the campaign page leave.
 */
export function useBroadcastActions({ onChanged, afterDelete }: { onChanged: () => void | Promise<void>; afterDelete?: () => void }) {
  const router = useRouter();
  const t = useTranslations('Campaigns.actions');
  const tc = useTranslations('Campaigns.sendControls');
  const td = useTranslations('Broadcasts.detail');
  const tnum = useTranslations('Campaigns.numbers');
  const tl = useTranslations('Campaigns.dailyLimit');
  const refusalText = useRefusalText();
  const tSms = useTranslations('Campaigns.sms');
  const canEdit = useCan('send-messages');
  const canSend = useFeature('campaigns.send') && canEdit;
  const organise = useOrganiseEnabled();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ kind: 'sendNow' | 'delete' | 'cancelRemaining'; b: ActionRow } | null>(null);
  /** The campaign to cancel has messages Meta holds (backlog 70 b): those can still arrive. */
  const [heldFor, setHeldFor] = useState<string | null>(null);
  const [segmentFor, setSegmentFor] = useState<ActionRow | null>(null);
  const [labelsFor, setLabelsFor] = useState<ActionRow | null>(null);

  const label = (action: BroadcastAction, b: ActionRow): string =>
    action === 'open' ? (b.status === 'draft' ? t('open') : t('viewReport'))
      : action === 'edit' ? (b.status === 'draft' ? t('editAndSend') : t('edit'))
        : action === 'cancelRemaining' || action === 'createSegment' ? tc(action)
          : action === 'goOnNow' ? tl(action)
            : t(action);

  async function makeSegment(b: ActionRow, result: SegmentResult | SmsSegmentResult) {
    setBusy(b.id);
    try {
      const segment = b.channel === 'sms' ? await createSmsResultSegment(b, result as SmsSegmentResult, tc(`segmentResults.${result}`))
        : await createResultSegment(b.id, result);
      setSegmentFor(null);
      toast.success(tc('toastSegmentCreated', { name: segment.name }), {
        action: { label: t('open'), onClick: () => router.push(`/contacts?segment=${encodeURIComponent(segment.id)}`) },
      });
    } catch (error) {
      if (error instanceof SmsCampaignError) toast.error(tSms('segmentUnclear'));
      else toast.error(t('actionFailed', { error: error instanceof Error ? error.message : '' }));
    } finally {
      setBusy(null);
    }
  }

  /** Resume and "Retry failed": says so when quiet hours hold everyone, instead of claiming that sending started, and whom a number that cannot send leaves out. An SMS may have to wait for its hours. */
  async function resume(b: ActionRow, scope: 'pending' | 'failed'): Promise<string | undefined> {
    const answer = await resumeCampaign(b.id, scope);
    if (b.channel === 'sms') return answer.resuming ? tSms('toastQueued') : td('toastResumeNothing');
    const left = numberLeftOut(answer);
    if (left) return `${td(...resumeToast(answer))} ${tnum(...left)}`;
    const held = quietHoursToast(answer);
    return held ? td(...held) : undefined;
  }

  /** `work` may resolve to a text that replaces `done`. */
  async function guarded(b: ActionRow, work: () => Promise<unknown>, done: string) {
    setBusy(b.id);
    try {
      const said = await work();
      toast.success(typeof said === 'string' ? said : done);
      await onChanged();
    } catch (error) {
      toast.error(refusalText((error as { code?: unknown } | null)?.code) ?? t('actionFailed', { error: error instanceof Error ? error.message : '' }));
    } finally {
      setBusy(null);
    }
  }

  async function remove(b: ActionRow) {
    setBusy(b.id);
    // broadcast_recipients cascade on broadcasts.id; the data contract allows the delete to agents and up.
    const { error } = await createClient().from('broadcasts').delete().eq('id', b.id);
    setBusy(null);
    setConfirm(null);
    if (error) {
      toast.error(t('actionFailed', { error: error.message }));
      return;
    }
    toast.success(t('toastDeleted'));
    if (afterDelete) afterDelete();
    else await onChanged();
  }

  function run(action: BroadcastAction, b: ActionRow) {
    switch (action) {
      case 'open':
      case 'reschedule':
        router.push(`/broadcasts/${b.id}`);
        return;
      case 'edit':
        router.push(`/broadcasts/new?from=${encodeURIComponent(b.id)}&draft=1`);
        return;
      case 'duplicate':
        router.push(`/broadcasts/new${b.channel === 'sms' ? '/sms' : ''}?from=${encodeURIComponent(b.id)}`);
        return;
      case 'sendNow':
        setConfirm({ kind: 'sendNow', b });
        return;
      case 'cancelRemaining':
        setConfirm({ kind: 'cancelRemaining', b });
        // The question does not wait for this; the sentence joins it a moment later.
        void heldByMeta(b.id).then((held) => setHeldFor(held.count > 0 ? b.id : null));
        return;
      case 'createSegment':
        setSegmentFor(b);
        return;
      case 'labels':
        setLabelsFor(b);
        return;
      case 'archive':
        void guarded(b, () => archiveCampaign(b.id), t('toastArchived'));
        return;
      case 'unarchive':
        void guarded(b, () => unarchiveCampaign(b.id), t('toastUnarchived'));
        return;
      case 'delete':
        if (b.status === 'sending') {
          toast.error(t('cannotDeleteSending'));
          return;
        }
        setConfirm({ kind: 'delete', b });
        return;
      case 'cancelSchedule':
        void guarded(b, () => cancelSchedule(b.id), t('toastUnscheduled'));
        return;
      case 'pause':
        void guarded(b, () => pauseCampaign(b.id), t('toastPaused'));
        return;
      case 'goOnNow':
      case 'resume':
        void guarded(b, () => resume(b, 'pending'), t('toastResumed'));
        return;
      case 'retryFailed':
        void guarded(b, () => resume(b, 'failed'), t('toastRetry'));
        return;
    }
  }

  const dialogs: ReactNode = (
    <ConfirmDialog
      open={confirm !== null}
      onOpenChange={(open) => { if (!open) setConfirm(null); }}
      destructive={confirm?.kind !== 'sendNow'}
      focusCancel
      title={confirm?.kind === 'delete' ? t('confirmDeleteTitle') : confirm?.kind === 'cancelRemaining' ? tc('cancelRemainingTitle') : t('confirmSendTitle')}
      body={confirm?.kind === 'delete'
        ? t('confirmDeleteBody', { name: confirm.b.name })
        : confirm?.kind === 'cancelRemaining'
          ? [tc('cancelRemainingBody', { name: confirm.b.name }), ...(heldFor === confirm.b.id ? [tc('cancelRemainingHeld')] : [])].join(' ')
          : (confirm?.b.channel === 'sms' ? tSms : t)('confirmSendBody', { name: confirm?.b.name ?? '', count: confirm?.b.total_recipients ?? 0 })}
      // "Cancel" beside "Cancel remaining" reads as the same answer twice.
      cancelLabel={confirm?.kind === 'cancelRemaining' ? tc('cancelRemainingBack') : t('cancel')}
      confirmLabel={confirm?.kind === 'cancelRemaining' ? tc('cancelRemaining') : confirm?.kind === 'delete' ? t('delete') : t('sendNow')}
      onConfirm={() => {
        if (!confirm) return;
        const { kind, b } = confirm;
        if (kind === 'delete') return remove(b);
        // The window closes at once; the row shows the progress.
        if (kind === 'sendNow') return void guarded(b, () => sendScheduledNow(b.id), b.channel === 'sms' ? tSms('toastQueued') : t('toastStarted'));
        void guarded(b, async () => {
          const result = await cancelRemaining(b.id);
          // Rows whose send outcome is unknown stay for reconciliation on the campaign page.
          if (result.heldForReview > 0) toast.warning(tc('heldForReview', { count: result.heldForReview }));
        }, tc('toastCancelled'));
      }}
    />
  );

  const segmentDialog: ReactNode = (
    <Dialog open={segmentFor !== null} onOpenChange={(open) => { if (!open && !busy) setSegmentFor(null); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tc('createSegment')}</DialogTitle>
          <DialogDescription className="text-muted-foreground">{tc('createSegmentHint')}</DialogDescription>
        </DialogHeader>
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {(segmentFor?.channel === 'sms' ? SMS_SEGMENT_RESULTS : SEGMENT_RESULTS).map((result) => (
            <button
              key={result}
              type="button"
              disabled={busy !== null}
              onClick={() => { if (segmentFor) void makeSegment(segmentFor, result); }}
              className="flex min-h-11 w-full items-center px-4 text-start text-sm text-foreground outline-none first:rounded-t-xl last:rounded-b-xl hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset disabled:opacity-50"
            >
              {tc(`segmentResults.${result}`)}
            </button>
          ))}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setSegmentFor(null)} disabled={busy !== null}>{t('cancel')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );

  const labelsDialog: ReactNode = organise
    ? <CampaignLabelsDialog campaign={labelsFor} onClose={() => setLabelsFor(null)} onSaved={onChanged} />
    : null;

  return { run, label, busy, canSend, canEdit, organise, dialogs: <>{dialogs}{segmentDialog}{labelsDialog}</>, icon: (action: BroadcastAction) => ICONS[action] };
}

export type BroadcastActions = ReturnType<typeof useBroadcastActions>;

/** The "More" button with the campaign's actions; render `actions.dialogs` once per page. */
export function BroadcastActionsMenu({ broadcast, actions, inDetail, exclude = [] }: {
  broadcast: ActionRow;
  actions: BroadcastActions;
  inDetail?: boolean;
  /** Actions already shown as buttons next to the menu. */
  exclude?: BroadcastAction[];
}) {
  const t = useTranslations('Campaigns.actions');
  const items = availableActions(broadcast, { inDetail, canSend: actions.canSend, canEdit: actions.canEdit, organise: actions.organise }).filter((a) => !exclude.includes(a));
  const working = actions.busy === broadcast.id;
  if (!items.length) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={inDetail ? t('more') : t('moreFor', { name: broadcast.name })}
            onClick={(e) => e.stopPropagation()}
            disabled={working}
          />
        }
      >
        {working ? <Loader2 className="animate-spin" /> : <MoreHorizontal />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52" onClick={(e) => e.stopPropagation()}>
        {items.map((action) => {
          const Icon = actions.icon(action);
          return (
            <span key={action} className="contents">
              {action === 'delete' && items.length > 1 && <DropdownMenuSeparator />}
              <DropdownMenuItem
                variant={action === 'delete' || action === 'cancelRemaining' ? 'destructive' : 'default'}
                disabled={action === 'delete' && broadcast.status === 'sending'}
                onClick={() => actions.run(action, broadcast)}
              >
                <Icon />
                {actions.label(action, broadcast)}
              </DropdownMenuItem>
            </span>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
