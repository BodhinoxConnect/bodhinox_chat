'use client';

// WooCommerceCard — Settings → connect a WooCommerce store and choose which
// WhatsApp template each order event sends. Admin only (the routes refuse
// everyone else). The webhook secret is shown once, right after connecting,
// together with the delivery URL to paste into WooCommerce.

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Copy, Download, Loader2, ShoppingBag, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button, buttonVariants } from '@/components/ui/button';
import { PageLoading } from '@/components/ui/page-loading';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RequireRole } from '@/components/auth/require-role';
import { authFetch } from '@/lib/auth/client';
import { storeOrderTriggersOn } from '@/lib/commerce/store-order';
import type { CommerceEventName } from '@/lib/commerce/event-rules';
import { CommerceFollowupsEditor } from './commerce-followups-editor';
import { CommerceRulesEditor } from './commerce-rules-editor';
import { codOf, WooCodConfirm, type CodTemplate } from './woocommerce-cod-confirm';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu, SettingsRow } from './settings-row';

interface WooStore {
  id: string;
  store_url: string;
  consent_meta_key: string | null;
  connected_at: string;
  delivery_url: string;
  cod_confirm_enabled: boolean;
  cod_declined_status: 'on-hold' | 'cancelled' | null;
}

const WOO_EVENTS: CommerceEventName[] = ['order_created', 'order_paid', 'order_fulfilled', 'order_cancelled'];
const WOO_FIELDS = [
  'customer_name', 'order_number', 'order_id', 'order_status', 'total', 'currency', 'item_count',
  'payment_method', 'payment_url', 'store_url',
];
// With WOOCOMMERCE_CART_ENABLED (the server says so): carts sent by our WordPress plugin.
const WOO_CART_EVENTS: CommerceEventName[] = [...WOO_EVENTS, 'checkout_abandoned'];
const WOO_CART_FIELDS = [...WOO_FIELDS, 'checkout_url', 'first_item'];

export function WooCommerceCard() {
  return (
    <RequireRole min="admin">
      <WooCommerceCardInner />
    </RequireRole>
  );
}

function WooCommerceCardInner() {
  const t = useTranslations('Integrations.woocommerce');
  const tRules = useTranslations('Integrations.commerceRules');
  const confirm = useConfirm();
  const [stores, setStores] = useState<WooStore[]>([]);
  const [cartEnabled, setCartEnabled] = useState(false);
  // v1.4-d: null while the server says the switch is off.
  const [cod, setCod] = useState<{ template: CodTemplate | null } | null>(null);
  const [rulesVersion, setRulesVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [storeUrl, setStoreUrl] = useState('');
  const [consentKey, setConsentKey] = useState('');
  const [created, setCreated] = useState<{ store: WooStore; webhookSecret: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/integrations/woocommerce', { cache: 'no-store' });
      const payload = (await res.json().catch(() => ({}))) as {
        stores?: WooStore[]; cart_enabled?: boolean; cod_confirm_available?: boolean; cod_template?: CodTemplate | null;
      };
      if (!res.ok) {
        toast.error(t('loadFailed'));
        return;
      }
      setStores(payload.stores ?? []);
      setCartEnabled(payload.cart_enabled === true);
      setCod(codOf(payload));
    } catch {
      toast.error(t('loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function connect() {
    setBusy(true);
    try {
      const res = await authFetch('/api/integrations/woocommerce', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeUrl, consentMetaKey: consentKey.trim() || null }),
      });
      const payload = (await res.json().catch(() => ({}))) as {
        store?: WooStore; webhookSecret?: string; code?: string;
      };
      if (!res.ok || !payload.store || !payload.webhookSecret) {
        toast.error(payload.code && t.has(`errors.${payload.code}`) ? t(`errors.${payload.code}`) : t('connectFailed'));
        return;
      }
      setCreated({ store: payload.store, webhookSecret: payload.webhookSecret });
      setStores((prev) => [...prev, payload.store!]);
      setStoreUrl('');
      setConsentKey('');
    } catch {
      toast.error(t('connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function disconnect(id: string) {
    if (!(await confirm({ title: t('disconnectConfirm'), confirmLabel: t('disconnect'), destructive: true }))) return;
    setBusy(true);
    try {
      const res = await authFetch(`/api/integrations/woocommerce?id=${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok && res.status !== 404) {
        toast.error(t('disconnectFailed'));
        return;
      }
      setStores((prev) => prev.filter((s) => s.id !== id));
      toast.success(t('disconnected'));
    } catch {
      toast.error(t('disconnectFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t('copied'));
    } catch {
      toast.error(t('copyFailed'));
    }
  }

  return (
    <section>
      {loading ? (
        <SettingsGroup title={t('title')}><SettingsBlock><PageLoading rows={2} /></SettingsBlock></SettingsGroup>
      ) : (
        <div className="space-y-6">
          {stores.length > 0 && (
            <SettingsGroup title={t('title')} footer={t('description')}>
              {stores.map((store) => (
                <div key={store.id} className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-2 px-4 py-3')}>
                  <div className="flex min-h-11 items-center justify-between gap-3 sm:min-h-9">
                    <div className="flex min-w-0 items-center gap-2">
                      <ShoppingBag className="text-muted-foreground h-4 w-4 shrink-0" />
                      <span className="text-foreground truncate text-sm font-medium">{store.store_url}</span>
                    </div>
                    <SettingsMoreMenu actions={[
                      { label: t('disconnect'), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void disconnect(store.id) },
                    ]} />
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1 text-xs">{store.delivery_url}</code>
                    <Button variant="outline" size="icon" className="size-11 sm:size-8" onClick={() => void copy(store.delivery_url)} aria-label={t('copyUrl')}>
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    {store.consent_meta_key
                      ? t('consentKeySet', { key: store.consent_meta_key })
                      : t('consentKeyNone')}
                  </p>
                  {cod && (
                    <WooCodConfirm
                      store={store}
                      template={cod.template}
                      onSaved={(saved) => setStores((prev) => prev.map((s) => (s.id === saved.id ? { ...s, ...saved } : s)))}
                    />
                  )}
                </div>
              ))}
              {storeOrderTriggersOn() && (
                <SettingsBlock>
                  <p className="text-muted-foreground text-xs">
                    {t('ordersSaved')} <Link href="/commerce/orders" className="text-primary hover:underline">{t('ordersLink')}</Link>
                  </p>
                </SettingsBlock>
              )}
            </SettingsGroup>
          )}

          {/* With no store yet this is the WooCommerce card; Connect sits under the fields it submits. */}
          <SettingsGroup
            title={stores.length === 0 ? t('title') : t('connectTitle')}
            footer={stores.length === 0 ? `${t('description')} ${t('empty')}` : undefined}
            actionAt="row"
            action={
              <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy || !storeUrl.trim()} onClick={() => void connect()}>
                {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                {t('connect')}
              </Button>
            }
          >
            <SettingsRow label={t('storeUrl')} htmlFor="woo-store-url">
              <Input
                id="woo-store-url"
                type="url"
                inputMode="url"
                placeholder="https://shop.example.com"
                value={storeUrl}
                onChange={(e) => setStoreUrl(e.target.value)}
              />
            </SettingsRow>
            <SettingsRow label={t('consentKey')} hint={t('consentKeyHelp')} htmlFor="woo-consent-key">
              <Input
                id="woo-consent-key"
                placeholder="_whatsapp_opt_in"
                value={consentKey}
                onChange={(e) => setConsentKey(e.target.value)}
              />
            </SettingsRow>
          </SettingsGroup>

          {cartEnabled && (
            <SettingsGroup
              title={t('pluginTitle')}
              footer={t('cartNote')}
              action={
                <a href="/downloads/bodhinox-connect.zip" download className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11 sm:min-h-8' })}>
                  <Download className="h-4 w-4" aria-hidden />
                  {t('pluginDownload')}
                </a>
              }
            >
              <SettingsBlock>
                <p className="text-muted-foreground text-sm">{t('pluginDesc')}</p>
                <ol className="text-muted-foreground mt-2 list-decimal space-y-1 ps-5 text-xs">
                  <li>{t('pluginStep1')}</li>
                  <li>{t('pluginStep2')}</li>
                  <li>{t('pluginStep3')}</li>
                </ol>
              </SettingsBlock>
            </SettingsGroup>
          )}

          {stores.length > 0 && (
            <CommerceRulesEditor
              title={t('rulesTitle')}
              source="woocommerce"
              events={cartEnabled ? WOO_CART_EVENTS : WOO_EVENTS}
              fields={cartEnabled ? WOO_CART_FIELDS : WOO_FIELDS}
              onRulesChanged={() => setRulesVersion((v) => v + 1)}
            />
          )}
          {stores.length > 0 && cartEnabled && (
            <CommerceFollowupsEditor
              key={rulesVersion}
              source="woocommerce"
              fields={WOO_CART_FIELDS}
              fieldLabel={(f) => (tRules.has(`fields.${f}`) ? tRules(`fields.${f}`) : f)}
            />
          )}
        </div>
      )}

      <Sheet open={created !== null} onOpenChange={(open) => !open && setCreated(null)}>
        <SheetContent size="md" className="w-full gap-4 overflow-y-auto p-4">
          <SheetHeader className="p-0 pr-8">
            <SheetTitle>{t('setupTitle')}</SheetTitle>
            <SheetDescription>{t('setupDesc')}</SheetDescription>
          </SheetHeader>
          {created && (
            <div className="space-y-4 text-sm">
              <ol className="text-muted-foreground list-decimal space-y-1 ps-5 text-xs">
                <li>{t('steps.open')}</li>
                <li>{t('steps.add')}</li>
                <li>{t('steps.topic')}</li>
                <li>{t('steps.paste')}</li>
                <li>{t('steps.save')}</li>
                <li>{t('steps.repeat')}</li>
              </ol>
              <div className="space-y-1">
                <Label className="text-muted-foreground text-xs">{t('deliveryUrl')}</Label>
                <div className="flex items-center gap-2">
                  <code className="bg-muted min-w-0 flex-1 break-all rounded px-2 py-1 text-xs">{created.store.delivery_url}</code>
                  <Button variant="outline" size="sm" onClick={() => void copy(created.store.delivery_url)} aria-label={t('copyUrl')}>
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-muted-foreground text-xs">{t('secret')}</Label>
                <div className="flex items-center gap-2">
                  <code className="bg-muted min-w-0 flex-1 break-all rounded px-2 py-1 text-xs">{created.webhookSecret}</code>
                  <Button variant="outline" size="sm" onClick={() => void copy(created.webhookSecret)} aria-label={t('copySecret')}>
                    <Copy className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <p className="text-muted-foreground text-xs">{t('secretOnce')}</p>
              </div>
            </div>
          )}
          <SheetFooter className="flex-row flex-wrap justify-end p-0">
            <Button onClick={() => setCreated(null)}>{t('done')}</Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </section>
  );
}
