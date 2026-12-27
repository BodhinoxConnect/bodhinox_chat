'use client';

// ca1-e: one AI call in the Calls list, and the words the call page shares with it: who called, the badges and the result.
// The number is already masked by the server when it has to be. A result is always a word, never only a colour.
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ChevronRight, PhoneIncoming, PhoneMissed, PhoneOutgoing } from 'lucide-react';

import { CALL_ROW } from '@/components/calls/call-history/call-row';
import { formatCallDuration } from '@/components/calls/call-history/format';
import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { cn } from '@/lib/utils';
import type { VoiceCallListItem } from '@/lib/voice/call-list';

export const VOICE_RESULTS = [
  'ringing', 'dialing', 'inProgress', 'answered', 'missed', 'notAnsweredTechnical', 'notConnected', 'endedTechnical', 'unknown', 'testNotStarted', 'testCancelled',
] as const;
export type VoiceResult = (typeof VOICE_RESULTS)[number];

/** What happened, as a key of Voice.calls.results. `reason` is known on the call page only. */
export function voiceResult(call: Pick<VoiceCallListItem, 'channel' | 'direction' | 'status' | 'answered_at'>, reason?: string | null): VoiceResult {
  switch (call.status) {
    case 'ringing': return 'ringing';
    case 'dialing': return 'dialing';
    case 'in_progress': return 'inProgress';
    case 'completed': return 'answered';
    case 'missed':
      if (call.channel !== 'web_test') return 'missed';
      return reason === 'test_cancelled' ? 'testCancelled' : 'testNotStarted';
    // A call we make that nobody answered fails too: busy is no technical problem (ca3-c).
    case 'failed': return call.answered_at ? 'endedTechnical' : call.direction === 'outbound' && call.channel !== 'web_test' ? 'notConnected' : 'notAnsweredTechnical';
    case 'unknown': return 'unknown';
  }
}

/** A cut name loses its own end, not its first letters: in Arabic a Latin name is cut inside its own direction. */
export const CUT_NAME = '[&>bdi]:inline-block [&>bdi]:max-w-full [&>bdi]:truncate [&>bdi]:align-bottom';
/** Badge text may break on a phone, so the link at the end of the row stays on the screen. */
const wrapping = 'h-auto shrink rounded-[10px] text-start whitespace-normal';

export const voiceCallPath = (id: string): string => `/inbox/calls/ai/${id}`;

/** The contact, else the number, else "Hidden number". Nobody called in a browser test. */
export function VoiceCaller({ call }: { call: Pick<VoiceCallListItem, 'channel' | 'contact' | 'remote_phone'> }) {
  const t = useTranslations('Voice.calls');
  if (call.channel === 'web_test') return <>{t('testCall')}</>;
  if (call.contact?.name) return <Bdi>{call.contact.name}</Bdi>;
  // The caller's own number is stored without its plus; a masked one already reads as it should.
  const phone = call.contact?.phone || call.remote_phone?.replace(/^(?=\d+$)/, '+');
  return phone ? <Ltr>{phone}</Ltr> : <>{t('hiddenNumber')}</>;
}

/** Who started a browser test. */
export function VoiceStarter({ call }: { call: Pick<VoiceCallListItem, 'started_by'> }) {
  const t = useTranslations('Voice.calls');
  return call.started_by?.name ? <Bdi>{call.started_by.name}</Bdi> : <>{t('formerMember')}</>;
}

export function VoiceBadges({ call }: { call: Pick<VoiceCallListItem, 'channel' | 'confirmation'> }) {
  const t = useTranslations('Voice.calls');
  return (
    <>
      <Badge variant="outline" data-voice-badge="ai">{t('ai')}</Badge>
      {call.channel === 'web_test' && <Badge variant="outline" data-voice-badge="test">{t('test')}</Badge>}
      {call.confirmation === 'not_confirmed' && <Badge variant="destructive" className={wrapping} data-voice-badge="not-confirmed">{t('notConfirmed')}</Badge>}
      {call.confirmation === 'cannot_check' && <Badge variant="outline" className={wrapping} data-voice-badge="cannot-check">{t('cannotCheck')}</Badge>}
    </>
  );
}

export function VoiceCallRow({ call }: { call: VoiceCallListItem }) {
  const t = useTranslations('Voice.calls');
  const tHistory = useTranslations('Calls.history');
  const tLine = useTranslations('Calls.line');
  const { formatDate } = useWorkspaceTime();
  const time = formatDate(call.started_at, 'time');
  const duration = formatCallDuration(call.duration_seconds, tLine);
  // `returned` is set for missed calls only, a call our side failed to answer included.
  const missed = call.returned !== null;
  const Icon = missed ? PhoneMissed : call.direction === 'inbound' ? PhoneIncoming : PhoneOutgoing;
  const red = 'text-red-600 dark:text-red-400';
  return (
    <div role="listitem" data-call-row={call.id} data-call-kind="voice" className={CALL_ROW}>
      <span aria-hidden className={cn('bg-muted text-muted-foreground flex size-10 shrink-0 items-center justify-center rounded-full', missed && red)}>
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className={cn('block truncate text-[15px] font-medium', CUT_NAME, missed ? red : 'text-foreground')}><VoiceCaller call={call} /></span>
        <span className="text-muted-foreground block truncate text-[13px]">
          <span className="tabular-nums min-[360px]:hidden">{time}{' · '}</span>
          <span className={cn(missed && `font-medium ${red}`)} data-voice-result={call.status}>{t(`results.${voiceResult(call)}`)}</span>
          {call.channel === 'web_test'
            ? <span className="hidden min-[360px]:inline">{' · '}<VoiceStarter call={call} /></span>
            : call.line && <span className="hidden min-[360px]:inline">{' · '}<Bdi>{call.line.label}</Bdi></span>}
          {call.answered_at && call.agent && <span className="hidden sm:inline">{' · '}<Bdi>{call.agent.name}</Bdi></span>}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-1.5">
          <VoiceBadges call={call} />
          {call.returned === false && <Badge variant="outline" className={wrapping} data-call-not-returned>{tHistory('notReturned')}</Badge>}
        </span>
      </span>
      <span className="shrink-0 text-end tabular-nums max-[359px]:hidden">
        <span className="text-muted-foreground block text-[13px]">{time}</span>
        {duration && <span className="text-muted-foreground hidden text-xs sm:block">{duration}</span>}
      </span>
      <Link href={voiceCallPath(call.id)} data-voice-call-open aria-label={t('openCall')} title={t('openCall')}
        className="text-primary hover:bg-primary/10 focus-visible:ring-ring/50 flex size-9 shrink-0 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-3 pointer-coarse:size-11">
        <ChevronRight aria-hidden className="size-[18px] rtl:-scale-x-100" />
      </Link>
    </div>
  );
}
