'use client';

// One call in the call history table (v2.0-d). The phone number is already masked by the server when it has to be.
// A phone call log's look: the contact's initials with a small direction mark (red for a missed call), a coloured
// status pill that still says its status in words, and the time of day (the day is the group heading above).
import Link from 'next/link';
import { MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { buttonVariants } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CallListItem } from '@/lib/calls/call-list';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';
import { CallIcon } from './call-line';
import { CallTranscript } from './call-transcript';
import { callLineKind, formatCallDuration, type CallLineKind } from './format';
import { RecordingPlayer } from './recording-player';

type Status = 'answered' | Exclude<CallLineKind, 'incoming' | 'outgoing'>;

const PILL = 'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap';
const TONE: Record<string, string> = {
  answered: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300',
  missed: 'bg-red-500/10 text-red-700 dark:text-red-300',
  notConnected: 'bg-red-500/10 text-red-700 dark:text-red-300',
  declined: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  noAnswer: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
  ringing: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
  inCall: 'bg-sky-500/12 text-sky-700 dark:text-sky-300',
};
const DOT: Record<string, string> = {
  answered: 'bg-emerald-500', missed: 'bg-red-500', notConnected: 'bg-red-500',
  declined: 'bg-amber-500', noAnswer: 'bg-amber-500', ringing: 'bg-sky-500', inCall: 'bg-sky-500',
};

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
  return (
    <TableRow data-call-row={call.id} className="hover:bg-muted/40">
      <TableCell className="max-w-44 py-3 ps-3 sm:max-w-80 sm:ps-4">
        <span className="flex min-w-0 items-center gap-3">
          <span className="relative shrink-0">
            <span aria-hidden className={cn('flex size-10 items-center justify-center rounded-full text-sm font-semibold', avatarTone(name))}>
              {initials(call.contact?.name || null)}
            </span>
            <span className="bg-card ring-card absolute -end-1.5 -bottom-1 flex size-[18px] items-center justify-center rounded-full ring-2">
              <CallIcon call={call} className={cn('size-2.5', !missed && 'text-muted-foreground')} />
            </span>
          </span>
          <span className="min-w-0">
            <span className={cn('block truncate text-sm font-medium', missed ? 'text-red-700 dark:text-red-300' : 'text-foreground')}>{name}</span>
            <span className="text-muted-foreground block truncate text-xs">{call.number.label}</span>
            <span className="text-muted-foreground block text-xs tabular-nums sm:hidden">{time}{duration && ` · ${duration}`}</span>
            <RecordingPlayer call={call} />
            <CallTranscript call={call} />
          </span>
        </span>
      </TableCell>
      <TableCell className="py-3">
        <span className="flex flex-wrap items-center gap-1.5">
          <span className={cn(PILL, TONE[status])}>
            <span aria-hidden className={cn('size-1.5 rounded-full', DOT[status])} />
            {t(`statuses.${status}`)}
          </span>
          {call.returned === false && (
            <span data-call-not-returned className={cn(PILL, 'border border-red-500/30 text-red-700 dark:text-red-300')}>{t('notReturned')}</span>
          )}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground hidden py-3 lg:table-cell">{call.answered_by ? (call.answered_by.name ?? t('formerMember')) : '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden py-3 tabular-nums md:table-cell">{duration || '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden py-3 tabular-nums sm:table-cell">{time}</TableCell>
      <TableCell className="py-3 ps-0 pe-1 text-end sm:ps-2 sm:pe-4">
        {chatHref && (
          <Link href={chatHref} className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'text-primary min-h-11 min-w-11 px-0 sm:min-h-0 sm:min-w-0 sm:px-2.5')}>
            <MessageCircle aria-hidden />
            <span className="sr-only sm:not-sr-only">{t('openChat')}</span>
          </Link>
        )}
      </TableCell>
    </TableRow>
  );
}
