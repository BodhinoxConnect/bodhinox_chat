'use client';

// v2.0-b incoming WhatsApp call, drawn like Apple's newest call banner (Liquid Glass): a glass capsule that springs out of
// the top corner on a computer and spans the top of a phone, with round red Decline and green Answer buttons. Shown only
// through CallProvider (NEXT_PUBLIC_WHATSAPP_CALLING_ENABLED). Silence stops the ringtone and hides the call in this tab only.
import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { BellOff, Phone, PhoneForwarded } from 'lucide-react';

import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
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

/** Apple's round call buttons: solid colour, white handset, a faint light edge on top like the glass around them. */
const ROUND = 'inline-flex size-11 shrink-0 items-center justify-center rounded-full text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.35)] transition-[transform,background-color] duration-150 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-95 disabled:opacity-50';
/** The quiet text buttons under the caller: a soft tint on the glass instead of a box. */
const PILL = 'h-7 rounded-full border-0 bg-foreground/[0.06] px-2.5 text-xs shadow-none hover:bg-foreground/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]';

export function IncomingCallBanner({ calls, liveCount, busy, error, webrtcSupported, onAnswer, onDecline, onSilence, onSend }: IncomingCallBannerProps) {
  const t = useTranslations('Calls');
  const call = calls[0];
  if (!call) return null;
  const name = callerName(call, t('unknownCaller'));
  const working = busy.includes(call.id);
  const waiting = liveCount > 0;
  const canAnswer = webrtcSupported && liveCount < MAX_SESSIONS;
  const title = waiting ? t('callWaitingTitle') : t('incomingTitle');
  return (
    <div
      role="alertdialog"
      aria-live="assertive"
      aria-label={title}
      data-testid="incoming-call"
      className="call-glass text-foreground fixed inset-x-2 top-2 z-50 flex flex-col gap-1.5 p-2.5 sm:inset-x-auto sm:end-4 sm:top-4 sm:w-[24rem]"
    >
      <Ringtone quiet={waiting} />
      <div className="flex items-center gap-3">
        <div className="relative shrink-0">
          <Avatar className="size-11"><AvatarFallback className="bg-[#d9f5e3] font-semibold text-[#0f6e56] dark:bg-[#1e3a2e] dark:text-[#7fe0b0]">{initials(name)}</AvatarFallback></Avatar>
          <span aria-hidden="true" className="absolute -end-0.5 -bottom-0.5 size-4 rounded-full border-2 border-white/90 bg-[#25d366] dark:border-black/60" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] leading-tight font-semibold" data-testid="incoming-call-name">{name}</p>
          <p className="text-muted-foreground truncate text-xs">{title}</p>
          {call.number.label ? <p className="text-muted-foreground truncate text-xs">{t('onNumber', { label: call.number.label })}</p> : null}
        </div>
        <button
          type="button" data-testid="call-decline" onClick={() => onDecline(call.id)} disabled={working}
          aria-label={t('decline')} title={t('decline')} className={cn(ROUND, 'bg-[#ff3b30] hover:bg-[#ff3b30]/90')}
        >
          <Phone className="size-5 rotate-[135deg] fill-current" aria-hidden="true" />
        </button>
        {canAnswer ? (
          <button
            type="button" data-testid="call-answer" onClick={() => onAnswer(call.id)} disabled={working}
            aria-label={waiting ? t('holdAndAnswer') : t('answer')} title={waiting ? t('holdAndAnswer') : t('answer')}
            className={cn(ROUND, 'bg-[#34c759] hover:bg-[#34c759]/90')}
          >
            <Phone className="size-5 fill-current" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {error && error.id === call.id ? <p role="alert" className="text-destructive ps-14 text-xs">{t(error.key)}</p> : null}
      {!webrtcSupported ? <p className="text-muted-foreground ps-14 text-xs">{t('notSupported')}</p> : null}
      <div className="flex flex-wrap items-center gap-1.5 ps-14">
        <Button variant="ghost" size="sm" className={PILL} data-testid="call-silence" onClick={() => onSilence(call.id)} disabled={working}>
          <BellOff aria-hidden="true" />{t('silence')}
        </Button>
        <SendToMenu
          key={call.id} callId={call.id} label={t('transfer.sendTo')} icon={<PhoneForwarded aria-hidden="true" />} testId="call-send-to"
          className={PILL} disabled={working} onPick={(target) => onSend(call.id, [target.user_id])}
        />
      </div>
    </div>
  );
}
