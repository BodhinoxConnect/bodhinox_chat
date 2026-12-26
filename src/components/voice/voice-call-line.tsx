'use client';

// ca2-e: an AI phone call among the messages of a chat, and its line in the contact timeline: direction, result, length and a link to
// the call. No summary and no words of the call: showing those is audited, and a chat is opened often.
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { PhoneIncoming, PhoneMissed, PhoneOutgoing } from 'lucide-react';

import { formatCallDuration } from '@/components/calls/call-history/format';
import { useFormatter } from '@/lib/format/use-formatter';
import { cn } from '@/lib/utils';
import type { VoiceCallListItem } from '@/lib/voice/call-list';
import { VoiceBadges, voiceCallPath, voiceResult } from './voice-call-row';

/** `returned` is set for missed calls only, a call our side failed to answer included. */
export function VoiceCallIcon({ call, className }: { call: VoiceCallListItem; className?: string }) {
  const missed = call.returned !== null;
  const Icon = missed ? PhoneMissed : call.direction === 'inbound' ? PhoneIncoming : PhoneOutgoing;
  return <Icon aria-hidden className={cn(className, missed && 'text-red-500')} />;
}

/** "Incoming phone call · Answered · 1 min 50 s", with the AI badge before it. */
export function VoiceCallWords({ call }: { call: VoiceCallListItem }) {
  const t = useTranslations('Voice.calls');
  const tLine = useTranslations('Calls.line');
  const words = [t(call.direction === 'inbound' ? 'incoming' : 'outgoing'), t(`results.${voiceResult(call)}`), formatCallDuration(call.duration_seconds, tLine)];
  return <><VoiceBadges call={call} />{' '}{words.filter(Boolean).join(' · ')}</>;
}

export function VoiceCallLink({ call, className }: { call: VoiceCallListItem; className?: string }) {
  const t = useTranslations('Voice.calls');
  return <Link href={voiceCallPath(call.id)} data-voice-call-open className={cn('text-primary font-medium hover:underline', className)}>{t('openCall')}</Link>;
}

export function VoiceCallLine({ call }: { call: VoiceCallListItem }) {
  const format = useFormatter();
  return (
    <div data-call-line={call.status} data-call-kind="voice" className="flex justify-center py-1">
      <div className="border-border bg-card text-muted-foreground flex max-w-full min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-xl border px-3 py-1.5 text-xs">
        <VoiceCallIcon call={call} className="size-3.5 shrink-0" />
        <span className="min-w-0 break-words"><VoiceCallWords call={call} /> · {format.dateTime(new Date(call.started_at), { timeStyle: 'short' })}</span>
        <VoiceCallLink call={call} className="inline-flex min-h-11 items-center sm:min-h-0" />
      </div>
    </div>
  );
}
