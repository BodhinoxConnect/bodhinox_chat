'use client';

// Small display pieces for campaigns (Campaigns redesign): the channel dot,
// the "when" line, the sent percentage, and the phone-style message preview
// used by the wizard and the campaign report.

import { useTranslations } from 'next-intl';

import { DEFAULT_TIME_ZONE } from '@/lib/time/default-zone';
import { templateApprovalAutosendPublicEnabled } from '@/lib/broadcasts/template-autosend-flag';
import { cn } from '@/lib/utils';
import type { Broadcast, BroadcastStatus } from '@/types';

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** True once a campaign has started sending (drafts and scheduled ones have no numbers yet). */
export function broadcastStarted(status: BroadcastStatus): boolean {
  return status !== 'draft' && status !== 'scheduled' && status !== 'cancelled';
}

/** Share of the audience already attempted (sent or failed), 0-100. */
export function sentPercent(b: Pick<Broadcast, 'sent_count' | 'failed_count' | 'total_recipients'>): number {
  if (!b.total_recipients) return 0;
  return Math.min(100, Math.round(((b.sent_count + b.failed_count) / b.total_recipients) * 100));
}

const whenIn = (timeZone: string) => (iso: string | null | undefined) =>
  (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone }) : '');

type WhenFields = Pick<Broadcast, 'status' | 'scheduled_at' | 'created_at'> & Partial<Pick<Broadcast, 'started_at' | 'finished_at' | 'pause_reason'>>;

/**
 * "Sends 14 Nov, 9:00", "Started ...", "Paused", "Not sent yet", "Sent ...", "Failed ...". `t` is the Campaigns
 * namespace. Started and finished times come from the send itself (started_at / finished_at); rows from before
 * those columns fall back to the schedule time, then the creation time. Times are in the workspace time zone.
 */
export function broadcastWhen(b: WhenFields, t: Translate, timeZone: string = DEFAULT_TIME_ZONE): string {
  const when = whenIn(timeZone);
  const started = b.started_at ?? b.scheduled_at ?? b.created_at;
  switch (b.status) {
    case 'draft': return t('when.draft');
    case 'scheduled': return t('when.scheduled', { when: when(b.scheduled_at) });
    case 'sending': return t('when.sending', { when: when(started) });
    case 'paused': return t(b.pause_reason === 'awaiting_template' ? 'when.awaitingTemplate' : 'when.paused');
    case 'cancelled': return t('when.cancelled');
    case 'failed': return t('when.failed', { when: when(b.finished_at ?? started) });
    default: return t('when.sent', { when: when(b.finished_at ?? started) });
  }
}

/** The pauseReason text: with the approval switch off a waiting campaign does not start by itself. */
export const pauseReasonKey = ({ pause_reason: reason, cost_cap_hit: hit }: Pick<Broadcast, 'pause_reason' | 'cost_cap_hit'>) =>
  reason === 'cost_cap' ? `cost_cap_${hit ?? 'campaign'}` as const
    : reason === 'awaiting_template' && !templateApprovalAutosendPublicEnabled() ? 'awaiting_template_manual' : reason;

export type FunnelKey = 'sent' | 'delivered' | 'read' | 'replied' | 'failed';

/**
 * The report funnel, Sent > Delivered > Read > Replied, then Failed. Sent and Failed are a share of the
 * audience; Delivered, Read and Replied a share of what was sent. Percentages are whole numbers, 0 when
 * there is nothing to divide by.
 */
export function campaignFunnel(
  b: Pick<Broadcast, 'total_recipients' | 'sent_count' | 'delivered_count' | 'read_count' | 'replied_count' | 'failed_count'>,
): { key: FunnelKey; value: number; percent: number }[] {
  const pct = (n: number, of: number) => (of > 0 ? Math.min(100, Math.round((n / of) * 100)) : 0);
  const total = b.total_recipients ?? 0;
  const sent = b.sent_count ?? 0;
  return [
    { key: 'sent', value: sent, percent: pct(sent, total) },
    { key: 'delivered', value: b.delivered_count ?? 0, percent: pct(b.delivered_count ?? 0, sent) },
    { key: 'read', value: b.read_count ?? 0, percent: pct(b.read_count ?? 0, sent) },
    { key: 'replied', value: b.replied_count ?? 0, percent: pct(b.replied_count ?? 0, sent) },
    { key: 'failed', value: b.failed_count ?? 0, percent: pct(b.failed_count ?? 0, total) },
  ];
}

/** How often the list's per-status tab counts are re-read while it polls a sending campaign. */
export const COUNTS_REFRESH_MS = 30_000;

/** A page of rows reduced to what the tab counts depend on: each row's id and status. */
export function statusSignature(rows: ReadonlyArray<Pick<Broadcast, 'id' | 'status'>>): string {
  return rows.map((r) => `${r.id}:${r.status}`).join(',');
}

/**
 * Whether a list fetch should also re-read the per-status counts (eight head-only queries): always for a fetch
 * the member caused (load, tab, search, page, an action), and on a poll only when a listed campaign changed
 * status or the counts are COUNTS_REFRESH_MS old.
 */
export function shouldRefreshCounts(input: { poll: boolean; prevSignature: string | null; nextSignature: string; lastAt: number | null; now: number }): boolean {
  if (!input.poll || input.lastAt === null || input.prevSignature === null) return true;
  if (input.prevSignature !== input.nextSignature) return true;
  return input.now - input.lastAt >= COUNTS_REFRESH_MS;
}

export function ChannelDot({ channel, className }: { channel: 'whatsapp' | 'instagram'; className?: string }) {
  return (
    <i
      aria-hidden
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        channel === 'instagram' ? 'bg-gradient-to-br from-amber-400 via-pink-500 to-purple-600' : 'bg-emerald-500',
        className,
      )}
    />
  );
}

/** The campaign page's line about the tag its failed contacts get (v1.3-p). */
export function FailedTagNote({ name, onlyInvalid }: { name: string; onlyInvalid?: boolean }) {
  const t = useTranslations('Broadcasts.detail');
  return <p className="text-sm text-muted-foreground">{t(onlyInvalid ? 'failedTagNoteInvalidOnly' : 'failedTagNote', { name })}</p>;
}

/** The shared phone preview (components/ui/phone-frame), kept here for the campaign callers. */
export { PhoneFrame } from '@/components/ui/phone-frame';

/**
 * A text chat bubble. `{first name}` shows as the sample name in bold, or as
 * a highlighted token when there is no sample.
 */
export function TextBubble({ text, sampleName, emptyLabel }: { text: string; sampleName?: string | null; emptyLabel: string }) {
  const parts = text.split('{first name}');
  return (
    <div className="flex w-fit max-w-[94%] flex-col gap-0.5 self-start rounded-[4px_14px_14px_14px] bg-card px-2.5 pt-2 pb-1.5 text-[13px] text-foreground shadow-sm [overflow-wrap:anywhere]">
      <p className="whitespace-pre-wrap">
        {text.trim()
          ? parts.map((part, i) => (
            <span key={i}>
              {part}
              {i < parts.length - 1 && (sampleName
                ? <b className="font-semibold">{sampleName}</b>
                : <mark className="rounded bg-primary/15 px-1 font-semibold text-primary">{'{first name}'}</mark>)}
            </span>
          ))
          : <span className="text-muted-foreground">{emptyLabel}</span>}
      </p>
      <time className="self-end text-[10px] text-muted-foreground">10:24</time>
    </div>
  );
}
