'use client';

// One call in the call history table (v2.0-d). The phone number is already masked by the server when it has to be.
import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Bdi, Ltr } from '@/components/ui/bdi';
import { TableCell, TableRow } from '@/components/ui/table';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { CallListItem } from '@/lib/calls/call-list';
import { cn } from '@/lib/utils';
import { CallIcon } from './call-line';
import { CallTranscript } from './call-transcript';
import { callLineKind, formatCallDuration } from './format';
import { RecordingPlayer } from './recording-player';

/** `narrow`: AI calls are in the same list, whose badges need the room on a phone. */
export function CallRow({ call, chatHref, narrow = false }: { call: CallListItem; chatHref: string | null; narrow?: boolean }) {
  const t = useTranslations('Calls.history');
  const tCalls = useTranslations('Calls');
  const tLine = useTranslations('Calls.line');
  const { formatDate } = useWorkspaceTime();
  const kind = callLineKind(call);
  const started = formatDate(call.started_at, 'datetime');
  const wrapping = narrow ? 'h-auto shrink rounded-[10px] text-start whitespace-normal' : undefined;
  return (
    <TableRow data-call-row={call.id}>
      <TableCell className={narrow ? 'max-w-42 sm:max-w-80' : 'max-w-60 sm:max-w-80'}>
        <span className="flex min-w-0 items-center gap-2.5">
          <CallIcon call={call} className="text-muted-foreground size-4 shrink-0" />
          <span className="min-w-0">
            <span className="text-foreground block truncate text-sm font-medium [&>bdi]:inline-block [&>bdi]:max-w-full [&>bdi]:truncate [&>bdi]:align-bottom">
              {call.contact?.name ? <Bdi>{call.contact.name}</Bdi> : call.contact?.phone ? <Ltr>{call.contact.phone}</Ltr> : tCalls('unknownCaller')}
            </span>
            <span className="text-muted-foreground block truncate text-xs"><Bdi>{call.number.label}</Bdi></span>
            <span className="text-muted-foreground block text-xs sm:hidden">{started}</span>
            <RecordingPlayer call={call} />
            <CallTranscript call={call} />
          </span>
        </span>
      </TableCell>
      <TableCell>
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{t(`statuses.${kind === 'incoming' || kind === 'outgoing' ? 'answered' : kind}`)}</Badge>
          {call.outside_hours && <Badge variant="secondary" className={wrapping} data-call-outside-hours>{t('outsideHours')}</Badge>}
          {call.returned === false && <Badge variant="destructive" className={wrapping} data-call-not-returned>{t('notReturned')}</Badge>}
        </span>
      </TableCell>
      <TableCell className="text-muted-foreground hidden lg:table-cell">{call.answered_by ? <Bdi>{call.answered_by.name ?? t('formerMember')}</Bdi> : '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums md:table-cell">{formatCallDuration(call.duration_seconds, tLine) || '–'}</TableCell>
      <TableCell className="text-muted-foreground hidden tabular-nums sm:table-cell">{started}</TableCell>
      <TableCell className="text-end">
        {chatHref && (
          <Link href={chatHref} className={cn('text-primary inline-flex min-h-11 items-center text-sm font-medium whitespace-nowrap hover:underline sm:min-h-0', narrow && 'relative min-w-11 justify-end')}>
            <span className={narrow ? 'max-sm:sr-only' : undefined}>{t('openChat')}</span>
            {narrow && <ChevronRight aria-hidden className="size-5 sm:hidden rtl:-scale-x-100" />}
          </Link>
        )}
      </TableCell>
    </TableRow>
  );
}
