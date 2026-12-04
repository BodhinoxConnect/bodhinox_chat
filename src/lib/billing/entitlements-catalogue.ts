/** Plan switches and caps (no imports, so the browser can use it too). */
export const FEATURES = ['campaign_scheduling', 'contact_export', 'api_campaigns', 'click_tracking', 'retargeting', 'workspace_attributes', 'appointments', 'storefront', 'online_meetings', 'courier_shipping', 'instagram',
  // 20261226000000_plan_feature_locks: whole features a plan can lock (a missing key reads as off).
  'broadcasts', 'ai_assistant', 'meta_ads', 'api_access', 'advanced_reports', 'member_channel_access', 'audit_log'] as const;
export const LIMITS = ['seats', 'segments', 'lists', 'campaign_recipients', 'active_flows', 'active_automations',
  'ai_messages', 'monthly_active_contacts', 'storage_bytes', 'whatsapp_numbers', 'appointment_staff', 'instagram_accounts',
  // Phase 13: AI tokens per IST month across every AI feature (usage_counters metric 'ai_tokens').
  'ai_tokens_monthly',
  // Phase 14. contacts: every contacts row; integrations: connected payment, store, meeting, courier and ads
  // connections (src/lib/billing/integration-count.ts); messages_monthly: outbound messages this IST month
  // (campaign sends are gated, see limits.ts). A missing key or JSON null is unlimited, so no plan row needed changing.
  'contacts', 'integrations', 'messages_monthly',
  // Pricing-page catalogue (20261216000000_plan_catalogue_pricing): items a workspace keeps, counted by countItems
  // (src/lib/billing/limits.ts); products are storefront catalogue products (shop_products).
  'sequences', 'pipelines', 'appointment_locations', 'custom_fields', 'whatsapp_forms', 'products', 'ai_agents',
  // 20261221000000_ai_credits_knowledge_size: total size of AI knowledge sources (usage.ts knowledgeBaseBytes).
  // ai_messages is shown as "AI credits": a reply uses one, a helper action a quarter (src/lib/ai/credits.ts).
  'knowledge_base_bytes'] as const;
export type Feature = (typeof FEATURES)[number];
export type LimitKey = (typeof LIMITS)[number];

/** Features in the order the plan panel, the pricing page and the console show them; every feature is in exactly one group. */
export const FEATURE_GROUPS = [
  { id: 'messaging', features: ['broadcasts', 'campaign_scheduling', 'click_tracking', 'retargeting', 'api_campaigns'] },
  { id: 'channels', features: ['instagram'] },
  { id: 'ai', features: ['ai_assistant'] },
  { id: 'sell', features: ['storefront', 'courier_shipping', 'appointments', 'online_meetings', 'meta_ads'] },
  { id: 'data', features: ['contact_export', 'workspace_attributes', 'advanced_reports', 'member_channel_access', 'audit_log'] },
  { id: 'developers', features: ['api_access'] },
] as const satisfies readonly { id: string; features: readonly Feature[] }[];
export type FeatureGroupId = (typeof FEATURE_GROUPS)[number]['id'];
/** The counts shown under each plan on the pricing page and in the plan picker, in this order. */
export const HEADLINE_LIMITS = ['seats', 'whatsapp_numbers', 'instagram_accounts', 'contacts', 'ai_messages', 'storage_bytes'] as const satisfies readonly LimitKey[];

/** One plan's live terms (plans row) as the pricing page and plan picker show them; null limit = unlimited. */
export interface PlanTermsView {
  id: string;
  name: string;
  features: Record<Feature, boolean>;
  limits: Record<LimitKey, number | null>;
}

/** Subscription lifecycle (account_subscriptions.status). */
export const SUBSCRIPTION_STATUSES = ['trialing', 'active', 'past_due', 'grace', 'suspended', 'cancelled', 'incomplete'] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

export const ADDON_KINDS = ['extra_seats', 'ai_messages', 'extra_numbers', 'extra_instagram_accounts', 'extra_staff', 'extra_storage'] as const;
export type AddonKind = (typeof ADDON_KINDS)[number];
/** Add-ons that renew with the subscription until cancelled; AI credit packs are one-time (90 days, spent down after the plan's credits). */
export const isRecurringAddon = (kind: AddonKind): boolean => kind !== 'ai_messages';
/** The limit each add-on raises, by its quantity (extra_storage: one unit is one byte). */
export const ADDON_LIMIT: Record<AddonKind, LimitKey> = { extra_seats: 'seats', ai_messages: 'ai_messages', extra_numbers: 'whatsapp_numbers',
  extra_instagram_accounts: 'instagram_accounts', extra_staff: 'appointment_staff', extra_storage: 'storage_bytes' };

/**
 * What happens at and over each limit (docs/billing-limits.md):
 *  - hard: new additions are refused (402); existing items are kept.
 *  - hard_inbound_exempt: manual, import and API creates are refused; inbound (customers writing in) never is.
 *  - hard_addon: refused before the provider call; add-on packs raise the limit.
 *  - hard_per_campaign: checked per campaign, not as a running total.
 *  - hard_campaign: campaign and scheduled-automation sends are refused (requireCampaignSendRoom);
 *    manual replies, bot replies to customers and inbound never are.
 *  - soft: shown and warned about, never blocks.
 */
export const LIMIT_POLICIES = ['hard', 'hard_inbound_exempt', 'hard_addon', 'hard_per_campaign', 'hard_campaign', 'soft'] as const;
export type LimitPolicy = (typeof LIMIT_POLICIES)[number];
export const LIMIT_POLICY: Record<LimitKey, LimitPolicy> = {
  seats: 'hard',
  segments: 'hard',
  lists: 'hard',
  campaign_recipients: 'hard_per_campaign',
  active_flows: 'hard',
  active_automations: 'hard',
  ai_messages: 'hard_addon',
  monthly_active_contacts: 'hard_campaign',
  storage_bytes: 'hard',
  whatsapp_numbers: 'hard',
  appointment_staff: 'hard',
  instagram_accounts: 'hard',
  ai_tokens_monthly: 'hard_addon',
  contacts: 'hard_inbound_exempt',
  integrations: 'hard',
  messages_monthly: 'hard_campaign',
  sequences: 'hard',
  pipelines: 'hard',
  appointment_locations: 'hard',
  custom_fields: 'hard',
  whatsapp_forms: 'hard',
  products: 'hard',
  ai_agents: 'hard',
  knowledge_base_bytes: 'hard',
};
/** Limits counted per IST calendar month (reset on the 1st, India time). */
export const MONTHLY_LIMITS: readonly LimitKey[] = ['ai_messages', 'ai_tokens_monthly', 'monthly_active_contacts', 'messages_monthly'];
/** Usage-warning thresholds, percent of a finite limit (usage_notices.threshold). */
export const USAGE_NOTICE_THRESHOLDS = [80, 100] as const;
