'use client';

/**
 * Settings › Integrations: every integration's full settings card, one under the other, under one page
 * title, with the Meta ad account (its connect flow) among them. Old links keep working: ?tab=connections
 * and ?tab=ads open this section at Zoom and at Meta ads. Payment providers and API & webhooks have their
 * own entries in the left list (Connections).
 */
import { useEffect } from 'react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { FeatureLocked } from '@/components/billing/feature-locked';
import { planAllows, usePlan } from '@/lib/billing/client';
import { MetaAdsCard } from './meta-ads-card';
import type { HealthState, IntegrationHealthRow, IntegrationKind } from '@/lib/platform/health';
import { AutomationToolsCard, useAutomationTools } from './automation-tools-card';
import { IncomingHooksCard } from './incoming-hooks-card';
import { incomingHooksUiEnabled } from '@/lib/integrations/incoming-hooks/config';
import { CrmCard, useCrmConnections } from './integrations/crm-card';
import { EmailToolsCard } from './integrations/email-tools-card';
import { emailToolsUiEnabled } from '@/lib/integrations/email-tools/config';
import { GoogleSheetsCard } from './integrations/google-sheets-card';
import { IntegrationHealthCard } from './integrations/health-card';
import { SettingsPanelHead } from './settings-panel-head';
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

export function IntegrationsSection({ focus, onOpenSection }: {
  focus?: 'connections' | 'ads' | null;
  /** No longer used: the app grid that opened API & webhooks and Ads is gone (the left list links them). */
  onOpenApi?: () => void;
  /** Opens another Settings section (the automation tools card links to API & webhooks). */
  onOpenSection?: (section: 'api' | 'ads') => void;
}) {
  const t = useTranslations('SettingsRedesign.integrations');
  const { accountId, canEditSettings } = useAuth();
  const plan = usePlan();
  const automationTools = useAutomationTools();
  // v2.1-d: shown only while GET /api/integrations/crm answers.
  const crm = useCrmConnections();

  // An old link to Meetings & shipping or Ads lands on that card.
  useEffect(() => {
    if (!focus) return;
    const id = window.setTimeout(() => {
      document.getElementById(focus === 'ads' ? 'integration-meta-ads' : 'integration-zoom')?.scrollIntoView({ block: 'start' });
    }, 150);
    return () => window.clearTimeout(id);
  }, [focus]);

  return (
    <div data-support-area="settings.integrations" key={accountId}>
      <SettingsPanelHead title={t('title')} description={t('description')} />
      <div className="space-y-10">
        <IntegrationHealthCard />
        <div id="integration-shopify" tabIndex={-1} className="scroll-mt-4 outline-none"><ShopifyCard /></div>
        <div id="integration-woocommerce" tabIndex={-1} className="scroll-mt-4 outline-none"><WooCommerceCard /></div>
        <div id="integration-zoom" tabIndex={-1} className="scroll-mt-4 outline-none"><ZoomCard /></div>
        <div id="integration-shiprocket" tabIndex={-1} className="scroll-mt-4 outline-none"><ShiprocketCard /></div>
        <div id="integration-delhivery" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="delhivery" /></div>
        <div id="integration-shipway" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="shipway" /></div>
        <div id="integration-meta-ads" tabIndex={-1} className="scroll-mt-4 space-y-4 outline-none" data-support-area="settings.ads">
          {!planAllows(plan, 'meta_ads') && <FeatureLocked feature="meta_ads" />}
          <MetaAdsCard />
        </div>
        {/* Stage 5 (5G): Google Sheets, behind GOOGLE_SHEETS_ENABLED. */}
        <div id="integration-sheets" tabIndex={-1} className="scroll-mt-4 outline-none"><GoogleSheetsCard canEdit={canEditSettings} /></div>
        {crm.providers && (
          <div id="integration-crm" tabIndex={-1} className="scroll-mt-4 outline-none">
            <CrmCard providers={crm.providers} canEdit={canEditSettings} onChanged={crm.reload} />
          </div>
        )}
        {/* v2.4-g: Mailchimp, behind NEXT_PUBLIC_EMAIL_TOOLS_ENABLED; the card hides itself while the server switch is off. */}
        {emailToolsUiEnabled() && <div id="integration-mailchimp" tabIndex={-1} className="scroll-mt-4 outline-none"><EmailToolsCard /></div>}
        {incomingHooksUiEnabled() && <div id="integration-incomingHooks" tabIndex={-1} className="scroll-mt-4 outline-none"><IncomingHooksCard /></div>}
        {automationTools && (
          <div id="integration-automationTools" tabIndex={-1} className="scroll-mt-4 outline-none">
            <AutomationToolsCard data={automationTools} onOpenApiKeys={() => onOpenSection?.('api')} />
          </div>
        )}
      </div>
    </div>
  );
}
