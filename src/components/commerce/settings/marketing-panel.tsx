"use client";

/**
 * Commerce → Settings → Marketing (store plan Phase 8, batch 6): email and order-confirmation settings, the abandoned cart series, browse reminders, win-back messages, messages with a recommended product, email campaigns, referrals and
 * affiliates, and the link-in-bio page. Admins edit; agents read (every API and its table enforce the same rule).
 */
import { useCallback, useState } from "react";
import type { MarketingSettings } from "@/lib/commerce/marketing-settings";
import { BrowseReminderCard } from "./browse-reminder-card";
import { CartSeriesCard } from "./cart-series-card";
import { EmailCampaignsCard } from "./email-campaigns-card";
import { LinkPageCard } from "./link-page-card";
import { LinkPageGridCard } from "./link-page-grid-card";
import { LinkPageStatsCard } from "./link-page-stats-card";
import { MarketingSettingsCard } from "./marketing-settings-card";
import { ReferralsCard } from "./referrals-card";
import { CodFollowupCard } from "./cod-followup-card";
import { PaymentNudgesCard } from "./payment-nudges-card";
import { ProductPickCard } from "./product-pick-card";
import { WinbackCard } from "./winback-card";

export function MarketingPanel({ canEdit, currency }: { canEdit: boolean; currency: string }) {
  const [connected, setConnected] = useState(false);
  const [version, setVersion] = useState(0);
  // Stable, so the settings card (which loads in an effect keyed on it) loads once rather than on every render.
  const onChanged = useCallback((s: MarketingSettings) => { setConnected(s.email_connected); setVersion((n) => n + 1); }, []);
  return (
    <>
      <MarketingSettingsCard canEdit={canEdit} currency={currency} onChanged={onChanged} />
      <CartSeriesCard canEdit={canEdit} />
      <BrowseReminderCard canEdit={canEdit} />
      <WinbackCard canEdit={canEdit} />
      <ProductPickCard canEdit={canEdit} />
      <PaymentNudgesCard canEdit={canEdit} />
      <CodFollowupCard canEdit={canEdit} />
      <EmailCampaignsCard canEdit={canEdit} connected={connected} />
      <ReferralsCard canEdit={canEdit} refreshKey={version} />
      <LinkPageCard canEdit={canEdit} />
      <LinkPageGridCard canEdit={canEdit} />
      <LinkPageStatsCard />
    </>
  );
}
