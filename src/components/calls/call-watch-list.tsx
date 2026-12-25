'use client';

// v2.0-h for owners and admins: ringing calls that ring for someone else, with "Take over". Quiet on purpose: no ringtone.
// fix-j: it can be closed (this tab only; a new call shows it again) and is one line on a phone until opened.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, ChevronUp, PhoneForwarded, X } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { BannerErrorKey, WatchedInfo } from '@/lib/calls/call-controller';
import { cn } from '@/lib/utils';
import { callerName } from './incoming-call-banner';

type WatchError = { id: string; key: BannerErrorKey } | null;

/** What was closed in this tab: the call ids, and the error on screen at that moment. */
export type WatchClosed = { dismissed: string[]; error: WatchError };
export const NOTHING_CLOSED: WatchClosed = { dismissed: [], error: null };

/** The calls to list: not the closed ones, unless a Take over of one of them has failed since the box was closed. */
export function visibleWatched(calls: WatchedInfo[], closed: WatchClosed, error: WatchError): WatchedInfo[] {
  const failedId = error && error !== closed.error ? error.id : null;
  return calls.filter((call) => !closed.dismissed.includes(call.id) || call.id === failedId);
}

/** Closing the box closes every call it lists. */
export function closeWatched(closed: WatchClosed, visible: WatchedInfo[], error: WatchError): WatchClosed {
  return { dismissed: [...new Set([...closed.dismissed, ...visible.map((call) => call.id)])], error };
}

type WatchListProps = { calls: WatchedInfo[]; canAnswer: boolean; error: WatchError; onTakeOver: (id: string) => void };

export function CallWatchList({ calls, error, ...rest }: WatchListProps) {
  const [closed, setClosed] = useState(NOTHING_CLOSED);
  const visible = visibleWatched(calls, closed, error);
  if (!visible.length) return null;
  return <WatchBox {...rest} calls={visible} error={error} onClose={() => setClosed(closeWatched(closed, visible, error))} />;
}

/** Holds the open state only while there is something to list, so the next call starts as one line again. */
function WatchBox(props: WatchListProps & { onClose: () => void }) {
  const [expanded, setExpanded] = useState(false);
  return <CallWatchListView {...props} expanded={expanded} onToggle={() => setExpanded((open) => !open)} />;
}

export function CallWatchListView({ calls, canAnswer, error, expanded, onToggle, onClose, onTakeOver }: {
  calls: WatchedInfo[]; canAnswer: boolean; error: WatchError;
  /** Phones only: from the sm breakpoint up the list always shows. */
  expanded: boolean;
  onToggle: () => void; onClose: () => void; onTakeOver: (id: string) => void;
}) {
  const t = useTranslations('Calls');
  return (
    <div
      data-testid="call-watch-list"
      className="fixed right-4 bottom-4 max-lg:bottom-[calc(var(--mobile-tabs,8px)+8px)] z-40 flex w-[min(92vw,20rem)] flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
    >
      <div className="flex items-center gap-2">
        <PhoneForwarded aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm sm:hidden">{t('transfer.watchingCount', { count: calls.length })}</span>
        <span aria-hidden="true" className="hidden flex-1 sm:block" />
        <Button
          variant="ghost" size="icon-sm" className="sm:hidden" data-testid="call-watch-toggle"
          aria-expanded={expanded} aria-label={t(expanded ? 'transfer.hide' : 'transfer.show')} onClick={onToggle}
        >
          {expanded ? <ChevronDown aria-hidden="true" /> : <ChevronUp aria-hidden="true" />}
        </Button>
        <Button variant="ghost" size="icon-sm" data-testid="call-watch-close" aria-label={t('transfer.close')} onClick={onClose}>
          <X aria-hidden="true" />
        </Button>
      </div>
      {!expanded && error && calls.some((call) => call.id === error.id)
        ? <p role="alert" className="text-xs text-destructive sm:hidden">{t(error.key)}</p> : null}
      <ul className={cn(expanded ? 'flex' : 'hidden sm:flex', 'flex-col gap-2')}>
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
    </div>
  );
}
