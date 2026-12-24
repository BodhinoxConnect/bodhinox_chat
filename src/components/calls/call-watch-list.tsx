'use client';

// v2.0-h for owners and admins: ringing calls that ring for someone else, with "Take over". Quiet on purpose: no ringtone.
import { useTranslations } from 'next-intl';
import { PhoneForwarded } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { BannerErrorKey, WatchedInfo } from '@/lib/calls/call-controller';
import { callerName } from './incoming-call-banner';

export function CallWatchList({ calls, canAnswer, error, onTakeOver }: {
  calls: WatchedInfo[]; canAnswer: boolean; error: { id: string; key: BannerErrorKey } | null; onTakeOver: (id: string) => void;
}) {
  const t = useTranslations('Calls');
  if (!calls.length) return null;
  return (
    <ul
      data-testid="call-watch-list"
      className="fixed right-4 bottom-4 max-lg:bottom-22 z-40 flex w-[min(92vw,20rem)] flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
    >
      {calls.map((call) => (
        <li key={call.id} className="flex items-center gap-2" data-call-watched={call.id}>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{callerName(call, t('unknownCaller'))}</p>
            <p className="truncate text-xs text-muted-foreground">{t('transfer.ringingFor', { name: call.ringing_for ?? t('transfer.teammate') })}</p>
            {error?.id === call.id ? <p role="alert" className="text-xs text-destructive">{t(error.key)}</p> : null}
          </div>
          {canAnswer ? (
            <Button variant="outline" size="sm" data-testid="call-take-over" onClick={() => onTakeOver(call.id)}>
              <PhoneForwarded aria-hidden="true" />{t('transfer.takeOver')}
            </Button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
