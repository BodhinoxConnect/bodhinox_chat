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

/** The calls to list: not the closed ones, unless a Take over of one of them has just failed. */
export function visibleWatched(calls: WatchedInfo[], dismissed: string[], errorId: string | null): WatchedInfo[] {
  return calls.filter((call) => !dismissed.includes(call.id) || call.id === errorId);
}

export function CallWatchList({ calls, canAnswer, error, onTakeOver }: {
  calls: WatchedInfo[]; canAnswer: boolean; error: WatchError; onTakeOver: (id: string) => void;
}) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [closedError, setClosedError] = useState<WatchError>(null);
  const [expanded, setExpanded] = useState(false);
  // An error that was on screen when the box was closed does not bring it back; a new one does.
  const visible = visibleWatched(calls, dismissed, error && error !== closedError ? error.id : null);
  if (!visible.length) return null;
  return (
    <CallWatchListView
      calls={visible} canAnswer={canAnswer} error={error} expanded={expanded} onTakeOver={onTakeOver}
      onToggle={() => setExpanded((open) => !open)}
      onClose={() => {
        setDismissed((ids) => [...new Set([...ids, ...visible.map((call) => call.id)])]);
        setClosedError(error);
        setExpanded(false);
      }}
    />
  );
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
      className="fixed right-4 bottom-4 z-40 flex w-[min(92vw,20rem)] flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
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
