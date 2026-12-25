'use client';

// One call in the call history list (v2.0-d). The phone number is already masked by the server when it has to be.
// Apple's Recents look: the contact's initials with a small direction mark (red for a missed call), the name (red
// when missed), a grey line under it that still says the status in words, the time of day on the right (the day is
// the group heading above) and a round chat button.
import Link from 'next/link';
import { MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CallListItem } from '@/lib/calls/call-list';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';
import { CallIcon } from './call-line';
import { CallTranscript } from './call-transcript';
import { callLineKind, formatCallDuration, type CallLineKind } from './format';
import { RecordingPlayer } from './recording-player';

type Status = 'answered' | Exclude<CallLineKind, 'incoming' | 'outgoing'>;

/** One row of the list, with the hairline that starts after the round picture. AI calls (voice-call-row.tsx) use it too. */
export const CALL_ROW = 'relative flex min-h-16 items-center gap-3 px-3 py-2.5 sm:px-4 transition-colors duration-(--motion-fast) hover:bg-foreground/[0.025] not-first:before:absolute not-first:before:end-0 not-first:before:top-0 not-first:before:start-16 sm:not-first:before:start-[68px] not-first:before:h-px not-first:before:bg-separator';

export function CallRow({ call, chatHref }: { call: CallListItem; chatHref: string | null }) {
  const t = useTranslations('Calls.history');
  const tCalls = useTranslations('Calls');
  const tLine = useTranslations('Calls.line');
  const { formatDate } = useWorkspaceTime();
  const kind = callLineKind(call);
  const status: Status = kind === 'incoming' || kind === 'outgoing' ? 'answered' : kind;
  const name = call.contact?.name || call.contact?.phone || tCalls('unknownCaller');
  const time = formatDate(call.started_at, 'time');
  const duration = formatCallDuration(call.duration_seconds, tLine);
  const missed = status === 'missed' || status === 'notConnected';
  const answeredBy = call.answered_by ? (call.answered_by.name ?? t('formerMember')) : null;
  return (
    <div
      role="listitem"
      data-call-row={call.id}
      className={CALL_ROW}
    >
      <span className="relative shrink-0">
        <span aria-hidden className={cn('flex size-10 items-center justify-center rounded-full text-sm font-semibold', avatarTone(name))}>
          {initials(call.contact?.name || null)}
        </span>
        <span className="bg-card ring-card absolute -end-1 -bottom-0.5 flex size-[18px] items-center justify-center rounded-full ring-2">
          <CallIcon call={call} className={cn('size-2.5', !missed && 'text-muted-foreground')} />
        </span>
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-[15px] font-medium', missed ? 'text-red-600 dark:text-red-400' : 'text-foreground')}>
          {call.contact?.name ? <Bdi>{name}</Bdi> : call.contact?.phone ? <Ltr>{name}</Ltr> : name}
        </span>
        {/* One line that shortens with "…" on a narrow screen, as in Apple's Recents; who answered shows from sm up. */}
        <span className="text-muted-foreground block truncate text-[13px]">
          <span className="tabular-nums min-[360px]:hidden">{time}{' · '}</span>
          <span className={cn(missed && 'font-medium text-red-600 dark:text-red-400', status !== 'answered' && !missed && 'text-amber-700 dark:text-amber-400')}>
            {t(`statuses.${status}`)}
          </span>
          {/* The narrowest phones show the time here instead of the number's name. */}
          <span className="hidden min-[360px]:inline">{' · '}<Bdi>{call.number.label}</Bdi></span>
          {answeredBy && <span className="hidden sm:inline">{' · '}<Bdi>{answeredBy}</Bdi></span>}
        </span>
        {(call.outside_hours || call.returned === false) && (
          <span className="mt-1 flex flex-wrap items-center gap-1.5">
            {call.outside_hours && <Badge variant="secondary" data-call-outside-hours className="h-5 text-xs">{t('outsideHours')}</Badge>}
            {call.returned === false && <Badge variant="outline" data-call-not-returned className="h-5 text-xs">{t('notReturned')}</Badge>}
          </span>
        )}
        <RecordingPlayer call={call} />
        <CallTranscript call={call} />
      </span>
      <span className="shrink-0 text-end tabular-nums max-[359px]:hidden">
        <span className="text-muted-foreground block text-[13px]">{time}</span>
        {duration && <span className="text-muted-foreground hidden text-xs sm:block">{duration}</span>}
      </span>
      {chatHref ? (
        <Link
          href={chatHref}
          aria-label={t('openChat')}
          title={t('openChat')}
          className="text-primary hover:bg-primary/10 focus-visible:ring-ring/50 flex size-9 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-3 pointer-coarse:size-11"
        >
          <MessageCircle aria-hidden className="size-[18px]" />
        </Link>
      ) : (
        <span aria-hidden className="size-9 shrink-0 pointer-coarse:size-11" />
      )}
    </div>
  );
}
