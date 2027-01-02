'use client';

/**
 * Settings › Integrations: a short list of apps with the state of each; an app opens on its own page (`&app=`,
 * app-list.tsx). Old links keep working: ?tab=connections opens the list, ?tab=ads opens Meta ads, and a sign-in
 * that comes back opens its app. Payment providers and API & webhooks have their own entries in the left list.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChartNoAxesColumn, Contact, FileSpreadsheet, Mail, Megaphone, ShoppingBag, ShoppingCart, Store, Truck, Video, Webhook, Workflow } from 'lucide-react';

import { useAuth } from '@/hooks/use-auth';
import { NoAccess } from '@/components/auth/no-access';
import { AreaScope, useAreaAccess } from '@/hooks/use-area';
import type { PageArea } from '@/lib/auth/page-areas';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { planAllows, usePlan } from '@/lib/billing/client';
import { MetaAdsCard } from './meta-ads-card';
import type { HealthState, IntegrationHealthRow, IntegrationKind } from '@/lib/platform/health';
import { AutomationToolsCard, useAutomationTools } from './automation-tools-card';
import { IncomingHooksCard } from './incoming-hooks-card';
import { incomingHooksUiEnabled } from '@/lib/integrations/incoming-hooks/config';
import { ClevertapCard, loadClevertapSettings } from './integrations/clevertap-card';
import { CrmCard, useCrmConnections } from './integrations/crm-card';
import { EmailToolsCard, loadConnection as loadMailchimp } from './integrations/email-tools-card';
import { emailToolsUiEnabled } from '@/lib/integrations/email-tools/config';
import { GoogleSheetsCard } from './integrations/google-sheets-card';
import { IntegrationHealthCard, useIntegrationHealth } from './integrations/health-card';
import { IndiamartCard, loadIndiamartSettings } from './integrations/indiamart-card';
import { AppList, useOpenApp, type SettingsApp } from './app-list';
import { SettingsAdvanced } from './settings-row';
import { SettingsPanelHead } from './settings-panel-head';
import { authFetch } from '@/lib/auth/client';
import { CourierCard } from './courier-card';
import { ShiprocketCard } from './shiprocket-card';
import { ShopifyCard } from './shopify-card';
import { WooCommerceCard } from './woocommerce-card';
import { ZoomCard } from './zoom-card';

/** The worst state among a kind's rows, or null when none is connected (pure). */
export function stateFor(rows: IntegrationHealthRow[] | null, kind: IntegrationKind | null): HealthState | null {
  if (!rows || !kind) return null;
  const mine = rows.filter((row) => row.kind === kind);
  if (!mine.length) return null;
  if (mine.some((row) => row.state === 'attention')) return 'attention';
  if (mine.some((row) => row.state === 'ok')) return 'ok';
  return 'disconnected';
}

export type IntegrationApp = 'shopify' | 'woocommerce' | 'zoom' | 'shiprocket' | 'delhivery' | 'shipway' | 'meta-ads' | 'sheets'
  | 'crm' | 'mailchimp' | 'indiamart' | 'clevertap' | 'incomingHooks' | 'automationTools';

/** The page that shows a stored connection (pure); null for one that lives in another section. */
export function appForRow(row: Pick<IntegrationHealthRow, 'kind' | 'label'>): IntegrationApp | null {
  switch (row.kind) {
    case 'shopify': case 'woocommerce': case 'crm': return row.kind;
    case 'meetings': return 'zoom';
    case 'courier': return row.label === 'delhivery' || row.label === 'shipway' ? row.label : 'shiprocket';
    case 'meta_ads': return 'meta-ads';
    default: return null;
  }
}

/** Google Sheets', Mailchimp's, IndiaMART's and CleverTap's own state: the health list does not hold them. */
function useOtherStates(admin: boolean) {
  const [sheets, setSheets] = useState<HealthState | null | undefined>();
  // Mailchimp hides itself (undefined) while its server switch is off, and for people who are not admins.
  const [mailchimp, setMailchimp] = useState<HealthState | null | undefined>();
  // ie-g: the same for IndiaMART (INDIAMART_ENABLED, admins only).
  const [indiamart, setIndiamart] = useState<HealthState | null | undefined>();
  // Backlog 276: the same for CleverTap (CLEVERTAP_ENABLED, admins only).
  const [clevertap, setClevertap] = useState<HealthState | null | undefined>();
  useEffect(() => {
    let live = true;
    void authFetch('/api/integrations/google-sheets', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { connected?: boolean; status?: string | null } | null) => {
        if (live && data) setSheets(data.status === 'error' || data.status === 'revoked' ? 'attention' : data.connected ? 'ok' : null);
      })
      .catch(() => {});
    if (emailToolsUiEnabled()) {
      void loadMailchimp().then((connection) => {
        if (live && connection !== undefined) setMailchimp(connection === null ? null : connection.status === 'key_invalid' ? 'attention' : 'ok');
      });
    }
    if (admin) {
      void loadIndiamartSettings().then((settings) => {
        if (live && settings !== undefined) setIndiamart(settings.connection === null ? null : settings.connection.status === 'key_invalid' ? 'attention' : 'ok');
      });
      void loadClevertapSettings().then((settings) => {
        if (live && settings !== undefined) setClevertap(settings.connection === null ? null : settings.connection.status === 'key_invalid' ? 'attention' : 'ok');
      });
    }
    return () => { live = false; };
  }, [admin]);
  return { sheets, mailchimp, indiamart, clevertap };
}

export function IntegrationsSection({ focus, onOpenSection, onOpenApp }: {
  focus?: 'connections' | 'ads' | null;
  /** Opens another Settings section (the automation tools page links to API & webhooks). */
  onOpenSection?: (section: 'api') => void;
  /** Opens an app's page. */
  onOpenApp: (app: IntegrationApp) => void;
}) {
  const app = useOpenApp() ?? (focus === 'ads' ? 'meta-ads' : null);
  const { accountId } = useAuth();
  const automationTools = useAutomationTools();
  // v2.1-d: shown only while GET /api/integrations/crm answers.
  const crm = useCrmConnections();
  const { canEditSettings } = useAuth();
  const plan = usePlan();
  const t = useTranslations('SettingsRedesign.integrations');

  const page = (id: IntegrationApp, title: string, body: ReactNode) => (
    <>
      <SettingsPanelHead title={title} />
      <div id={`integration-${id}`} tabIndex={-1} className="space-y-6 outline-none" data-support-area={id === 'meta-ads' ? 'settings.ads' : undefined}>
        <AreaScope area={appArea(id)} fallback={<NoAccess heading="h2" />}>{body}</AreaScope>
      </div>
    </>
  );
  /** Null for an app that is unknown, switched off or still being asked for: the list shows then. */
  const open = (): ReactNode => {
    switch (app) {
      case 'shopify': return page(app, t('apps.shopify.name'), <ShopifyCard />);
      case 'woocommerce': return page(app, t('apps.woocommerce.name'), <WooCommerceCard />);
      case 'zoom': return page(app, t('apps.zoom.name'), <ZoomCard />);
      case 'shiprocket': return page(app, t('apps.shiprocket.name'), <ShiprocketCard />);
      case 'delhivery': return page(app, 'Delhivery', <CourierCard provider="delhivery" />);
      case 'shipway': return page(app, 'Shipway', <CourierCard provider="shipway" />);
      case 'meta-ads': return page(app, t('apps.metaAds.name'), <>{!planAllows(plan, 'meta_ads') && <FeatureLocked feature="meta_ads" />}<MetaAdsCard /></>);
      // Stage 5 (5G): Google Sheets, behind GOOGLE_SHEETS_ENABLED.
      case 'sheets': return page(app, t('apps.sheets.name'), <GoogleSheetsCard canEdit={canEditSettings} />);
      case 'crm': return crm.providers && page(app, t('apps.crm.name'), <CrmCard providers={crm.providers} canEdit={canEditSettings} onChanged={crm.reload} />);
      // v2.4-g: Mailchimp, behind NEXT_PUBLIC_EMAIL_TOOLS_ENABLED.
      case 'mailchimp': return emailToolsUiEnabled() && page(app, 'Mailchimp', <EmailToolsCard />);
      // ie-g: IndiaMART enquiries, admins only; the card shows itself only while INDIAMART_ENABLED is on.
      case 'indiamart': return canEditSettings && page(app, 'IndiaMART', <IndiamartCard />);
      // Backlog 276: CleverTap, admins only; the card shows itself only while CLEVERTAP_ENABLED is on.
      case 'clevertap': return canEditSettings && page(app, 'CleverTap', <ClevertapCard />);
      case 'incomingHooks': return incomingHooksUiEnabled() && page(app, t('apps.incomingHooks.name'), <IncomingHooksCard />);
      case 'automationTools': return automationTools && page(app, t('apps.automationTools.name'),
        <AutomationToolsCard data={automationTools} onOpenApiKeys={() => onOpenSection?.('api')} />);
      default: return null;
    }
  };

  return (
    <div data-support-area="settings.integrations" key={accountId}>
      {open() || <IntegrationList crm={!!crm.providers} automationTools={!!automationTools} admin={canEditSettings} onOpen={onOpenApp} />}
    </div>
  );
}

/** v3.2-a: the area an app's API belongs to (route-areas.ts). */
const APP_AREAS: Partial<Record<IntegrationApp, PageArea>> = {
  shopify: 'shop', woocommerce: 'shop', shiprocket: 'shop', delhivery: 'shop', shipway: 'shop',
  zoom: 'appointments', 'meta-ads': 'ads', incomingHooks: 'own', automationTools: 'own',
};
const appArea = (id: IntegrationApp): PageArea => APP_AREAS[id] ?? 'settings';

function IntegrationList({ crm, automationTools, admin, onOpen }: { crm: boolean; automationTools: boolean; admin: boolean; onOpen: (app: IntegrationApp) => void }) {
  const t = useTranslations('SettingsRedesign.integrations');
  const tHealth = useTranslations('Settings.integrationHealth');
  const health = useIntegrationHealth();
  const { limited, roleFor } = useAreaAccess();
  const open = (apps: App[]) => (limited ? apps.filter((app) => roleFor(appArea(app.id)) !== null) : apps);
  const { sheets, mailchimp, indiamart, clevertap } = useOtherStates(admin);

  type App = SettingsApp<IntegrationApp>;
  /** An app whose state the health list holds: the worst of its connections, and the account of the only one. */
  const stored = (id: IntegrationApp, name: string, icon: App['icon'], text?: string): App => {
    if (!health.rows) return { id, name, icon, text };
    const mine = health.rows.filter((row) => appForRow(row) === id);
    const kind = mine[0]?.kind ?? null;
    // A meeting's or courier's label is only the provider's own name again.
    const named = kind !== 'meetings' && kind !== 'courier' && mine.length === 1;
    return { id, name, icon, text, state: stateFor(mine, kind), account: named ? mine[0].label : null };
  };

  const shops = [
    stored('shopify', t('apps.shopify.name'), ShoppingBag, t('apps.shopify.text')),
    stored('woocommerce', t('apps.woocommerce.name'), ShoppingCart, t('apps.woocommerce.text')),
  ];
  const delivery = [
    stored('zoom', t('apps.zoom.name'), Video, t('apps.zoom.text')),
    stored('shiprocket', t('apps.shiprocket.name'), Truck, t('apps.shiprocket.text')),
    stored('delhivery', 'Delhivery', Truck, t('apps.shiprocket.text')),
    stored('shipway', 'Shipway', Truck, t('apps.shiprocket.text')),
  ];
  const marketing: App[] = [
    stored('meta-ads', t('apps.metaAds.name'), Megaphone, t('apps.metaAds.text')),
    { id: 'sheets', name: t('apps.sheets.name'), text: t('apps.sheets.text'), icon: FileSpreadsheet, state: sheets },
    ...(crm ? [stored('crm', t('apps.crm.name'), Contact, t('apps.crm.text'))] : []),
    ...(mailchimp !== undefined ? [{ id: 'mailchimp' as const, name: 'Mailchimp', text: t('apps.mailchimp.text'), icon: Mail, state: mailchimp }] : []),
    ...(indiamart !== undefined ? [{ id: 'indiamart' as const, name: 'IndiaMART', icon: Store, state: indiamart }] : []),
    ...(clevertap !== undefined ? [{ id: 'clevertap' as const, name: 'CleverTap', icon: ChartNoAxesColumn, state: clevertap }] : []),
  ];
  const tools: App[] = [
    ...(incomingHooksUiEnabled() ? [{ id: 'incomingHooks' as const, name: t('apps.incomingHooks.name'), text: t('apps.incomingHooks.text'), icon: Webhook }] : []),
    ...(automationTools ? [{ id: 'automationTools' as const, name: t('apps.automationTools.name'), text: t('apps.automationTools.text'), icon: Workflow }] : []),
  ];

  return (
    <>
      <SettingsPanelHead title={t('title')} />
      <div className="space-y-8">
        <AppList header={t('groups.shops')} apps={open(shops)} onOpen={onOpen} />
        <AppList header={t('groups.delivery')} apps={open(delivery)} onOpen={onOpen} />
        <AppList header={t('groups.marketing')} apps={open(marketing)} onOpen={onOpen} />
        <AppList header={t('groups.tools')} apps={open(tools)} onOpen={onOpen} />
        <SettingsAdvanced title={tHealth('title')} hint={t('healthHint')}>
          <IntegrationHealthCard {...health} hrefFor={(row) => {
            const app = appForRow(row);
            return app ? `/settings?tab=integrations&app=${app}` : row.kind === 'razorpay' ? '/settings?tab=payments&app=razorpay' : row.href;
          }} />
        </SettingsAdvanced>
      </div>
    </>
  );
}
