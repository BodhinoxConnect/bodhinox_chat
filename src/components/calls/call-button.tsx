'use client';

// v2.0-c the phone button in a WhatsApp chat's header: call the customer, or first ask for permission. Renders nothing
// while the build switch is off, on other channels, and for members who may not take calls.
import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Phone } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { CallInfo } from '@/lib/calls/call-controller';
import { useCalls } from './call-provider';
import { PermissionDialog } from './permission-dialog';
import { reasonKey } from './permission-text';
import { useCallPermission, type CallPermissionState } from './use-call-permission';

export function CallButton({ conversationId, channel, contact }: {
  conversationId: string; channel: string; contact: { id: string; name?: string | null; phone?: string | null };
}) {
  const { state, refresh } = useCallPermission(conversationId, channel);
  const calls = useCalls();
  const [asking, setAsking] = useState(false);
  const [placing, setPlacing] = useState(false);
  if (!state || !calls) return null;

  const call = async () => {
    const info: Pick<CallInfo, 'contact' | 'number'> = {
      contact: { id: contact.id, name: contact.name ?? null, phone: contact.phone ?? null }, number: state.number,
    };
    setPlacing(true);
    await calls.call(conversationId, info, state.ice_servers ?? []);
    setPlacing(false);
    await refresh();
  };
  return (
    <>
      <CallButtonView state={state} inCall={placing || calls.sessions.length > 0} onCall={() => void call()} onAsk={() => setAsking(true)} />
      <PermissionDialog key={conversationId} conversationId={conversationId} state={state} open={asking} onOpenChange={setAsking} onDone={refresh} />
    </>
  );
}

/** The button itself, from a loaded state. Without permission it opens the request instead of calling. */
export function CallButtonView({ state, inCall, onCall, onAsk }: {
  state: CallPermissionState; inCall: boolean; onCall: () => void; onAsk: () => void;
}) {
  const t = useTranslations('Calls');
  const label = t(state.call_back ? 'outbound.callBack' : 'outbound.call');
  const ask = !inCall && state.call_block === 'no_permission';
  const reason = inCall ? t('outbound.inCall') : state.call_block ? t(`permission.${reasonKey(state.call_block)}`) : null;
  const title = reason ? `${label}. ${reason}` : label;
  return (
    <Button
      type="button" variant="outline" size="icon-sm" data-testid="call-button" data-call-block={inCall ? 'in_call' : state.call_block ?? undefined}
      aria-label={title} title={title} disabled={reason !== null && !ask} onClick={ask ? onAsk : onCall}
      className={ask ? 'text-muted-foreground rounded-full' : 'rounded-full'}
    >
      <Phone aria-hidden="true" />
    </Button>
  );
}
