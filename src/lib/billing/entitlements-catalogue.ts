/** Plan switches and caps (no imports, so the browser can use it too). */
export const FEATURES = ['campaign_scheduling', 'contact_export', 'api_campaigns', 'click_tracking', 'retargeting', 'workspace_attributes', 'appointments', 'storefront', 'online_meetings', 'courier_shipping', 'instagram',
  // 20261229000000_plan_feature_locks: whole features a plan can lock (a missing key reads as off).
  'broadcasts', 'ai_assistant', 'meta_ads', 'api_access', 'advanced_reports', 'member_channel_access', 'audit_log',
  // 20270204200000_web_chat_tables (2026-12-15): website chat (V1.2). Shown to customers only while WEBCHAT_ENABLED.
  'web_chat',
  // 20270209300000_web_chat_unbranded_plan_key (2026-12-16): the widget without its "Powered by Bodhinox Connect" line.
  'web_chat_unbranded',
  // 20270224200000_shop_white_label (v1.4-g): shop and order pages without the Bodhinox name. Shown to customers only while
  // SHOP_WHITE_LABEL_ENABLED.
  'shop_unbranded',
  // 20270303100000_link_page_v2 (v2.4-e1): the link page's extras (up to 100 links). On for every plan
  // (20270303100020_link_page_plus_all_plans, owner decision); shown to customers only while LINK_PAGE_V2_ENABLED.
  'link_page_plus',
  // 20270309300000_link_page_standalone (fix-h): the link page without a published shop. On for every plan
  // (20270309300100_link_page_all_plans, owner decision); shown to customers only while LINK_PAGE_V2_ENABLED.
  'link_page',
  // 20270412100300_plan_feature_sms (v2.3-a): SMS. On for every plan with 'broadcasts'; shown to customers only while SMS_ENABLED.
  'sms',
  // 20270415100800_messenger_plan_keys (v2.3-f): Facebook Messenger. On for every plan with 'instagram'; shown to customers only while
  // MESSENGER_ENABLED.
  'messenger'] as const;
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
  'knowledge_base_bytes',
  // 20270110000000_ai_knowledge_limits: knowledge sources a workspace adds (learned answers do not count), the
  // largest single uploaded file, and the tokens of knowledge plus conversation one AI reply may read.
  'knowledge_sources', 'knowledge_file_bytes', 'ai_context_tokens',
  // 20270204200000_web_chat_tables (2026-12-15): live (not deleted) website chat widgets. Shown to customers only while
  // WEBCHAT_ENABLED.
  'web_widgets',
  // 20270415100800_messenger_plan_keys (v2.3-f): connected Facebook Pages for Messenger. Shown to customers only while MESSENGER_ENABLED.
  'messenger_pages'] as const;
export type Feature = (typeof FEATURES)[number];
export type LimitKey = (typeof LIMITS)[number];

/** Features in the order the plan panel, the pricing page and the console show them; every feature is in exactly one group. */
export const FEATURE_GROUPS = [
  { id: 'messaging', features: ['broadcasts', 'campaign_scheduling', 'click_tracking', 'retargeting', 'api_campaigns'] },
  { id: 'channels', features: ['instagram', 'web_chat', 'web_chat_unbranded', 'sms', 'messenger'] },
  { id: 'ai', features: ['ai_assistant'] },
  { id: 'sell', features: ['storefront', 'courier_shipping', 'appointments', 'online_meetings', 'meta_ads', 'shop_unbranded', 'link_page_plus', 'link_page'] },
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

/** "N of T features" on the plan card. Messenger counts only once the server names it (MESSENGER_ENABLED); the other keys count as before. */
export const planFeatureCount = (features: Partial<Record<Feature, boolean>>): { included: number; total: number } => ({
  included: FEATURES.filter((key) => features[key]).length,
  total: FEATURES.filter((key) => key !== 'messenger' || key in features).length,
});

/**
 * Plan keys of features still behind a deploy switch (shop_unbranded: SHOP_WHITE_LABEL_ENABLED; link_page_plus and
 * link_page: LINK_PAGE_V2_ENABLED; sms: SMS_ENABLED; messenger and messenger_pages: MESSENGER_ENABLED; the others: WEBCHAT_ENABLED). While a key's switch is off it is
 * removed from the customer plan payloads (src/lib/webchat/plan-keys.ts) and the customer plan components
 * skip keys absent from the payload; the platform console always shows them so the owner can set them.
 */
export const SWITCHED_PLAN_KEYS = { features: ['web_chat', 'web_chat_unbranded', 'shop_unbranded', 'link_page_plus', 'link_page', 'sms', 'messenger'], limits: ['web_widgets', 'messenger_pages'] } as const satisfies {
  features: readonly Feature[]; limits: readonly LimitKey[];
};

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
 *  - hard_per_file: checked for each uploaded file; a larger file is refused.
 *  - per_reply: how much one AI reply may read; never refuses, the reply reads less.
 *  - soft: shown and warned about, never blocks.
 */
export const LIMIT_POLICIES = ['hard', 'hard_inbound_exempt', 'hard_addon', 'hard_per_campaign', 'hard_campaign', 'hard_per_file', 'per_reply', 'soft'] as const;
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
  knowledge_sources: 'hard',
  knowledge_file_bytes: 'hard_per_file',
  ai_context_tokens: 'per_reply',
  web_widgets: 'hard',
  messenger_pages: 'hard',
};
/** Limits on one use (a campaign, a file, a reply), not a running total: no usage meter or usage notice. */
export const PER_USE_LIMITS = ['campaign_recipients', 'knowledge_file_bytes', 'ai_context_tokens'] as const satisfies readonly LimitKey[];
/** Limits stored in bytes (shown in KB/MB/GB). */
export const BYTE_LIMITS: readonly LimitKey[] = ['storage_bytes', 'knowledge_base_bytes', 'knowledge_file_bytes'];
/**
 * Fixed ceilings that hold on every plan, an unlimited one (null) included: the source count and the
 * file size bound the work and memory one workspace can take; the context budget bounds one reply.
 */
export const LIMIT_CEILINGS = { knowledge_sources: 1000, knowledge_file_bytes: 50 * 1024 * 1024, ai_context_tokens: 32_000 } as const satisfies Partial<Record<LimitKey, number>>;
/** A plan's value of a ceilinged limit: the plan's own when finite, never more than the ceiling. */
export const withinCeiling = (key: keyof typeof LIMIT_CEILINGS, value: number | null): number =>
  value === null ? LIMIT_CEILINGS[key] : Math.min(Math.max(0, value), LIMIT_CEILINGS[key]);
/** Limits counted per IST calendar month (reset on the 1st, India time). */
export const MONTHLY_LIMITS: readonly LimitKey[] = ['ai_messages', 'ai_tokens_monthly', 'monthly_active_contacts', 'messages_monthly'];
/** Usage-warning thresholds, percent of a finite limit (usage_notices.threshold). */
export const USAGE_NOTICE_THRESHOLDS = [80, 100] as const;
/** v1.3-e, USAGE_ALERT_SETTINGS_ENABLED: the sweep's levels until a workspace saves its own (100 is always one). */
export const DEFAULT_USAGE_ALERT_THRESHOLDS = [80, 90, 100] as const;
export const MAX_USAGE_ALERT_THRESHOLDS = 4;
export const MIN_USAGE_ALERT_THRESHOLD = 10;
