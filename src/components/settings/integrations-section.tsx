'use client';

/**
 * Settings › Integrations: an app grid (icon, name, one-line status and a
 * Connect or Manage button per tool), followed by every integration's full
 * settings card, so nothing the app could do before is lost. Old links keep
 * working: ?tab=connections and ?tab=payments open this section at Zoom and
 * Razorpay. Webhooks and API keys open API & webhooks; Meta ads opens Ads.
 * Automation tools (v1.2-f) and CRM (v2.1-d) show only while their routes answer.
 */
import { useEffect, useState, type ComponentType } from 'react';
import { useTranslations } from 'next-intl';
import { Contact, CreditCard, FileSpreadsheet, KeyRound, Link2, Megaphone, ShoppingBag, Store, Truck, Video, Webhook, Workflow } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { Button } from '@/components/ui/button';
import { authFetch } from '@/lib/auth/client';
import { cn } from '@/lib/utils';
import type { HealthState, IntegrationHealthRow, IntegrationKind } from '@/lib/platform/health';
import { AutomationToolsCard, useAutomationTools } from './automation-tools-card';
import { IncomingHooksCard } from './incoming-hooks-card';
import { CrmCard, useCrmConnections } from './integrations/crm-card';
import { EmailToolsCard } from './integrations/email-tools-card';
import { emailToolsUiEnabled } from '@/lib/integrations/email-tools/config';
import { GoogleSheetsCard } from './integrations/google-sheets-card';
import { IntegrationHealthCard } from './integrations/health-card';
import { IndiamartCard } from './integrations/indiamart-card';
import { PaymentsCard } from './payments-card';
import { PayuCard } from './payu-card';
import { WhatsAppPayCard } from './whatsapp-pay-card';
import { incomingHooksUiEnabled } from '@/lib/integrations/incoming-hooks/config';
import { whatsappPayUiEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { SettingsPanelHead } from './settings-panel-head';
import { CourierCard } from './courier-card';
import { ShiprocketCard } from './shiprocket-card';
import { ShopifyCard } from './shopify-card';
import { WooCommerceCard } from './woocommerce-card';
import { ZoomCard } from './zoom-card';

type AppId = 'shopify' | 'woocommerce' | 'razorpay' | 'zoom' | 'shiprocket' | 'sheets' | 'metaAds' | 'webhooks' | 'apiKeys' | 'incomingHooks' | 'automationTools' | 'crm';
/** Where a card's button goes: its settings card below, or another Settings section. */
export type IntegrationTarget = 'card' | 'webhooks' | 'api' | 'ads';

const APPS: { id: AppId; icon: ComponentType<{ className?: string }>; kind: IntegrationKind | null; target: IntegrationTarget }[] = [
  { id: 'shopify', icon: ShoppingBag, kind: 'shopify', target: 'card' },
  { id: 'woocommerce', icon: Store, kind: 'woocommerce', target: 'card' },
  { id: 'razorpay', icon: CreditCard, kind: 'razorpay', target: 'card' },
  { id: 'zoom', icon: Video, kind: 'meetings', target: 'card' },
  { id: 'shiprocket', icon: Truck, kind: 'courier', target: 'card' },
  { id: 'sheets', icon: FileSpreadsheet, kind: null, target: 'card' },
  // v2.1-d: shown only while GET /api/integrations/crm answers.
  { id: 'crm', icon: Contact, kind: 'crm', target: 'card' },
  { id: 'metaAds', icon: Megaphone, kind: 'meta_ads', target: 'ads' },
  // Only while NEXT_PUBLIC_INCOMING_HOOKS_ENABLED is "true" (filtered below).
  { id: 'incomingHooks', icon: Link2, kind: null, target: 'card' },
  // Only while AUTOMATION_TOOLS_ENABLED is "true" on the server (filtered below).
  { id: 'automationTools', icon: Workflow, kind: null, target: 'card' },
  { id: 'webhooks', icon: Webhook, kind: null, target: 'webhooks' },
  { id: 'apiKeys', icon: KeyRound, kind: null, target: 'api' },
];

/** The worst state among a kind's rows, or null when none is connected (pure). */
export function stateFor(rows: IntegrationHealthRow[] | null, kind: IntegrationKind | null): HealthState | null {
  if (!rows || !kind) return null;
  const mine = rows.filter((row) => row.kind === kind);
  if (!mine.length) return null;
  if (mine.some((row) => row.state === 'attention')) return 'attention';
  if (mine.some((row) => row.state === 'ok')) return 'ok';
  return 'disconnected';
}

/** A card's button: Connect for a tool with a connection that has none yet, Manage otherwise (pure). */
export function cardAction(kind: IntegrationKind | null, state: HealthState | null): 'connect' | 'manage' {
  return kind && state === null ? 'connect' : 'manage';
}

const STATE_TONE: Record<HealthState | 'none', string> = {
  ok: 'bg-emerald-500',
  attention: 'bg-destructive',
  disconnected: 'bg-amber-500',
  none: 'bg-muted-foreground/50',
};

export function IntegrationsSection({ focus, onOpenApi, onOpenSection }: {
  focus?: 'payments' | 'connections' | null;
  /** Opens API & webhooks at the webhooks list. */
  onOpenApi: () => void;
  /** Opens another Settings section (API keys, Ads). */
  onOpenSection?: (section: 'api' | 'ads') => void;
}) {
  const t = useTranslations('SettingsRedesign.integrations');
  const { accountId, canEditSettings } = useAuth();
  const [rows, setRows] = useState<IntegrationHealthRow[] | null>(null);
  const automationTools = useAutomationTools();
  const crm = useCrmConnections();

  useEffect(() => {
    let live = true;
    void authFetch('/api/integrations/health', { cache: 'no-store' })
      .then(async (r) => (r.ok ? ((await r.json()).integrations as IntegrationHealthRow[]) : null))
      .then((list) => { if (live) setRows(list); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [accountId]);

  // An old link to Payments or Meetings & shipping lands on that card.
  useEffect(() => {
    if (!focus) return;
    const id = window.setTimeout(() => {
      document.getElementById(focus === 'payments' ? 'integration-razorpay' : 'integration-zoom')?.scrollIntoView({ block: 'start' });
    }, 150);
    return () => window.clearTimeout(id);
  }, [focus]);

  const open = (app: AppId, target: IntegrationTarget) => {
    if (target === 'webhooks') return onOpenApi();
    if (target === 'api' || target === 'ads') return onOpenSection?.(target);
    const card = document.getElementById(`integration-${app}`);
    card?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    card?.focus({ preventScroll: true });
  };

  const status = (state: HealthState | null) =>
    state === 'ok' ? t('connected') : state === 'attention' ? t('attention') : state === 'disconnected' ? t('disconnected') : t('notConnected');

  return (
    <div key={accountId} className="space-y-10" data-support-area="settings.integrations">
      <section>
        <SettingsPanelHead title={t('title')} description={t('description')} />
        {/* The app grid: each card's button opens its settings below (or its own section). */}
        <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label={t('title')}>
          {APPS.filter(({ id }) => (id !== 'incomingHooks' || incomingHooksUiEnabled()) && (id !== 'automationTools' || automationTools !== null) && (id !== 'crm' || crm.providers !== null)).map(({ id, icon: Icon, kind, target }) => {
            const state = stateFor(rows, kind);
            const name = t(`apps.${id}.name`);
            const action = cardAction(kind, state);
            return (
              <li key={id} data-integration={id} data-integration-state={kind ? state ?? 'none' : undefined}
                className="flex min-w-0 flex-col gap-3 rounded-group border border-separator bg-grouped-surface p-4">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-[10px] bg-muted text-primary" aria-hidden>
                    <Icon className="size-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-foreground">{name}</div>
                    {kind ? (
                      <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span aria-hidden className={cn('inline-block size-1.5 shrink-0 rounded-full', STATE_TONE[state ?? 'none'])} />
                        <span className="truncate">{status(state)}</span>
                      </div>
                    ) : (
                      <div className="mt-0.5 truncate text-xs text-muted-foreground" title={t(`apps.${id}.text`)}>{t(`apps.${id}.text`)}</div>
                    )}
                  </div>
                </div>
                <Button type="button" size="sm" variant={action === 'connect' ? 'default' : 'outline'}
                  className="mt-auto min-h-11 self-start sm:min-h-8" onClick={() => open(id, target)}
                  aria-label={`${action === 'connect' ? t('connect') : t('manage')} ${name}`}>
                  {action === 'connect' ? t('connect') : t('manage')}
                </Button>
              </li>
            );
          })}
        </ul>
      </section>

      <IntegrationHealthCard />
      <div id="integration-shopify" tabIndex={-1} className="scroll-mt-4 outline-none"><ShopifyCard /></div>
      <div id="integration-woocommerce" tabIndex={-1} className="scroll-mt-4 outline-none"><WooCommerceCard /></div>
      {incomingHooksUiEnabled() && <div id="integration-incomingHooks" tabIndex={-1} className="scroll-mt-4 outline-none"><IncomingHooksCard /></div>}
      {automationTools && (
        <div id="integration-automationTools" tabIndex={-1} className="scroll-mt-4 outline-none">
          <AutomationToolsCard data={automationTools} onOpenApiKeys={() => onOpenSection?.('api')} />
        </div>
      )}
      <div id="integration-razorpay" tabIndex={-1} className="scroll-mt-4 outline-none"><PaymentsCard /></div>
      <div id="integration-payu" tabIndex={-1} className="scroll-mt-4 outline-none"><PayuCard /></div>
      {whatsappPayUiEnabled() && <div id="integration-whatsapp-pay" className="scroll-mt-4"><WhatsAppPayCard /></div>}
      <div id="integration-zoom" tabIndex={-1} className="scroll-mt-4 outline-none"><ZoomCard /></div>
      <div id="integration-shiprocket" tabIndex={-1} className="scroll-mt-4 outline-none"><ShiprocketCard /></div>
      <div id="integration-delhivery" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="delhivery" /></div>
      <div id="integration-shipway" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="shipway" /></div>
      {/* Stage 5 (5G): Google Sheets, behind GOOGLE_SHEETS_ENABLED. */}
      <div id="integration-sheets" tabIndex={-1} className="scroll-mt-4 outline-none"><GoogleSheetsCard canEdit={canEditSettings} /></div>
      {crm.providers && (
        <div id="integration-crm" tabIndex={-1} className="scroll-mt-4 outline-none">
          <CrmCard providers={crm.providers} canEdit={canEditSettings} onChanged={crm.reload} />
        </div>
      )}
      {/* v2.4-g: Mailchimp, behind NEXT_PUBLIC_EMAIL_TOOLS_ENABLED; the card hides itself while the server switch is off. */}
      {emailToolsUiEnabled() && <div id="integration-mailchimp" tabIndex={-1} className="scroll-mt-4 outline-none"><EmailToolsCard /></div>}
      {/* ie-g: IndiaMART enquiries, admins only; the card shows itself only while INDIAMART_ENABLED is on. */}
      {canEditSettings && <div id="integration-indiamart" tabIndex={-1} className="scroll-mt-4 outline-none"><IndiamartCard /></div>}
    </div>
  );
}
