'use client';

// v1.3-o (API_LOGS_ENABLED, told by the server): the success rate on an endpoint's row, Resend on a failed
// delivery in its log, and the stored failed deliveries that already left the log. Admins only.

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { RequireRole } from '@/components/auth/require-role';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import type { StoredFailedDelivery } from '@/lib/webhooks/failed-payloads';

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

/** Failed deliveries that newer attempts pushed out of the log but that can still be sent again. */
export function StoredDeliveries({ endpointId, rows, formatTime, onQueued }: {
  endpointId: string;
  rows: StoredFailedDelivery[];
  formatTime: (iso: string) => string;
  onQueued: (deliveryId: string) => void;
}) {
  const t = useTranslations('Settings.webhooks.resend');
  if (!rows.length) return null;
  return (
    <section className="space-y-1">
      <h3 className="text-foreground text-sm font-medium">{t('storedTitle')}</h3>
      <p className="text-muted-foreground text-xs">{t('storedHint')}</p>
      <ul className="divide-border max-h-80 divide-y overflow-y-auto text-xs">
        {rows.map((row) => (
          <li key={row.delivery_id} className="flex flex-wrap items-center gap-2 py-2">
            <span className="text-foreground font-mono">{row.event}</span>
            <span className="text-muted-foreground min-w-0 truncate font-mono">{row.delivery_id}</span>
            <WebhookResendButton endpointId={endpointId} deliveryId={row.delivery_id} state={row.resend}
              onQueued={() => onQueued(row.delivery_id)} />
            <span className="text-muted-foreground ms-auto shrink-0">{formatTime(row.created_at)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
