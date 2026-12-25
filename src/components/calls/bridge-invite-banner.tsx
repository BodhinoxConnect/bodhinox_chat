'use client';

// v2.0-h a teammate asks this member to join a live call. Sounds once (it is not a ringing customer) and goes away after the
// 60 seconds the invite lasts.
import { useTranslations } from 'next-intl';
import { Headphones } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { BridgeInviteInfo, CallsSnapshot } from '@/lib/calls/call-controller';
import { cn } from '@/lib/utils';
import { useNow } from './call-bar';
import { callerName, RINGTONE_SRC } from './incoming-call-banner';
import { useBridge } from './use-call-bridge';

export function BridgeInviteBanner({ invites, below, now: fixedNow }: {
  invites: CallsSnapshot['invites'];
  /** An incoming call is shown in the same place. */
  below: boolean;
  now?: number;
}) {
  const t = useTranslations('Calls');
  const bridge = useBridge();
  const now = useNow(invites.length > 0, fixedNow);
  const invite: BridgeInviteInfo | undefined = bridge && !bridge.view.guest
    ? invites.find((item) => !bridge.view.handled.includes(item.bridge_id) && Date.parse(item.expires_at) > now) : undefined;
  if (!bridge || !invite) return null;
  const title = t('bridge.inviteTitle', { from: invite.from.name ?? t('transfer.teammate'), caller: callerName(invite.call, t('unknownCaller')) });
  const busy = bridge.view.joining !== null;
  const error = bridge.view.error?.bridgeId === invite.bridge_id ? bridge.view.error.key : null;
  return (
    <div
      role="alertdialog" aria-live="assertive" aria-label={title} data-testid="bridge-invite"
      className={cn(
        'fixed left-1/2 z-50 flex w-[min(92vw,28rem)] -translate-x-1/2 flex-col gap-2 rounded-2xl border border-border/60 bg-popover/90 p-3 text-popover-foreground shadow-lg backdrop-blur-xl',
        below ? 'top-44' : 'top-3',
      )}
    >
      <audio key={invite.bridge_id} autoPlay src={RINGTONE_SRC} className="hidden" aria-hidden="true" />
      <p className="font-medium">{title}</p>
      {invite.recording ? (
        <p role="status" data-testid="bridge-recording-notice" className="flex items-center gap-1.5 text-xs">
          <span aria-hidden="true" className="size-2 rounded-full bg-red-600" />{t('bridge.recordingNotice')}
        </p>
      ) : null}
      {error ? <p role="alert" className="text-xs text-destructive">{t(error === 'micDenied' ? 'bridge.micDenied' : 'micMissing')}</p> : null}
      <div className="flex items-center justify-end gap-2">
        <span className="flex-1 text-xs tabular-nums text-muted-foreground">
          {t('bridge.secondsLeft', { s: Math.max(0, Math.ceil((Date.parse(invite.expires_at) - now) / 1000)) })}
        </span>
        <Button variant="ghost" size="sm" data-testid="bridge-decline" disabled={busy} onClick={() => bridge.decline(invite)}>{t('bridge.decline')}</Button>
        <Button size="sm" data-testid="bridge-join" disabled={busy} onClick={() => bridge.join(invite)}>
          <Headphones aria-hidden="true" />{t('bridge.join')}
        </Button>
      </div>
    </div>
  );
}
