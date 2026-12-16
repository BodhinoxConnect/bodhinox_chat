'use client';

// v1.3-o (API_LOGS_ENABLED, told by the server): the success rate on an endpoint's row, and Resend on a
// failed delivery in its log. Admins only.

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { RequireRole } from '@/components/auth/require-role';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';

/** By endpoint id: distinct recent deliveries, and how many got through. */
export type DeliveryStats = Record<string, { delivered: number; total: number }>;

export function WebhookSuccessRate({ stats }: { stats: DeliveryStats[string] | undefined }) {
  const t = useTranslations('Settings.webhooks');
  if (!stats?.total) return null;
  // Rounded down, so 100% is shown only when every delivery got through.
  const percent = Math.floor((stats.delivered / stats.total) * 100);
  return <>{` · ${t('successRate', { percent, delivered: stats.delivered, total: stats.total })}`}</>;
}

/** The message for each refusal `code` of the resend route. */
const REFUSALS: Record<string, 'alreadyQueued' | 'endpointOff' | 'blockedTarget'> = {
  already_queued: 'alreadyQueued', endpoint_off: 'endpointOff', blocked_target: 'blockedTarget',
};

export function WebhookResendButton({ endpointId, deliveryId, state, onQueued }: {
  endpointId: string;
  deliveryId: string;
  state: 'available' | 'queued';
  onQueued: () => void;
}) {
  const t = useTranslations('Settings.webhooks.resend');
  const [busy, setBusy] = useState(false);

  async function resend() {
    setBusy(true);
    try {
      const res = await authFetch(`/api/account/webhooks/${endpointId}/resend`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delivery_id: deliveryId }),
      });
      const payload = (await res.json().catch(() => ({}))) as { code?: string };
      if (res.ok) toast.success(t('success'));
      else toast.error(t(REFUSALS[payload.code ?? ''] ?? 'failed'));
      if (res.ok || payload.code === 'already_queued') onQueued();
    } catch {
      toast.error(t('failed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <RequireRole min="admin">
      <Button type="button" variant="outline" size="sm" className="shrink-0" title={t('hint')}
        disabled={busy || state === 'queued'} onClick={resend}>
        {busy && <Loader2 className="size-4 animate-spin" />}
        {state === 'queued' ? t('queued') : t('button')}
      </Button>
    </RequireRole>
  );
}
