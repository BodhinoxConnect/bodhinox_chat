'use client';

// ca1-e: one AI call in the Calls list, and the words the call page shares with it: who called, the badges and the result.
// The number is already masked by the server when it has to be. A result is always a word, never only a colour.
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ChevronRight, PhoneIncoming, PhoneMissed, PhoneOutgoing } from 'lucide-react';

import { formatCallDuration } from '@/components/calls/call-history/format';
import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { TableCell, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { cn } from '@/lib/utils';
import type { VoiceCallListItem } from '@/lib/voice/call-list';

export const VOICE_RESULTS = [
  'ringing', 'dialing', 'inProgress', 'answered', 'missed', 'notAnsweredTechnical', 'endedTechnical', 'unknown', 'testNotStarted', 'testCancelled',
] as const;
export type VoiceResult = (typeof VOICE_RESULTS)[number];

/** What happened, as a key of Voice.calls.results. `reason` is known on the call page only. */
export function voiceResult(call: Pick<VoiceCallListItem, 'channel' | 'status' | 'answered_at'>, reason?: string | null): VoiceResult {
  switch (call.status) {
    case 'ringing': return 'ringing';
    case 'dialing': return 'dialing';
    case 'in_progress': return 'inProgress';
    case 'completed': return 'answered';
    case 'missed':
      if (call.channel !== 'web_test') return 'missed';
      return reason === 'test_cancelled' ? 'testCancelled' : 'testNotStarted';
    case 'failed': return call.answered_at ? 'endedTechnical' : 'notAnsweredTechnical';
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
  const started = formatDate(call.started_at, 'datetime');
  // `returned` is set for missed calls only, a call our side failed to answer included.
  const missed = call.returned !== null;
  const Icon = missed ? PhoneMissed : call.direction === 'inbound' ? PhoneIncoming : PhoneOutgoing;
  return (
    <TableRow data-call-row={call.id} data-call-kind="voice">
      <TableCell className="max-w-42 sm:max-w-80">
        <span className="flex min-w-0 items-center gap-2.5">
          <Icon aria-hidden className={cn('text-muted-foreground size-4 shrink-0', missed && 'text-red-500')} />
          <span className="min-w-0">
            <span className={cn('text-foreground block truncate text-sm font-medium', CUT_NAME)}><VoiceCaller call={call} /></span>
            {call.channel === 'web_test'
              ? <span className="text-muted-foreground block truncate text-xs"><VoiceStarter call={call} /></span>
              : call.line && <span className="text-muted-foreground hidden truncate text-xs sm:block"><Bdi>{call.line.label}</Bdi></span>}
            <span className="text-muted-foreground block text-xs sm:hidden">{started}</span>
          </span>
        </span>
      </TableCell>
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <VoiceBadges call={call} />
          <Badge variant="secondary" className={wrapping} data-voice-result={call.status}>{t(`results.${voiceResult(call)}`)}</Badge>
          {call.returned === false && <Badge variant="destructive" className={wrapping} data-call-not-returned>{tHistory('notReturned')}</Badge>}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground hidden lg:table-cell">{call.answered_at && call.agent ? <Bdi>{call.agent.name}</Bdi> : '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums md:table-cell">{formatCallDuration(call.duration_seconds, tLine) || '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums sm:table-cell">{started}</TableCell>
      <TableCell className="text-end">
        <Link href={voiceCallPath(call.id)} data-voice-call-open
          className="text-primary relative inline-flex min-h-11 min-w-11 items-center justify-end text-sm font-medium whitespace-nowrap hover:underline sm:min-h-0">
          <span className="max-sm:sr-only">{t('openCall')}</span>
          <ChevronRight aria-hidden className="size-5 sm:hidden rtl:-scale-x-100" />
        </Link>
      </TableCell>
    </TableRow>
  );
}
