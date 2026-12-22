'use client';

// One call in the call history table (v2.0-d). The phone number is already masked by the server when it has to be.
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { TableCell, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CallListItem } from '@/lib/calls/call-list';
import { CallIcon } from './call-line';
import { CallTranscript } from './call-transcript';
import { callLineKind, formatCallDuration } from './format';
import { RecordingPlayer } from './recording-player';

export function CallRow({ call, chatHref }: { call: CallListItem; chatHref: string | null }) {
  const t = useTranslations('Calls.history');
  const tCalls = useTranslations('Calls');
  const tLine = useTranslations('Calls.line');
  const { formatDate } = useWorkspaceTime();
  const kind = callLineKind(call);
  const name = call.contact?.name || call.contact?.phone || tCalls('unknownCaller');
  const started = formatDate(call.started_at, 'datetime');
  return (
    <TableRow data-call-row={call.id}>
      <TableCell className="max-w-60 sm:max-w-80">
        <span className="flex min-w-0 items-center gap-2.5">
          <CallIcon call={call} className="text-muted-foreground size-4 shrink-0" />
          <span className="min-w-0">
            <span className="text-foreground block truncate text-sm font-medium">{name}</span>
            <span className="text-muted-foreground block truncate text-xs">{call.number.label}</span>
            <span className="text-muted-foreground block text-xs sm:hidden">{started}</span>
            <RecordingPlayer call={call} />
            <CallTranscript call={call} />
          </span>
        </span>
      </TableCell>
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{t(`statuses.${kind === 'incoming' || kind === 'outgoing' ? 'answered' : kind}`)}</Badge>
          {call.outside_hours && <Badge variant="secondary" data-call-outside-hours>{t('outsideHours')}</Badge>}
          {call.returned === false && <Badge variant="destructive" data-call-not-returned>{t('notReturned')}</Badge>}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground hidden lg:table-cell">{call.answered_by ? (call.answered_by.name ?? t('formerMember')) : '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums md:table-cell">{formatCallDuration(call.duration_seconds, tLine) || '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums sm:table-cell">{started}</TableCell>
      <TableCell className="text-right">
        {chatHref && (
          <Link href={chatHref} className="text-primary inline-flex min-h-11 items-center text-sm font-medium whitespace-nowrap hover:underline sm:min-h-0">
            {t('openChat')}
          </Link>
        )}
      </TableCell>
    </TableRow>
  );
}
