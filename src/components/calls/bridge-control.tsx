'use client';

// v2.0-h in the call bar of the member who holds the call: Add teammate, then who was invited or joined, with Hand over and
// Remove. After a hand-over this tab still carries the sound, so it says to keep it open. Nothing while the bridge is off.
import { useTranslations } from 'next-intl';
import { UserPlus } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { SendToMenu } from './send-to-menu';
import { useBridge } from './use-call-bridge';

export function BridgeControl({ callId }: { callId: string }) {
  const t = useTranslations('Calls');
  const bridge = useBridge();
  if (!bridge) return null;
  const host = bridge.view.hosting[callId];
  if (!host) {
    return (
      <SendToMenu
        callId={callId} label={t('bridge.addTeammate')} icon={<UserPlus aria-hidden="true" />} testId="call-add-teammate"
        onPick={(target) => bridge.invite(callId, { id: target.user_id, name: target.name })}
      />
    );
  }
  const name = host.peer.name ?? t('transfer.teammate');
  const joined = host.status === 'joined';
  return (
    <div className="order-last flex w-full items-center gap-2 border-t border-border/60 pt-2" data-call-bridge={host.handedOver ? 'handed-over' : host.status}>
      <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
        {host.handedOver ? <>{t('bridge.leads', { name })} {t('bridge.keepTabOpen')}</> : t(joined ? 'bridge.joined' : 'bridge.inviting', { name })}
      </p>
      {joined && !host.handedOver ? (
        <Button variant="outline" size="sm" data-testid="call-hand-over" onClick={() => bridge.handOver(callId)}>{t('bridge.handOver')}</Button>
      ) : null}
      <Button variant="ghost" size="sm" data-testid="call-bridge-remove" onClick={() => bridge.remove(callId)}>
        {t(joined ? 'bridge.remove' : 'bridge.cancel')}
      </Button>
    </div>
  );
}
