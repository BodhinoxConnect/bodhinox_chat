'use client';

// v2.0-b live-call pill, fixed at the bottom centre of the dashboard shell so it survives page changes. Shows the
// active call (timer, mute, hold, end), a second row for a held call (swap, end), connection chips, and the
// lost-call bar: a call of mine the server still has open with no session in any tab of this browser.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Mic, MicOff, Pause, Play, PhoneOff, Repeat } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { MineInfo, SessionView } from '@/lib/calls/call-controller';
import { callerName } from './incoming-call-banner';
import { BridgeControl } from './bridge-control';
import { RecordingControl } from './recording-control';
import { useBridge } from './use-call-bridge';

export interface CallBarProps {
  sessions: SessionView[];
  lost: MineInfo[];
  ending: string[];
  now?: number;
  onEnd: (id: string) => void;
  onMute: (id: string) => void;
  onHold: (id: string) => void;
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function useNow(enabled: boolean, initial?: number): number {
  const [now, setNow] = useState(() => initial ?? Date.now());
  useEffect(() => {
    if (!enabled || initial !== undefined) return;
    const handle = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(handle);
  }, [enabled, initial]);
  return initial ?? now;
}

export function CallBar({ sessions, lost, ending, now: fixedNow, onEnd, onMute, onHold }: CallBarProps) {
  const t = useTranslations('Calls');
  const now = useNow(sessions.length > 0, fixedNow);
  const bridge = useBridge();
  if (!sessions.length && !lost.length) return null;
  const active = sessions.find((s) => !s.held) ?? sessions[0];
  const held = sessions.filter((s) => s !== active);
  // v2.0-h: a teammate on or joining this call. No Hold then: it would leave them alone with the customer (taking another call
  // still holds this one; Resume, Hand over and Remove stay available). After a hand-over our microphone is off.
  const hosting = active ? bridge?.view.hosting[active.id] : undefined;
  const status = (s: SessionView) => s.held ? t('onHold')
    : s.status === 'live' && s.acceptedAt !== null ? formatDuration(now - s.acceptedAt) : t(s.call.direction === 'outbound' ? 'outbound.calling' : 'connecting');
  return (
    <div
      data-testid="call-bar"
      className="fixed bottom-4 max-lg:bottom-[calc(var(--mobile-tabs,8px)+8px)] left-1/2 z-50 flex w-[min(94vw,34rem)] -translate-x-1/2 flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
    >
      {active ? (
        <div className="flex flex-wrap items-center gap-2" data-testid="call-bar-active" data-status={active.status}>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{callerName(active.call, t('unknownCaller'))}</p>
            <p className="text-xs tabular-nums text-muted-foreground" data-testid="call-timer">{status(active)}</p>
          </div>
          <RecordingControl callId={active.id} />
          {active.quality === 'weak' ? <Badge variant="outline" data-testid="call-weak">{t('weakConnection')}</Badge> : null}
          {active.audioFailed ? <Badge variant="destructive" data-testid="call-audio-failed">{t('audioFailed')}</Badge> : null}
          <Button
            variant="outline" size="icon-sm" data-testid="call-mute" aria-pressed={active.muted}
            aria-label={active.muted ? t('unmute') : t('mute')} title={active.muted ? t('unmute') : t('mute')}
            onClick={() => onMute(active.id)} disabled={hosting?.handedOver}
          >
            {active.muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
          </Button>
          <Button
            variant="outline" size="icon-sm" data-testid="call-hold" aria-pressed={active.held}
            aria-label={active.held ? t('resume') : t('hold')} title={active.held ? t('resume') : t('hold')}
            onClick={() => onHold(active.id)} disabled={!!hosting && !active.held}
          >
            {active.held ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
          </Button>
          <Button
            variant="destructive" size="sm" data-testid="call-end" disabled={ending.includes(active.id)}
            onClick={() => onEnd(active.id)}
          >
            <PhoneOff aria-hidden="true" />{t('end')}
          </Button>
          {active.status === 'live' ? <BridgeControl callId={active.id} /> : null}
        </div>
      ) : null}
      {held.map((s) => (
        <div key={s.id} className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2" data-testid="call-bar-held">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm">{callerName(s.call, t('unknownCaller'))}</p>
            <p className="text-xs text-muted-foreground">{t('onHold')}</p>
          </div>
          <RecordingControl callId={s.id} />
          <Button variant="outline" size="sm" data-testid="call-swap" onClick={() => onHold(s.id)}>
            <Repeat aria-hidden="true" />{t('swap')}
          </Button>
          <Button variant="destructive" size="sm" disabled={ending.includes(s.id)} onClick={() => onEnd(s.id)} aria-label={t('end')}>
            <PhoneOff aria-hidden="true" />
          </Button>
          {bridge?.view.hosting[s.id] ? <BridgeControl callId={s.id} /> : null}
        </div>
      ))}
      {lost.map((call) => (
        <div key={call.id} role="alert" className="flex items-center gap-2" data-testid="call-lost">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{t('lostCallTitle')}</p>
            <p className="truncate text-xs text-muted-foreground">{callerName(call, t('unknownCaller'))}</p>
          </div>
          <Button variant="destructive" size="sm" data-testid="call-lost-end" disabled={ending.includes(call.id)} onClick={() => onEnd(call.id)}>
            <PhoneOff aria-hidden="true" />{t('lostCallEnd')}
          </Button>
        </div>
      ))}
    </div>
  );
}
