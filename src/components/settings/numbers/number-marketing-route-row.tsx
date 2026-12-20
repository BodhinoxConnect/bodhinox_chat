'use client';

// v1.4-e: "Optimised marketing delivery" under a connected number in Settings → WhatsApp numbers. Loads its own small
// GET and renders nothing while the server switch is off (404). Only admins can change anything.

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { MarketingRouteView } from '@/lib/whatsapp/marketing-route';
import type { WhatsAppNumberDto } from './use-whatsapp-numbers';

interface Props {
  number: Pick<WhatsAppNumberDto, 'id' | 'status' | 'removed'>;
  canEdit: boolean;
  /** Show the long explanations; only the first connected number does, so they are not repeated per number. */
  explain?: boolean;
}

type Change = { enabled?: boolean; activity_sharing?: boolean };

export function NumberMarketingRouteRow(props: Props) {
  if (props.number.removed || props.number.status !== 'connected') return null;
  return <MarketingRouteRow {...props} />;
}

function MarketingRouteRow({ number, canEdit, explain = true }: Props) {
  const t = useTranslations('whatsappNumbers.marketingRoute');
  const [view, setView] = useState<MarketingRouteView | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/whatsapp/numbers/${encodeURIComponent(number.id)}/marketing-route`;

  const load = useCallback(async () => {
    const response = await authFetch(url, { cache: 'no-store' }).catch(() => null);
    if (!response?.ok) return;
    const data = (await response.json().catch(() => null)) as { marketing_route?: MarketingRouteView } | null;
    if (data?.marketing_route) setView(data.marketing_route);
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  async function send(method: 'PUT' | 'POST', body?: Change) {
    setBusy(true);
    try {
      const response = await authFetch(url, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      const data = (await response.json().catch(() => null)) as { marketing_route?: MarketingRouteView; error?: string } | null;
      if (!response.ok || !data?.marketing_route) {
        toast.error(data?.error || t('saveFailed'));
        return;
      }
      setView(data.marketing_route);
      toast.success(t(method === 'PUT' ? 'saved' : 'checked'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (!view) return null;
  return <MarketingRouteRowView view={view} canEdit={canEdit} busy={busy} explain={explain} onChange={(change) => void send('PUT', change)} onCheck={() => void send('POST')} />;
}

/** Which status line to show. On and onboarded but not active can only be the 24-hour pause after a refusal. */
export function marketingRouteStatus(view: MarketingRouteView): 'onboarded' | 'eligible' | 'unknown' | 'refused' {
  if (view.status === null) return 'unknown';
  if (view.status !== 'ONBOARDED') return 'eligible';
  return view.enabled && !view.active ? 'refused' : 'onboarded';
}

/** The lines themselves, from a loaded state (no fetching). */
export function MarketingRouteRowView({ view, canEdit, busy, explain = true, onChange, onCheck }: {
  view: MarketingRouteView; canEdit: boolean; busy: boolean; explain?: boolean; onChange: (change: Change) => void; onCheck: () => void;
}) {
  const t = useTranslations('whatsappNumbers.marketingRoute');
  const status = marketingRouteStatus(view);
  return (
    // Two settings rows, like the calls row above: the name and grey notes on the left, Check and the switch on the right.
    <div data-testid="whatsapp-number-marketing-route" className="divide-y divide-separator text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
        <div className="min-w-0 flex-[1_1_16rem] space-y-0.5">
          <p className="text-sm text-foreground">{t('title')}</p>
          {explain && <p>{t('description')}</p>}
          <p role="status" data-testid="whatsapp-number-marketing-route-status" className={status === 'onboarded' ? undefined : 'text-amber-600 dark:text-amber-400'}>
            {/* After the first number, Meta's pending answer is said in a few words. */}
            {status === 'unknown' && !explain ? t('status.unknownShort') : t(`status.${status}`)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {/* Check asks Meta again; once Meta has confirmed the number there is nothing to check. */}
          {canEdit && status !== 'onboarded' && (
            <Button size="sm" variant="outline" className="h-7" disabled={busy} onClick={onCheck}>{t('check')}</Button>
          )}
          <Switch aria-label={t('title')} checked={view.enabled} disabled={!canEdit || busy} onCheckedChange={(enabled) => onChange({ enabled })} />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
        <div className="min-w-0 flex-[1_1_16rem] space-y-0.5">
          <p className="text-sm text-foreground">{t('activitySharing')}</p>
          {explain && <p>{t('activitySharingHelp')}</p>}
        </div>
        <Switch aria-label={t('activitySharing')} checked={view.activity_sharing} disabled={!canEdit || busy}
          onCheckedChange={(activity_sharing) => onChange({ activity_sharing })} />
      </div>
    </div>
  );
}
