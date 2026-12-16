'use client';

// v2.0-b incoming WhatsApp call pill, fixed at the top centre of the dashboard. Shown only through CallProvider
// (NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED). Silence stops the ringtone and hides the call in this tab only.
import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { BellOff, Phone, PhoneForwarded, PhoneOff } from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import type { BannerErrorKey, CallInfo } from '@/lib/calls/call-controller';
import { MAX_SESSIONS } from '@/lib/calls/limits';
import { SendToMenu } from './send-to-menu';

export const RINGTONE_SRC = '/sounds/call-ring.wav';

export interface IncomingCallBannerProps {
  calls: CallInfo[];
  liveCount: number;
  busy: string[];
  error: { id: string; key: BannerErrorKey } | null;
  webrtcSupported: boolean;
  onAnswer: (id: string) => void;
  onDecline: (id: string) => void;
  onSilence: (id: string) => void;
  /** v2.0-h: ring these teammates instead. */
  onSend: (id: string, userIds: string[]) => void;
}

export function callerName(call: CallInfo, unknown: string): string {
  return call.contact?.name || call.contact?.phone || unknown;
}

function initials(name: string): string {
  const parts = name.replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  return (parts.slice(0, 2).map((p) => p[0]).join('') || '#').toUpperCase();
}

function Ringtone({ quiet }: { quiet: boolean }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = ref.current;
    if (!audio) return;
    audio.volume = quiet ? 0.3 : 1;
    // Autoplay policy may refuse until the user has interacted with the page; the banner still shows.
    void Promise.resolve(audio.play()).catch(() => {});
    return () => audio.pause();
  }, [quiet]);
  return <audio ref={ref} loop src={RINGTONE_SRC} className="hidden" aria-hidden="true" />;
}

export function IncomingCallBanner({ calls, liveCount, busy, error, webrtcSupported, onAnswer, onDecline, onSilence, onSend }: IncomingCallBannerProps) {
  const t = useTranslations('Calls');
  const call = calls[0];
  if (!call) return null;
  const name = callerName(call, t('unknownCaller'));
  const working = busy.includes(call.id);
  const waiting = liveCount > 0;
  const canAnswer = webrtcSupported && liveCount < MAX_SESSIONS;
  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      aria-label={waiting ? t('callWaitingTitle') : t('incomingTitle')}
      data-testid="incoming-call"
      className="fixed left-1/2 top-3 z-50 flex w-[min(92vw,28rem)] -translate-x-1/2 flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl"
    >
      <Ringtone quiet={waiting} />
      <div className="flex items-center gap-3">
        <Avatar><AvatarFallback>{initials(name)}</AvatarFallback></Avatar>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">{waiting ? t('callWaitingTitle') : t('incomingTitle')}</p>
          <p className="truncate font-medium" data-testid="incoming-call-name">{name}</p>
          {call.number.label ? <p className="truncate text-xs text-muted-foreground">{t('onNumber', { label: call.number.label })}</p> : null}
        </div>
      </div>
      {error && error.id === call.id ? <p role="alert" className="text-xs text-destructive">{t(error.key)}</p> : null}
      {!webrtcSupported ? <p className="text-xs text-muted-foreground">{t('notSupported')}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" data-testid="call-silence" onClick={() => onSilence(call.id)} disabled={working}>
          <BellOff aria-hidden="true" />{t('silence')}
        </Button>
        <SendToMenu
          key={call.id} callId={call.id} label={t('transfer.sendTo')} icon={<PhoneForwarded aria-hidden="true" />} testId="call-send-to"
          disabled={working} onPick={(target) => onSend(call.id, [target.user_id])}
        />
        <Button variant="destructive" size="sm" data-testid="call-decline" onClick={() => onDecline(call.id)} disabled={working}>
          <PhoneOff aria-hidden="true" />{t('decline')}
        </Button>
        {canAnswer ? (
          <Button size="sm" data-testid="call-answer" onClick={() => onAnswer(call.id)} disabled={working}>
            <Phone aria-hidden="true" />{waiting ? t('holdAndAnswer') : t('answer')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
