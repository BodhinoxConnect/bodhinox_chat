'use client';

// One call in the call history table (v2.0-d). The phone number is already masked by the server when it has to be.
// A phone call log's look: the contact's initials with a small direction mark (red for a missed call), a coloured
// status pill that still says its status in words, and the time of day (the day is the group heading above).
import Link from 'next/link';
import { MessageCircle } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { StateBadge } from '@/components/commerce/orders/state-badge';
import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { TableCell, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CallListItem } from '@/lib/calls/call-list';
import type { Tone } from '@/lib/commerce/order-state';
import { avatarTone, initials } from '@/lib/ui/avatar-tone';
import { cn } from '@/lib/utils';
import { CallIcon } from './call-line';
import { CallTranscript } from './call-transcript';
import { callLineKind, formatCallDuration, type CallLineKind } from './format';
import { RecordingPlayer } from './recording-player';

type Status = 'answered' | Exclude<CallLineKind, 'incoming' | 'outgoing'>;

// The same soft state label as orders and payments (StateBadge), so every list names a state the same way.
const TONE: Record<Status, Tone> = {
  answered: 'ok', missed: 'bad', notConnected: 'bad', declined: 'warn', noAnswer: 'warn', ringing: 'accent', inCall: 'accent',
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
    <TableRow data-call-row={call.id}>
      <TableCell className="max-w-44 sm:max-w-80">
        <span className="flex min-w-0 items-center gap-3">
          <span className="relative shrink-0">
            <span aria-hidden className={cn('flex size-8 items-center justify-center rounded-full text-xs font-semibold', avatarTone(name))}>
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
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <StateBadge tone={TONE[status]}>{t(`statuses.${status}`)}</StateBadge>
          {call.returned === false && (
            <Badge variant="outline" data-call-not-returned>{t('notReturned')}</Badge>
          )}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground hidden lg:table-cell">{call.answered_by ? (call.answered_by.name ?? t('formerMember')) : '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums md:table-cell">{duration || '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums sm:table-cell">{time}</TableCell>
      <TableCell className="text-end">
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
