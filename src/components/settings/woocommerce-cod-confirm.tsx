'use client';

// WooCodConfirm — one WooCommerce store's cash on delivery confirmation (v1.4-d), inside its row on the WooCommerce card:
// the on/off switch, what a cancel does in the shop, and whether the workspace's template has the two buttons it needs.
// The card shows it only while the server says the feature is available.

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { OptionSelect } from '@/components/ui/option-select';
import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';

export interface CodTemplate { name: string; yes_label: string | null; no_label: string | null; ready: boolean }
export interface CodStore { id: string; cod_confirm_enabled: boolean; cod_declined_status: 'on-hold' | 'cancelled' | null; cod_confirm_on_hold: boolean }

/** What the card needs from the list response; null while the server says the feature is not available. */
export const codOf = (payload: { cod_confirm_available?: boolean; cod_template?: CodTemplate | null }) =>
  (payload.cod_confirm_available === true ? { template: payload.cod_template ?? null } : null);

/** Saves one change and keeps the other settings. Null when it was not saved. */
export async function saveCod(store: CodStore, change: { enabled?: boolean; declinedStatus?: CodStore['cod_declined_status']; onHold?: boolean }): Promise<CodStore | null> {
  try {
    const res = await authFetch('/api/integrations/woocommerce', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: store.id, cod: { enabled: store.cod_confirm_enabled, declinedStatus: store.cod_declined_status, onHold: store.cod_confirm_on_hold, ...change } }),
    });
    const payload = (await res.json().catch(() => ({}))) as { store?: CodStore };
    return res.ok && payload.store ? payload.store : null;
  } catch {
    return null;
  }
}

export function WooCodConfirm({ store, template, onSaved }: {
  store: CodStore;
  template: CodTemplate | null;
  onSaved: (store: CodStore) => void;
}) {
  const t = useTranslations('Integrations.woocommerce.codConfirm');
  const [busy, setBusy] = useState(false);
  const declinedId = `woo-cod-declined-${store.id}`;

  async function save(change: Parameters<typeof saveCod>[1]) {
    setBusy(true);
    const saved = await saveCod(store, change);
    setBusy(false);
    if (!saved) {
      toast.error(t('saveFailed'));
      return;
    }
    onSaved(saved);
    toast.success(t('saved'));
  }

  return (
    <div className="space-y-2 pt-1">
      <div className="flex min-h-11 items-center justify-between gap-4 sm:min-h-9">
        <div className="min-w-0">
          <p className="text-foreground text-sm font-medium">{t('title')}</p>
          <p className="text-muted-foreground text-xs">{t('help')}</p>
        </div>
        <Switch checked={store.cod_confirm_enabled} disabled={busy} aria-label={t('title')} onCheckedChange={(enabled) => void save({ enabled })} />
      </div>
      {store.cod_confirm_enabled && (
        <>
          <div className="flex min-h-11 items-center justify-between gap-4 sm:min-h-9">
            <div className="min-w-0">
              <p className="text-foreground text-sm">{t('onHold')}</p>
              <p className="text-muted-foreground text-xs">{t('onHoldHelp')}</p>
            </div>
            <Switch checked={store.cod_confirm_on_hold} disabled={busy} aria-label={t('onHold')} onCheckedChange={(onHold) => void save({ onHold })} />
          </div>
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-2 sm:min-h-9">
            <label htmlFor={declinedId} className="text-foreground text-sm">{t('declined')}</label>
            <OptionSelect
              id={declinedId}
              fit
              disabled={busy}
              value={store.cod_declined_status ?? ''}
              onValueChange={(value) => void save({ declinedStatus: value === 'on-hold' || value === 'cancelled' ? value : null })}
              options={[
                { value: '', label: t('declinedNote') },
                { value: 'on-hold', label: t('declinedHold') },
                { value: 'cancelled', label: t('declinedCancel') },
              ]}
            />
          </div>
          {template?.ready ? (
            <p className="text-muted-foreground text-xs">{t('templateReady', { yes: template.yes_label ?? '', no: template.no_label ?? '' })}</p>
          ) : (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {t('templateMissing')} <Link href="/commerce/settings?section=notifications" className="underline">{t('templateLink')}</Link>
            </p>
          )}
          <p className="text-muted-foreground text-xs">
            {t('pluginNote')} <a href="/downloads/bodhinox-connect.zip" download className="text-primary hover:underline">{t('pluginLink')}</a>
          </p>
        </>
      )}
    </div>
  );
}
