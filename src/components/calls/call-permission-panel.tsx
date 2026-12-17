'use client';

// v2.0-c the customer's call permission in the contact panel: a status chip, "Ask permission" and "Check with WhatsApp".
// Renders nothing while the build switch is off, on other channels and for members who may not take calls.
import { useState } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Phone } from 'lucide-react';
import { toast } from 'sonner';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { PermissionStatus } from '@/lib/whatsapp/calling/permissions';
import { PermissionDialog } from './permission-dialog';
import { reasonKey } from './permission-text';
import { useCallPermission, type CallPermissionState } from './use-call-permission';

export function PermissionChip({ status, expiresAt }: { status: PermissionStatus; expiresAt: string | null }) {
  const t = useTranslations('Calls.permission');
  const format = useFormatter();
  return (
    <Badge variant="outline" data-call-permission={status}>
      <Phone aria-hidden="true" />
      {status === 'granted' && expiresAt
        ? t('chip.grantedUntil', { date: format.dateTime(new Date(expiresAt), { dateStyle: 'medium' }) }) : t(`chip.${status}`)}
    </Badge>
  );
}

export function CallPermissionPanel({ conversationId, channel }: { conversationId: string; channel: string }) {
  const t = useTranslations('Calls.permission');
  const { state, refresh, set } = useCallPermission(conversationId, channel);
  const [asking, setAsking] = useState(false);
  const [checking, setChecking] = useState(false);
  if (!state?.enabled) return null;

  const check = async () => {
    setChecking(true);
    const response = await authFetch('/api/calls/permissions/check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversation_id: conversationId }),
    }).catch(() => null);
    const data = await response?.json().catch(() => null) as (CallPermissionState & { code?: string }) | null | undefined;
    setChecking(false);
    if (response?.ok && data) set(data);
    else toast.error(t(reasonKey(data?.code ?? 'check_failed')));
  };
  return (
    <>
      <CallPermissionPanelView state={state} checking={checking} onAsk={() => setAsking(true)} onCheck={() => void check()} />
      <PermissionDialog key={conversationId} conversationId={conversationId} state={state} open={asking} onOpenChange={setAsking} onDone={refresh} />
    </>
  );
}

/** The panel from a loaded state (no fetching). */
export function CallPermissionPanelView({ state, checking, onAsk, onCheck }: {
  state: CallPermissionState; checking: boolean; onAsk: () => void; onCheck: () => void;
}) {
  const t = useTranslations('Calls.permission');
  return (
    <div data-testid="call-permission-panel" className="mt-2 flex flex-wrap items-center justify-center gap-1.5">
      <PermissionChip status={state.status} expiresAt={state.expires_at} />
      {state.status !== 'granted' && (
        <Button
          type="button" size="sm" variant="secondary" className="h-7" data-testid="call-permission-ask" disabled={!state.can_request}
          title={state.request_block ? t(reasonKey(state.request_block)) : undefined} onClick={onAsk}
        >
          {t('ask')}
        </Button>
      )}
      <Button type="button" size="sm" variant="link" className="h-7 px-1" data-testid="call-permission-check" disabled={checking} onClick={onCheck}>
        {t('check')}
      </Button>
    </div>
  );
}
