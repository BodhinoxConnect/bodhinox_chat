'use client';

/**
 * Settings › Integrations: every integration's full settings card, one under the other, under one page
 * title. Old links keep working: ?tab=connections and ?tab=payments open this section at Zoom and
 * Razorpay. Webhooks and API keys live on API & webhooks, Meta ads on Ads (both in the left list).
 */
import { useEffect } from 'react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { GoogleSheetsCard } from './integrations/google-sheets-card';
import { IntegrationHealthCard } from './integrations/health-card';
import { PaymentsCard } from './payments-card';
import { SettingsPanelHead } from './settings-panel-head';
import { CourierCard } from './courier-card';
import { ShiprocketCard } from './shiprocket-card';
import { ShopifyCard } from './shopify-card';
import { WooCommerceCard } from './woocommerce-card';
import { ZoomCard } from './zoom-card';

export function IntegrationsSection({ focus }: {
  focus?: 'payments' | 'connections' | null;
  /** No longer used: the app grid that opened API & webhooks and Ads is gone (the left list links them). */
  onOpenApi?: () => void;
  /** No longer used, see onOpenApi. */
  onOpenSection?: (section: 'api' | 'ads') => void;
}) {
  const t = useTranslations('SettingsRedesign.integrations');
  const { accountId, canEditSettings } = useAuth();

  // An old link to Payments or Meetings & shipping lands on that card.
  useEffect(() => {
    if (!focus) return;
    const id = window.setTimeout(() => {
      document.getElementById(focus === 'payments' ? 'integration-razorpay' : 'integration-zoom')?.scrollIntoView({ block: 'start' });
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
        <div id="integration-razorpay" tabIndex={-1} className="scroll-mt-4 outline-none"><PaymentsCard /></div>
        <div id="integration-zoom" tabIndex={-1} className="scroll-mt-4 outline-none"><ZoomCard /></div>
        <div id="integration-shiprocket" tabIndex={-1} className="scroll-mt-4 outline-none"><ShiprocketCard /></div>
        <div id="integration-delhivery" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="delhivery" /></div>
        <div id="integration-shipway" tabIndex={-1} className="scroll-mt-4 outline-none"><CourierCard provider="shipway" /></div>
        {/* Stage 5 (5G): Google Sheets, behind GOOGLE_SHEETS_ENABLED. */}
        <div id="integration-sheets" tabIndex={-1} className="scroll-mt-4 outline-none"><GoogleSheetsCard canEdit={canEditSettings} /></div>
      </div>
    </div>
  );
}
