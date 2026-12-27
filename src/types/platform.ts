// Platform console (Phase 14) data shapes. Every one mirrors the fixed columns
// a crm_platform_* function returns: ids, names, counts, statuses and error
// codes only; never message bodies, contact fields, secrets or tokens.

import type { PlatformRole } from '@/lib/platform/permissions';
import { COMPLAINT_KINDS, COMPLAINT_RESULTS, COMPLAINT_SOURCES, LINE_REASONS } from '@/lib/voice/config';

export type LifecycleStatus = 'active' | 'admin_suspended' | 'closing';
export type SupportGrantStatus = 'requested' | 'approved' | 'denied' | 'revoked' | 'expired';
export type ReconciliationKind = 'event_error' | 'intent_unknown' | 'invoice_unissued' | 'state_mismatch' | 'shared_razorpay_key'
  // ca3-a: the prepaid calling balance.
  | 'wallet_mismatch' | 'wallet_left' | 'topup_amount' | 'topup_second_payment' | 'topup_unknown' | 'topup_not_credited'
  | 'topup_refund_unrecorded' | 'topup_dispute'
  // ca3-b: phone numbers of outside workspaces.
  | 'line_left' | 'line_rent_unpaid' | 'line_provider_mismatch';
/** The kinds a fresh look at the provider's subscription cannot settle: the console offers no "Re-fetch from provider" for them. */
export const NO_REFETCH_KINDS: readonly ReconciliationKind[] = ['shared_razorpay_key', 'wallet_mismatch', 'wallet_left', 'topup_amount',
  'topup_second_payment', 'topup_unknown', 'topup_not_credited', 'topup_refund_unrecorded', 'topup_dispute',
  'line_left', 'line_rent_unpaid', 'line_provider_mismatch'];
export type ReconciliationStatus = 'open' | 'resolved';

/** The signed-in, MFA-verified platform admin: an env-listed owner or active platform staff. */
export interface PlatformAdmin {
  userId: string;
  sessionId: string;
  email: string;
  role: PlatformRole;
  /** Listed in PLATFORM_ADMIN_EMAILS (always super_admin; not editable from the console). */
  owner: boolean;
  /** The workspace the admin's own session is in (from the server session, never a request field). */
  accountId: string;
}

/** crm_platform_deletion_preview: what deleting a workspace removes (counts only) and why it may be refused. */
export interface PlatformDeletionPreview {
  account_id: string;
  name: string;
  is_demo: boolean;
  /** Permanently protected from deletion (set only by a migration). */
  deletion_locked: boolean;
  live_subscription: boolean;
  /** A platform admin already ordered it deleted. */
  ordered: boolean;
  members: number;
  /** Members with no other workspace. */
  sole_members: number;
  contacts: number;
  conversations: number;
  messages: number;
  whatsapp_numbers: number;
  instagram_accounts: number;
}

/** crm_platform_demo: the demo workspace. `counts` and `seeded_at` come from the last finished seed. */
export interface PlatformDemo {
  account_id: string;
  name: string;
  slug: string | null;
  created_at: string;
  owner_email: string | null;
  last_requested_at: string | null;
  /** Status of the latest 'platform.demo_seed' job (pending, running, done, failed), or null. */
  seed_status: string | null;
  seeded_at: string | null;
  counts: Record<string, number>;
}

/** crm_platform_staff_list: active staff plus the env-listed owners (id null, read-only). */
export interface PlatformStaffRow {
  id: string | null;
  email: string;
  role: PlatformRole;
  owner: boolean;
  addedByEmail: string | null;
  createdAt: string | null;
  /** A user with this email has signed up. */
  hasAccount: boolean;
  /** That user has a verified two-step factor. */
  hasMfa: boolean;
}

/**
 * crm_platform_subscription_state: the console's grouping of a workspace's subscription. 'legacy': no
 * subscription row at all (unlimited terms, resolving to the enterprise row); 'free': the Free plan.
 */
export const SUBSCRIPTION_STATES = ['paid', 'trial', 'past_due', 'billing_suspended', 'cancelled', 'free', 'legacy'] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];
/** Subscribers-list state filter: a subscription state or a lifecycle hold. */
export const TENANT_STATE_FILTERS = [...SUBSCRIPTION_STATES, 'admin_suspended', 'closing'] as const;
export type TenantStateFilter = (typeof TENANT_STATE_FILTERS)[number];
/** account_subscriptions.status CHECK values. */
export const SUBSCRIPTION_STATUSES = ['trialing', 'active', 'past_due', 'grace', 'suspended', 'cancelled', 'incomplete'] as const;
export type SubscriptionStatusValue = (typeof SUBSCRIPTION_STATUSES)[number];

/** crm_platform_overview: counts only. */
export interface PlatformOverview {
  total: number;
  states: Record<SubscriptionState, number>;
  admin_suspended: number;
  closing: number;
  signups_7d: number;
  signups_30d: number;
  trials_ending_7d: number;
  paid_ending_7d: number;
  by_plan: Record<string, number>;
  whatsapp_numbers: number;
  instagram_accounts: number;
}

export interface PlatformTenantRow {
  accountId: string;
  name: string;
  /** Workspace link name (/w/<slug>). */
  slug: string | null;
  createdAt: string;
  ownerName: string | null;
  ownerEmail: string | null;
  /** The plan the workspace resolves to (enterprise without a subscription, free when not granting). */
  planId: string;
  planVersion: number | null;
  subscriptionStatus: string | null;
  subscriptionState: SubscriptionState;
  trialEndsAt: string | null;
  /** Paid-until. */
  currentPeriodEnd: string | null;
  hasProviderSubscription: boolean;
  whatsappNumbers: number;
  instagramAccounts: number;
  /** Newest session start of any member. */
  lastSignInAt: string | null;
  lifecycleStatus: LifecycleStatus;
  blockManual: boolean;
  /** Set while closing; past it the workspace is listed as "purge due" (purged when WORKSPACE_PURGE_ENABLED=true). */
  purgeAfter: string | null;
  memberCount: number;
  /** Stored usage_counters for the current IST month (metric -> value). */
  usage: Record<string, number>;
}

export interface PlatformTenantDetail {
  account_id: string;
  name: string;
  slug: string | null;
  created_at: string;
  owner_email: string | null;
  owner_user_id: string;
  owner_name: string | null;
  /** The owner's oldest workspace (created_at, then id). */
  is_main: boolean;
  is_demo: boolean;
  /**
   * A provider subscription whose mandate the provider reported authorised (status trialing, active,
   * past_due or grace with a provider subscription id). Last known state, not a live provider check.
   */
  payment_method_on_file: boolean;
  /** The workspace's no-card trial record (billing_trials), if it had one. */
  trial: { started_at: string; ends_at: string } | null;
  plan_id: string;
  plan_version: number | null;
  subscription: {
    plan_id: string;
    status: SubscriptionStatusValue;
    interval: string | null;
    provider: string | null;
    has_provider_subscription: boolean;
    trial_ends_at: string | null;
    plan_version: number | null;
    current_period_end: string | null;
    cancel_at_period_end: boolean;
    scheduled_plan: string | null;
    grace_ends_at: string | null;
    suspended_at: string | null;
  } | null;
  lifecycle: {
    status: LifecycleStatus;
    block_manual: boolean;
    suspended_at: string | null;
    suspend_reason: string | null;
    suspended_by_email: string | null;
    deletion_requested_at: string | null;
    purge_after: string | null;
  };
  /** Set once a platform admin ordered the workspace deleted (the worker then removes it). */
  deletion_order: { requested_at: string; requested_by_email: string } | null;
  members: Record<string, number>;
  usage: Record<string, number>;
  open_reconciliation_items: number;
  support_grants: { id: string; requested_by_email: string; status: SupportGrantStatus; requested_at: string; expires_at: string | null }[];
}

export interface PlatformIntegrationHealthRow {
  accountId: string;
  accountName: string;
  disconnectedNumbers: number;
  numberHealthErrors: number;
  instagramAttention: number;
  metaAdsAttention: number;
  meetingsAttention: number;
  courierAttention: number;
  tokensExpiring: number;
  sharedRazorpayKey: boolean;
}

export interface PlatformJobBacklogRow {
  source: 'jobs' | 'webhook_receipts';
  type: string;
  status: string;
  workspaces: number | null;
  items: number;
  oldest: string | null;
}

/**
 * A WhatsApp webhook entry no workspace or number took (deduplicated, counted). Meta ids and enum
 * names only: never message content.
 */
export interface PlatformUnroutableWebhookRow {
  field: string;
  /** entry.id: usually the WABA id; '' when Meta sent none. */
  entryId: string;
  phoneNumberId: string;
  event: string;
  reason: 'no_workspace' | 'no_number' | 'unhandled' | 'overflow';
  hits: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/**
 * One slow database statement shape (crm_platform_slow_queries, v1.1-b): literals replaced by ?,
 * never parameters or values. Times in milliseconds.
 */
export interface PlatformSlowQueryRow {
  fingerprint: string;
  dbRole: 'app' | 'auth' | 'worker' | 'platform';
  shape: string;
  hits: number;
  totalMs: number;
  maxMs: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

/**
 * A WhatsApp number in the console's WhatsApp accounts list (crm_platform_whatsapp_numbers). Ids, Meta's
 * stored status values and categories only: never a token, verify token, forms key, account detail or message.
 */
export interface PlatformWhatsAppNumberRow {
  id: string;
  accountId: string;
  accountName: string;
  displayName: string | null;
  /** Digits only, as Meta reports it; null until the health sync or a connect fills it. */
  displayPhoneNumber: string | null;
  phoneNumberId: string;
  wabaId: string | null;
  status: string;
  /** Not 'disconnected' and a token is stored. */
  connected: boolean;
  /** 'embedded_signup' when an Embedded Signup connected it, else 'token' (manual connect with a token). */
  connectedVia: 'embedded_signup' | 'token';
  qualityRating: string | null;
  messagingLimitTier: string | null;
  nameStatus: string | null;
  /** The current health check failure category ('token', 'unavailable', ...), null when the last check passed. */
  healthError: string | null;
  healthCheckedAt: string | null;
  /** Meta's current account problem event name (account_update and friends), null when none. */
  accountIssue: string | null;
  accountIssueAt: string | null;
  connectedAt: string | null;
  /** The WABA's payment method ('added' | 'missing'), business verification and account review status; null until the health sync reads them. */
  paymentMethodStatus: string | null;
  businessVerificationStatus: string | null;
  accountReviewStatus: string | null;
  /** Disconnected, failing its health check, quality RED or a current Meta account problem. */
  hasProblem: boolean;
}

/** One Embedded Signup attempt (audit_logs whatsapp_number.embedded_signup_*), fixed fields only. */
export interface PlatformEmbeddedSignupRow {
  id: string;
  at: string;
  accountId: string | null;
  accountName: string | null;
  outcome: 'connected' | 'failed';
  attempt: 'connect' | 'retry' | null;
  /** The failure code ('codeExchangeFailed', 'pinMismatch', ...); null on success. */
  code: string | null;
  step: string | null;
  httpStatus: number | null;
  metaCode: string | null;
  metaSubcode: string | null;
  fbtraceId: string | null;
  /** A success that created a new number (counts toward the weekly onboarding limit). */
  created: boolean;
}

/** WABAs newly onboarded through Embedded Signup in the last rolling 7 days, against Meta's limit. */
export interface PlatformOnboardingWeek {
  count: number;
  limit: number;
  /** 'warning' from 80% of the limit, 'limit' at 100%. */
  level: 'ok' | 'warning' | 'limit';
}

/** GET /api/platform/whatsapp response. */
export interface PlatformWhatsAppAccounts {
  numbers: PlatformWhatsAppNumberRow[];
  /** More numbers match than the list shows (the first 1000). */
  truncated: boolean;
  signups: PlatformEmbeddedSignupRow[];
  onboarding: PlatformOnboardingWeek;
}

/**
 * Voice health (AI phone calls, ca1-d), one window of crm_platform_voice_summary(): the last 24 hours or 7 days.
 * Counts only: never a phone number, a contact, a word of a call or a token.
 */
export interface PlatformVoiceWindow {
  /** Calls by end state. */
  completed: number;
  missed: number;
  failed: number;
  unknown: number;
  /** Phone calls, by the rule of src/lib/voice/confirmation.ts. */
  confirmed: number;
  notConfirmed: number;
  cannotCheck: number;
  /** Plivo knows the call and we have no row: one we should have had, and one that is normal. */
  unseenExpected: number;
  unseenOther: number;
  ambiguous: number;
  /** Closed by the sweep, then settled by Plivo's record. */
  settledLater: number;
  disagrees: number;
  durationGap: number;
  /** Callers turned away with platform_busy or workspace_busy (browser test calls are left out). */
  busy: number;
  /** Plivo code 4590: the media left India. */
  indiaBlock: number;
}

export interface PlatformVoiceSummary {
  /** Plivo's records are complete up to here. */
  readTo: string | null;
  lastOkAt: string | null;
  /** The last failed check's error word ('sign_in_failed', 'too_many', 'unavailable', 'bad_reply'); it may be older than lastOkAt. */
  lastError: string | null;
  lastErrorAt: string | null;
  lastWebhookAt: string | null;
  lines: { pending: number; active: number; paused: number };
  liveNow: number;
  day: PlatformVoiceWindow;
  week: PlatformVoiceWindow;
  /** The middle value over the answered phone calls of the last 7 days that have totals (not over all replies). */
  reply: { calls: number; p50Ms: number | null; p95Ms: number | null };
}

export const VOICE_PROBLEM_KINDS = ['not_confirmed', 'unseen', 'ambiguous', 'disagrees', 'duration_gap', 'busy', 'india_block', 'unknown'] as const;
export type PlatformVoiceProblemKind = (typeof VOICE_PROBLEM_KINDS)[number];

/**
 * One problem of the last 30 days (crm_platform_voice_problems), newest first. Ids and codes only.
 */
export interface PlatformVoiceProblemRow {
  at: string;
  accountId: string | null;
  accountName: string | null;
  kind: PlatformVoiceProblemKind;
  providerCode: number | null;
  /** Plivo's own id of the call, to find it in Plivo's console; null for a problem of our own call. */
  callUuid: string | null;
  /** Plivo says somebody answered; null for a problem of our own call. */
  answered: boolean | null;
  /** For 'unseen': should we have had a row? */
  rowExpected: boolean | null;
  /** Our own state of the call; null when we have no row. */
  callStatus: string | null;
  callId: string | null;
}

/**
 * How well Plivo's records are read. 'not_connected': no check was ever made. 'error': the last check failed.
 * 'late': the records are more than 15 minutes behind. Only 'ok' may be shown in green.
 */
export type PlatformVoiceCheckState = 'not_connected' | 'error' | 'late' | 'ok';

/** GET /api/platform/voice response. */
export interface PlatformVoiceHealth {
  check: PlatformVoiceCheckState;
  /** A call now, any call or missed call in the last 7 days, or a listed problem. */
  hasCalls: boolean;
  summary: PlatformVoiceSummary;
  problems: PlatformVoiceProblemRow[];
  /** The list is full (the newest 100): older problems may exist. */
  truncated: boolean;
}

/** A shop's own web address in the console's list (crm_platform_shop_domains, v1.4-f). Never an unproven claim. */
export interface PlatformShopDomainRow {
  id: string;
  accountId: string;
  accountName: string;
  handle: string | null;
  hostname: string;
  status: 'verified' | 'active' | 'stopped' | 'removing';
  /** The records the hosting console gave for this address, typed in by staff. */
  cnameTarget: string | null;
  txtName: string | null;
  txtValue: string | null;
  verifiedAt: string | null;
  activatedAt: string | null;
  updatedAt: string | null;
  /** Why a stopped address was stopped, or a proven one's record was missed at its last check. */
  checkError: 'not_found' | 'mismatch' | 'taken' | null;
  lastCheckedAt: string | null;
  /** The same address is proven by another workspace too: it must stay in the hosting console. */
  liveElsewhere: boolean;
}
export type PlatformShopDomainAction = 'records' | 'activate' | 'deactivate' | 'release' | 'purge';

/** A failed job (last 7 days) in the Health console. No payload or error text. */
export interface PlatformFailedJobRow {
  id: string;
  type: string;
  accountId: string | null;
  accountName: string | null;
  attempts: number;
  maxAttempts: number;
  /** Its provider outcome is uncertain: reconcile it, never requeue it. */
  needsReconciliation: boolean;
  failedAt: string;
  /** This failure was acknowledged (dismissed) by an admin; null otherwise. The job itself is unchanged. */
  dismissal: { at: string; byEmail: string; reason: string } | null;
}
export type JobRequeueOutcome = 'requeued' | 'not_found' | 'not_failed' | 'needs_reconciliation';
export type JobDismissOutcome = 'dismissed' | 'already_dismissed' | 'not_found' | 'not_failed' | 'needs_reconciliation';

/**
 * crm_platform_revenue: Bodhinox's own subscription revenue (never a workspace's customer revenue). mrrMinor: monthly
 * recurring revenue in minor units per currency, from active paid subscriptions and their plan's active price
 * (normalised to a month). The 30-day counts are workspaces.
 */
export interface PlatformRevenue {
  pricesSet: boolean;
  mrrMinor: Record<string, number>;
  paidSubscriptions: number;
  /** Active paid subscriptions whose plan and interval have no active price (left out of mrrMinor). */
  unpriced: number;
  newPaid30d: number;
  upgrades30d: number;
  downgrades30d: number;
  cancellations30d: number;
}

/** A private staff note about a workspace (crm_platform_notes): staff text, never customer content. */
export interface PlatformWorkspaceNote {
  id: string;
  authorEmail: string;
  body: string;
  createdAt: string;
}

/** A note as the console gets it: mine = written by the signed-in admin (only they may delete it). */
export interface PlatformWorkspaceNoteView extends PlatformWorkspaceNote {
  mine: boolean;
}

export interface PlatformReconciliationItem {
  id: string;
  accountId: string | null;
  accountName: string | null;
  kind: ReconciliationKind;
  sourceRef: string;
  detail: Record<string, unknown>;
  status: ReconciliationStatus;
  openedAt: string;
  resolvedAt: string | null;
  resolvedByEmail: string | null;
  resolutionNote: string | null;
}

export interface PlatformPlanRow {
  id: string;
  name: string;
  sort: number;
  currentVersion: number;
  features: Record<string, unknown>;
  limits: Record<string, unknown>;
  subscribers: number;
  /** Granting subscriptions pinned to an older version than the current one. */
  pinnedOld: number;
}

export interface PlatformPlanVersion {
  id: string;
  version: number;
  features: Record<string, unknown>;
  limits: Record<string, unknown>;
  note: string | null;
  createdByEmail: string | null;
  createdAt: string;
}

export interface PlatformPlanPrice {
  plan: string;
  interval: 'month' | 'quarter' | 'year';
  currency: string;
  amountMinor: number;
  providerPlanId: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PlanPreview {
  plan: string;
  current_version: number;
  /** Workspaces resolving to the live row (no row -> enterprise, non-granting -> free, granting but unpinned). */
  affected_workspaces: number;
  /** Each tightened finite limit; `over` is null for soft and per-campaign limits. */
  tightened: { key: string; current: number | null; next: number; over: number | null }[];
  /** Echo in the publish body; a different draft or a newer version answers 409. */
  preview_hash: string;
}

export interface PlatformSupportGrant {
  id: string;
  accountId: string;
  accountName: string;
  reason: string;
  requestedMinutes: number;
  status: SupportGrantStatus;
  requestedAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
}

/** crm_platform_support_diagnostics: statuses, counts and error codes for one workspace. */
export interface SupportDiagnostics {
  account_id: string;
  grant_id: string;
  expires_at: string;
  subscription: { plan_id: string; status: string; current_period_end: string | null; cancel_at_period_end: boolean; has_provider_subscription: boolean } | null;
  lifecycle: { status: LifecycleStatus; block_manual: boolean } | null;
  usage: Record<string, number>;
  whatsapp_numbers: { id: string; status: string; quality_rating: string | null; messaging_limit_tier: string | null; has_token: boolean;
    health_checked_at: string | null; health_error_at: string | null; registered: boolean }[];
  integrations: {
    instagram: { status: string; last_error_code: string | null; token_expires_at: string | null; last_webhook_at: string | null }[];
    meta_ads: { status: string; last_error_code: string | null; token_expires_at: string | null }[];
    meetings: { provider: string; status: string; last_error_code: string | null; token_expires_at: string | null }[];
    courier: { provider: string; status: string; last_error_code: string | null }[];
    shopify: number;
    woocommerce: number;
    razorpay_commerce: { mode: string; connected_at: string | null }[];
  };
  failed_jobs: { type: string; count: number; last_at: string }[];
  outbound_intents: Record<string, number>;
  billing_intents: Record<string, number>;
  open_payment_exceptions: number;
  open_reconciliation_items: number;
  settings: { ai_summaries: boolean; ai_suggestions: boolean; ai_assessment: boolean; ai_insights: boolean; ai_monthly_token_cap: number | null } | null;
}

export interface PlatformAuditRow {
  id: string;
  adminEmail: string;
  action: string;
  targetAccountId: string | null;
  /** The target workspace's name; null for none or once it was deleted. */
  accountName: string | null;
  targetRef: string | null;
  reason: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

// ---------------------------------------------------------------- console data (owners, channels, activity, team)
/** One workspace of an owner (crm_platform_owners / crm_platform_owner). */
export interface PlatformOwnerWorkspace {
  accountId: string;
  name: string;
  slug: string | null;
  createdAt: string;
  /** The owner's oldest workspace (created_at, then id). */
  isMain: boolean;
  isDemo: boolean;
  /** The plan the workspace resolves to ('enterprise' without a subscription, 'free' when suspended/cancelled/incomplete). */
  planId: string;
  /** The pinned plan version; null for enterprise, an unpinned row or the free fallback. */
  planVersion: number | null;
  subscriptionStatus: SubscriptionStatusValue | null;
  subscriptionState: SubscriptionState;
  lifecycleStatus: LifecycleStatus;
  /** Connected numbers / Instagram accounts that are not disconnected. */
  whatsappNumbers: number;
  instagramAccounts: number;
  memberCount: number;
}

/** GET /api/platform/owners row: one per accounts.owner_user_id. */
export interface PlatformOwnerRow {
  userId: string;
  /** null when the owner's sign-in record no longer exists. */
  name: string | null;
  email: string | null;
  /** auth_users.created_at, else the oldest workspace's created_at. */
  signedUpAt: string;
  /** Newest session start in any workspace. */
  lastSignInAt: string | null;
  workspaceCount: number;
  /** Oldest first. */
  workspaces: PlatformOwnerWorkspace[];
}

/** GET /api/platform/owners/:userId. */
export interface PlatformOwnerDetail extends PlatformOwnerRow {
  /** A verified authenticator factor exists. */
  mfaEnrolled: boolean;
  /** The person's no-card trial (billing_trials), if one was given. */
  trial: { startedAt: string; endsAt: string; accountId: string; accountName: string | null } | null;
}

export interface PlatformWhatsappNumber {
  id: string;
  displayName: string | null;
  phoneNumberId: string;
  wabaId: string | null;
  status: string;
  isDefault: boolean;
  qualityRating: string | null;
  messagingLimitTier: string | null;
  nameStatus: string | null;
  connectedAt: string | null;
  healthCheckedAt: string | null;
  /** A category code ('token', ...), never Meta's message. */
  healthError: string | null;
  metaAccountEvent: string | null;
  metaAccountEventAt: string | null;
}

export interface PlatformInstagramAccount {
  id: string;
  username: string | null;
  name: string | null;
  status: string;
  connectionKind: string;
  connectedAt: string;
  disconnectedAt: string | null;
  tokenExpiresAt: string | null;
  lastWebhookAt: string | null;
  lastErrorCode: string | null;
  webhookSubscribedAt: string | null;
}

/** GET /api/platform/tenants/:id/channels. */
export interface PlatformTenantChannels {
  whatsappNumbers: PlatformWhatsappNumber[];
  instagramAccounts: PlatformInstagramAccount[];
  /** workspace_channels rows; a missing row means the app's default for that channel. */
  channels: { channel: 'whatsapp' | 'instagram'; enabled: boolean; enabledAt: string | null }[];
}

/** GET /api/platform/tenants/:id/activity: analytics_daily sums over `days` days ending `to` (India date). */
export interface PlatformTenantActivity {
  days: number;
  /** YYYY-MM-DD, inclusive. */
  from: string;
  to: string;
  messagesIn: number;
  messagesOut: number;
  messagesByChannel: Record<string, { in: number; out: number }>;
  conversationsOpened: number;
  conversationsResolved: number;
  aiReplies: number;
  aiHandoffs: number;
  paidOrders: number;
  bookings: number;
  /** One entry per day, oldest first, zeros for days without a rollup. */
  series: { day: string; messagesIn: number; messagesOut: number }[];
}

/** GET /api/platform/tenants/:id/members row. */
export interface PlatformTenantMember {
  userId: string;
  name: string | null;
  email: string | null;
  role: 'owner' | 'admin' | 'agent' | 'viewer';
  joinedAt: string;
  /** Newest session start in this workspace. */
  lastSignInAt: string | null;
  /** An agent or viewer limited to some channels (owners and admins never are). */
  channelLimited: boolean;
}

// ---------------------------------------------------------------- entitlement overrides
/** GET /api/platform/tenants/:id/entitlements: one feature, from the plan and a platform admin's override. */
export interface PlatformEntitlementFeature {
  key: string;
  plan: boolean;
  /** The stored override (even when expired; then effective ignores it), or null for none. */
  override: boolean | null;
  effective: boolean;
}

/** One limit; null = unlimited. */
export interface PlatformEntitlementLimit {
  key: string;
  /** The plan's own limit, without add-ons. */
  plan: number | null;
  /** Active add-ons on top of a finite limit (AI packs are spent down instead, so never here). */
  addon: number;
  /** Absent = no override; null = unlimited; a number replaces the plan's limit (add-ons still add). Stored value, even when expired. */
  override?: number | null;
  effective: number | null;
  /** Current usage, counted as the gates count; null where it is not a stored count (per campaign or monthly). */
  used: number | null;
}

export interface PlatformEntitlements {
  plan: { id: string; name: string; version: number | null };
  features: PlatformEntitlementFeature[];
  limits: PlatformEntitlementLimit[];
  override: { reason: string; setByEmail: string; updatedAt: string; expiresAt: string | null } | null;
}

/** PUT /api/platform/tenants/:id/entitlements response. */
export interface PlatformEntitlementsChange extends PlatformEntitlements {
  /** Null: the clean-up runs in the background (archiveQueued). Kept for older clients. */
  archived: number | null;
  /** False (kept for older clients). */
  archiveFailed: boolean;
  /** The live limits changed: items beyond them are archived (never deleted) by a background job queued with the change. */
  archiveQueued: boolean;
}

// ---------------------------------------------------------------- calling balance (ca3-a). Money is whole paise, without GST unless said.

/** One price of a phone call's minute (crm_platform_voice_prices), newest start first; `current` counts for a call beginning now. */
export interface PlatformVoicePrice {
  id: string;
  paise: number;
  validFrom: string;
  createdByEmail: string;
  createdAt: string;
  current: boolean;
}

/** GET /api/platform/voice/price. walletOn: this server charges calls once a price counts. */
export interface PlatformVoicePrices { walletOn: boolean; prices: PlatformVoicePrice[] }

/** One day of India time over all workspaces (crm_platform_voice_usage). notCharged: phone calls without a charge, by reason. */
export interface PlatformVoiceUsageDay {
  day: string;
  calls: number;
  otherCalls: number;
  ourSeconds: number;
  providerCalls: number;
  providerSeconds: number;
  providerMinutes: number;
  chargeableCalls: number;
  chargeableSeconds: number;
  costPaise: number;
  unpricedCalls: number;
  notCharged: Record<string, number>;
  chargedCalls: number;
  chargedSeconds: number;
  chargedPaise: number;
  heardSeconds: number;
  characters: number;
  inputTokens: number;
  outputTokens: number;
  takenOver: number;
}

export const VOICE_WALLET_KINDS = ['credit', 'refund', 'correction'] as const;
export type VoiceWalletKind = (typeof VOICE_WALLET_KINDS)[number];

export interface PlatformVoiceWalletEntry {
  seq: number;
  kind: VoiceWalletKind | 'topup' | 'call' | 'rent';
  /** Below zero when it lowers the balance. */
  paise: number;
  seconds: number | null;
  paisePerMinute: number | null;
  topupId: string | null;
  /** A correction that took back free credit; any other correction took paid money first. */
  fromCredit: boolean;
  createdAt: string;
}

export interface PlatformVoiceTopup {
  id: string;
  creditPaise: number;
  /** What was paid, GST included. */
  chargePaise: number;
  status: 'created' | 'paid' | 'failed' | 'expired';
  /** Its entry less its refunds. */
  leftPaise: number;
  /** What a refund may take from it now, in whole rupees: never held money, never free credit. The database decides (voice_wallet_refundable). */
  refundablePaise: number;
  /** Razorpay's ids, so that staff find the payment in Razorpay's dashboard. */
  orderId: string | null;
  paymentId: string | null;
  paidAt: string | null;
  createdAt: string;
}

/**
 * GET /api/platform/tenants/:id/voice-wallet: the newest 50 entries, 50 paid top-ups and 50 others. matches: the balance equals the sum of its
 * history. creditMaxPaise: the most one free credit may add.
 */
export interface PlatformVoiceWallet {
  walletOn: boolean;
  creditMaxPaise: number;
  balancePaise: number;
  heldPaise: number;
  openHolds: number;
  /** The part of the balance nobody paid for. */
  freeCreditPaise: number;
  dailyCapPaise: number | null;
  monthlyCapPaise: number | null;
  matches: boolean;
  entries: PlatformVoiceWalletEntry[];
  topups: PlatformVoiceTopup[];
}

/** The answer to a credit, correction or refund. leftPaise: what earlier refunds and this one left of the refund's top-up; null for the others. */
export interface VoiceWalletChange {
  changed: boolean;
  balancePaise: number;
  leftPaise: number | null;
}

/**
 * Staff's "Check with Razorpay". 'credited': the money was added now. secondPayments: ids of other completed payments of a paid order; none of
 * them was added to the balance, and they are paid back at Razorpay only.
 */
export interface VoiceTopupCheck {
  result: 'credited' | 'already_credited' | 'topup_amount' | 'topup_second_payment' | 'unknown_topup' | 'not_paid';
  secondPayments: string[];
}

// ---------------------------------------------------------------- phone lines of other workspaces (ca3-b)

/** Why we need something from the customer, or said no: one list for the console and the customer's screen. */
export const VOICE_LINE_REASONS = LINE_REASONS;
export type VoiceLineReason = (typeof VOICE_LINE_REASONS)[number];
/** The steps staff may set. 'approved' comes from the phone company, 'connected' from the operator, 'cancelled' from the customer. */
export const VOICE_LINE_STAFF_STEPS = ['checking', 'needs_customer', 'rejected'] as const;
export type VoiceLineStaffStep = (typeof VOICE_LINE_STAFF_STEPS)[number];

/** A workspace's sub-account and application at the phone company. checkedAt: the last real answer; lastError: one word, null after a good one. */
export interface PlatformVoiceProvider {
  subaccountId: string;
  complianceId: string | null;
  kycStatus: 'unknown' | 'draft' | 'submitted' | 'accepted' | 'rejected' | 'suspended' | 'expired';
  checkedAt: string | null;
  lastError: string | null;
}

export interface PlatformVoiceLineRequest {
  id: string;
  accountId: string;
  accountName: string;
  status: 'submitted' | 'approved' | 'connected' | 'cancelled' | VoiceLineStaffStep;
  /** Typed by the customer, as is legalName. */
  label: string;
  legalName: string;
  documentType: 'gst' | 'udyam' | 'cin';
  area: '022' | '080' | null;
  /** Null in 'needs_customer' when the phone company refused and staff have not chosen the reason yet. */
  reasonCode: string | null;
  createdAt: string;
  closedAt: string | null;
  provider: PlatformVoiceProvider | null;
}

export interface PlatformVoiceLine {
  id: string;
  accountId: string;
  accountName: string;
  label: string;
  /** The last 4 digits of the number; the console never gets more. */
  last4: string;
  status: 'pending' | 'active' | 'paused';
  fallback: 'message' | 'forward';
  /** The staff phone the customer chose is the one that was tested. */
  forwardAllowed: boolean;
  releaseRequestedAt: string | null;
  /** YYYY-MM-DD, the first day not paid; null: no rent. */
  rentPaidTo: string | null;
  createdAt: string;
  /** Set: removed here, but not yet confirmed as given back. */
  deletedAt: string | null;
  provider: PlatformVoiceProvider | null;
  declaration: { declaredOn: string; reference: string; recordedByEmail: string } | null;
}

/** GET /api/platform/voice/lines: open requests first (oldest first), then closed ones, 200 together; at most 500 lines. linesOn: the switch. */
export interface PlatformVoiceLines { linesOn: boolean; requests: PlatformVoiceLineRequest[]; lines: PlatformVoiceLine[] }

// ---------------------------------------------------------------- complaints about AI calls (ca3-d1)

/** One list of codes for the console and the workspace. */
export const VOICE_COMPLAINT_KINDS = COMPLAINT_KINDS, VOICE_COMPLAINT_SOURCES = COMPLAINT_SOURCES, VOICE_COMPLAINT_RESULTS = COMPLAINT_RESULTS;
export type VoiceComplaintKind = (typeof VOICE_COMPLAINT_KINDS)[number];
export type VoiceComplaintSource = (typeof VOICE_COMPLAINT_SOURCES)[number];
export type VoiceComplaintResult = (typeof VOICE_COMPLAINT_RESULTS)[number];

/** Codes and dates only: no phone number and no words. */
export interface PlatformVoiceComplaint {
  id: string;
  accountId: string;
  accountName: string;
  kind: VoiceComplaintKind;
  source: VoiceComplaintSource;
  /** We wrote it down; else an admin of the workspace did. */
  byStaff: boolean;
  /** The workspace named the call. */
  hasCall: boolean;
  createdAt: string;
  /** Null while open, as is result. */
  closedAt: string | null;
  result: VoiceComplaintResult | null;
}

/** GET /api/platform/voice/complaints: the open ones first, oldest first, then the newest closed ones. page counts from 0. linesOn: the switch. */
export interface PlatformVoiceComplaints { linesOn: boolean; page: number; pageSize: number; total: number; items: PlatformVoiceComplaint[] }

// ---------------------------------------------------------------- the pilot of AI calls (ca3-f)

/** The choices of the page, as they stand in its address. */
export const VOICE_PILOT_DAYS = ['7', '14', '28'] as const;
export type VoicePilotDays = (typeof VOICE_PILOT_DAYS)[number];
/** few: under 20 calls or details. A target of 100% (opening, optOut) and complaints are `below` from the first miss. */
export type VoicePilotState = 'good' | 'below' | 'few';

export interface VoicePilotFigure {
  figure: 'delayP50' | 'delayP95' | 'opening' | 'task' | 'captured' | 'written' | 'optOut' | 'minutes';
  /** Milliseconds for the two delays; percent for the others (minutes: how far apart). Null when there is nothing to work it out from. */
  value: number | null;
  /** In the unit of value: at most this for the delays and minutes, at least this for the others. */
  target: number;
  /** The counts behind value: delays, the calls with a reply time of all calls; minutes, our seconds and the phone company's of the calls with both lengths; else a part of a whole. */
  part: number;
  of: number;
  state: VoicePilotState;
}

export interface PlatformVoicePilotLanguage {
  /** Null: the calls have none. */
  language: string | null;
  calls: number;
  /** Calls with our length, and with the phone company's. */
  timedCalls: number;
  providerCalls: number;
  /** Do-not-call entries made in these calls. */
  optOutsVoice: number;
  optOutsKey: number;
  figures: VoicePilotFigure[];
}

export interface PlatformVoicePilotWorkspace {
  accountId: string;
  accountName: string;
  complaintsOperator: number;
  complaintsAuthority: number;
  complaintsState: VoicePilotState;
  /** Do-not-call entries without a counted call. */
  optOutsVoiceOther: number;
  optOutsKeyOther: number;
  languages: PlatformVoicePilotLanguage[];
}

/** GET /api/platform/voice/pilot: the workspaces with at least one figure, by name. linesOn: the switch. */
export interface PlatformVoicePilot { linesOn: boolean; days: VoicePilotDays; workspaces: PlatformVoicePilotWorkspace[] }

/** Error codes the crm_platform_* functions raise (as the exception message). */
export const PLATFORM_DB_ERRORS = ['unknown_plan', 'invalid_plan_terms', 'plan_locked', 'preview_mismatch', 'reason_required',
  'note_required', 'unknown_account', 'invalid_lifecycle_status', 'lifecycle_closing', 'invalid_duration',
  'support_request_open', 'grant_not_active', 'stale_version', 'invalid_subscription_status', 'invalid_subscription_dates',
  'invalid_payment', 'invalid_staff_email', 'invalid_staff_role', 'staff_exists', 'unknown_staff', 'staff_self',
  'demo_exists', 'demo_owner_invalid', 'no_demo', 'demo_workspace', 'own_workspace', 'live_subscription', 'name_mismatch', 'locked_workspace',
  'invalid_entitlement_override', 'invalid_override_expiry', 'provider_subscription_live', 'paid_until_required',
  'staff_last_super_admin', 'platform_forbidden', 'trial_not_extendable',
  'unknown_shop_domain', 'shop_domain_state', 'invalid_shop_domain_records',
  // ca3-a: the calling balance and its price.
  'invalid_voice_price', 'voice_price_in_past', 'invalid_wallet_entry', 'wallet_request_reused', 'unknown_topup', 'wallet_refund_too_high',
  'wallet_balance_too_low', 'wallet_refund_free_credit', 'wallet_free_credit_too_low', 'wallet_history_differs',
  // ca3-b: phone lines of other workspaces.
  'unknown_voice_line_request', 'invalid_voice_line_request', 'voice_line_request_move', 'invalid_provider_id', 'provider_id_in_use',
  'unknown_voice_line', 'invalid_voice_declaration', 'voice_declaration_exists', 'unknown_voice_declaration',
  // ca3-d1: complaints about AI calls, and the do-not-call list.
  'invalid_voice_complaint', 'unknown_voice_complaint', 'voice_complaint_closed', 'invalid_phone', 'reason_has_number'] as const;
export type PlatformDbErrorCode = (typeof PLATFORM_DB_ERRORS)[number];
