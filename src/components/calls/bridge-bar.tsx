'use client';

// v2.0-h the call bar of the teammate who joined someone's live call: listen only (on at first), Leave, and End call once
// the call was handed to them. Same place and look as the call bar, which this member does not have.
import { useTranslations } from 'next-intl';
import { Ear, LogOut, Mic, PhoneOff } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { CallsSnapshot } from '@/lib/calls/call-controller';
import { formatDuration, useNow } from './call-bar';
import { callerName } from './incoming-call-banner';
import { useBridge } from './use-call-bridge';

export function BridgeBar({ bridges, invites, now: fixedNow }: Pick<CallsSnapshot, 'bridges' | 'invites'> & { now?: number }) {
  const t = useTranslations('Calls');
  const bridge = useBridge();
  const guest = bridge?.view.guest ?? null;
  const now = useNow(guest !== null, fixedNow);
  if (!bridge || !guest) return null;
  // Right after Join the last poll still lists this bridge as an invite, so both lists count.
  const recording = [...bridges, ...invites].some((item) => item.bridge_id === guest.bridgeId && item.recording === true);
  return (
    <div
      data-testid="bridge-bar" data-status={guest.joinedAt === null ? 'connecting' : 'joined'}
      className="fixed bottom-4 max-lg:bottom-[calc(var(--mobile-tabs,8px)+8px)] left-1/2 z-50 flex w-[min(94vw,34rem)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
    >
      <div className="min-w-0 flex-1">
        <p className="truncate font-medium">{callerName(guest.call, t('unknownCaller'))}</p>
        <p className="text-xs tabular-nums text-muted-foreground">
          {guest.joinedAt === null ? t('connecting') : formatDuration(now - guest.joinedAt)}
        </p>
        {recording ? (
          <p role="status" data-testid="bridge-recording-notice" className="flex items-center gap-1.5 text-xs">
            <span aria-hidden="true" className="size-2 rounded-full bg-red-600" />{t('bridge.recordingNotice')}
          </p>
        ) : null}
      </div>
      <Button variant="outline" size="sm" data-testid="bridge-listen-only" aria-pressed={guest.listenOnly} onClick={bridge.toggleListenOnly}>
        {guest.listenOnly ? <Ear aria-hidden="true" /> : <Mic aria-hidden="true" />}{t('bridge.listenOnly')}
      </Button>
      <Button variant="outline" size="sm" data-testid="bridge-leave" onClick={bridge.leave}>
        <LogOut aria-hidden="true" />{t('bridge.leave')}
      </Button>
      {guest.owner ? (
        <Button variant="destructive" size="sm" data-testid="bridge-end" disabled={guest.ending} onClick={bridge.endCall}>
          <PhoneOff aria-hidden="true" />{t('bridge.endCall')}
        </Button>
      ) : null}
    </div>
  );
}
