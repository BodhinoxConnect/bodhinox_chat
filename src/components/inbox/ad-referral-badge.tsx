'use client';

// "Started from ad" badge in the conversation header. Reads the stored
// referral (no Meta call); shows nothing when the conversation did not start
// from an ad or post, or when the lookup fails.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Hourglass, Megaphone } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { useSessionClock } from '@/hooks/use-session-clock';
import { authFetch } from '@/lib/auth/client';
import { adFreeWindow, formatRemaining } from '@/lib/meta-ads/free-window';
import { cn } from '@/lib/utils';

export interface AdReferralView {
  headline: string | null;
  source_url: string | null;
  source_type: 'ad' | 'post' | 'unknown';
  created_at: string;
  /** Only while AD_LEAD_FOLLOWUP_ENABLED is on. */
  free_window?: { referral_at: string; first_reply_at: string | null };
}

/** Only plain web links become clickable. */
const safeUrl = (url: string | null): string | null => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
};

/** The estimated free 72 hours after an ad click: what is left, or how long is left to open them. Nothing once they are over. */
export function AdFreeWindowChip({ referralAt, firstReplyAt, now, className }: {
  referralAt: string; firstReplyAt: string | null | undefined; now: number; className?: string;
}) {
  const t = useTranslations('Inbox.adReferral');
  const free = adFreeWindow(referralAt, firstReplyAt, now);
  if (free.state !== 'open' && free.state !== 'awaiting_reply') return null;
  const left = formatRemaining(free.remainingMs);
  return (
    <span data-ad-free-window={free.state} title={t('freeWindowHint')}
      className={cn('flex min-w-0 items-center gap-1 text-[11px] font-medium text-primary', className)}>
      <Hourglass className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">{free.state === 'open' ? t('freeWindowOpen', left) : t('freeWindowReplyBy', left)}</span>
    </span>
  );
}

/** Its own component, so only a chat with a free window keeps a clock running. */
function LiveFreeWindowChip({ window: times }: { window: NonNullable<AdReferralView['free_window']> }) {
  return <AdFreeWindowChip referralAt={times.referral_at} firstReplyAt={times.first_reply_at} now={useSessionClock()} />;
}

export function AdReferralBadgeView({ referral }: { referral: AdReferralView }) {
  const t = useTranslations('Inbox.adReferral');
  const label = referral.source_type === 'post'
    ? t('startedFromPost')
    : referral.headline
      ? t('startedFromAd', { headline: referral.headline })
      : t('startedFromAdNoHeadline');
  const href = safeUrl(referral.source_url);
  return (
    <span className={cn('mt-0.5 flex min-w-0 items-center gap-1.5', referral.free_window && 'flex-wrap')}>
      <Badge variant="outline" className="border-border text-muted-foreground max-w-[16rem] gap-1 text-[10px]" title={label}>
        <Megaphone className="h-3 w-3 shrink-0" aria-hidden />
        <span className="truncate">{label}</span>
      </Badge>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary shrink-0 text-[10px] hover:underline">
          {t('viewAd')}
        </a>
      ) : null}
      {referral.free_window && <LiveFreeWindowChip window={referral.free_window} />}
    </span>
  );
}

/** Whether a new message may still be the first answer that opens the free window (not once the 24 hours are over). */
export const awaitsFirstReply = (referral: AdReferralView | null, now: number): boolean =>
  adFreeWindow(referral?.free_window?.referral_at, referral?.free_window?.first_reply_at, now).state === 'awaiting_reply';

export function AdReferralBadge({ conversationId, lastMessageAt }: { conversationId: string; lastMessageAt?: string | null }) {
  const [state, setState] = useState<{ id: string; referral: AdReferralView | null; waiting: boolean } | null>(null);
  // Until the first answer is known, a new message may be that answer: look again.
  const refreshKey = state?.id === conversationId && state.waiting ? lastMessageAt : null;

  useEffect(() => {
    let current = true;
    authFetch(`/api/conversations/${encodeURIComponent(conversationId)}/ad-referral`)
      .then(async (res) => {
        const body = res.ok ? ((await res.json().catch(() => null)) as { referral?: AdReferralView | null } | null) : null;
        const referral = body?.referral ?? null;
        if (current) setState({ id: conversationId, referral, waiting: awaitsFirstReply(referral, Date.now()) });
      })
      .catch(() => {
        if (current) setState({ id: conversationId, referral: null, waiting: false });
      });
    return () => {
      current = false;
    };
  }, [conversationId, refreshKey]);

  // A stale answer for the previous conversation is never shown.
  if (!state || state.id !== conversationId || !state.referral) return null;
  return <AdReferralBadgeView referral={state.referral} />;
}
