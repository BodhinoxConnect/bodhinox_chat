// Typed wrappers for every crm_platform_* function, through the platform
// console role (bodhinox_platform: EXECUTE on these functions only, no table
// grants). Callers have already passed requirePlatformAdmin; the admin email
// passed here is the session-verified one, never a request field.

import { AuthError } from '@/lib/auth/errors';
import { dataError } from '@/lib/data/errors';
import { getPlatformPrisma } from '@/lib/db/prisma';
import {
  PLATFORM_DB_ERRORS,
  type JobDismissOutcome,
  type JobRequeueOutcome,
  type LifecycleStatus,
  type PlatformFailedJobRow,
  type PlanPreview,
  type PlatformAuditRow,
  type PlatformDemo,
  type PlatformDbErrorCode,
  type PlatformDeletionPreview,
  type PlatformIntegrationHealthRow,
  type PlatformJobBacklogRow,
  type PlatformUnroutableWebhookRow,
  type PlatformSlowQueryRow,
  type PlatformEmbeddedSignupRow,
  type PlatformWhatsAppNumberRow,
  type PlatformOverview,
  VOICE_PROBLEM_KINDS,
  type PlatformVoiceComplaint,
  type PlatformVoiceComplaints,
  type PlatformVoiceProblemKind,
  type PlatformVoiceLine,
  type PlatformVoiceLineRequest,
  type PlatformVoiceLines,
  type PlatformVoicePrice,
  type PlatformVoiceProvider,
  type VoiceLineStaffStep,
  type PlatformVoiceProblemRow,
  type PlatformVoiceSummary,
  type PlatformVoiceTopup,
  type PlatformVoiceUsageDay,
  type PlatformVoiceWallet,
  type VoiceComplaintKind,
  type VoiceComplaintResult,
  type VoiceComplaintSource,
  type VoiceWalletChange,
  type PlatformVoiceWalletEntry,
  type VoiceWalletKind,
  type PlatformVoiceWindow,
  type PlatformShopDomainAction,
  type PlatformShopDomainRow,
  type SubscriptionState,
  type SubscriptionStatusValue,
  type TenantStateFilter,
  type PlatformPlanPrice,
  type PlatformPlanRow,
  type PlatformPlanVersion,
  type PlatformReconciliationItem,
  type PlatformRevenue,
  type PlatformWorkspaceNote,
  type PlatformStaffRow,
  type PlatformSupportGrant,
  type PlatformTenantDetail,
  type PlatformTenantRow,
  type ReconciliationStatus,
  type SupportDiagnostics,
  type SupportGrantStatus,
} from '@/types/platform';
import type { PlatformRole } from './permissions';
import type { PlatformOwnerDetail, PlatformOwnerRow, PlatformOwnerWorkspace, PlatformTenantActivity, PlatformTenantChannels,
  PlatformTenantMember } from '@/types/platform';

const STATUS: Record<PlatformDbErrorCode, number> = {
  unknown_plan: 404, unknown_account: 404, invalid_plan_terms: 400, plan_locked: 403, preview_mismatch: 409,
  reason_required: 400, note_required: 400, invalid_lifecycle_status: 400, lifecycle_closing: 409, invalid_duration: 400,
  support_request_open: 409, grant_not_active: 403, stale_version: 409,
  invalid_subscription_status: 400, invalid_subscription_dates: 400, invalid_payment: 400,
  invalid_staff_email: 400, invalid_staff_role: 400, staff_exists: 409, unknown_staff: 404, staff_self: 409,
  demo_exists: 409, demo_owner_invalid: 409, no_demo: 404,
  demo_workspace: 409, own_workspace: 409, live_subscription: 409, name_mismatch: 400, locked_workspace: 409,
  invalid_entitlement_override: 400, invalid_override_expiry: 400,
  provider_subscription_live: 409, paid_until_required: 400, staff_last_super_admin: 409, platform_forbidden: 403,
  trial_not_extendable: 409,
  unknown_shop_domain: 404, shop_domain_state: 409, invalid_shop_domain_records: 400,
  invalid_voice_price: 400, voice_price_in_past: 400, invalid_wallet_entry: 400, wallet_request_reused: 409, unknown_topup: 404,
  wallet_refund_too_high: 409, wallet_balance_too_low: 409, wallet_refund_free_credit: 409, wallet_free_credit_too_low: 409, wallet_history_differs: 409,
  unknown_voice_line_request: 404, invalid_voice_line_request: 400, voice_line_request_move: 409, invalid_provider_id: 400, provider_id_in_use: 409,
  unknown_voice_line: 404, invalid_voice_declaration: 400, voice_declaration_exists: 409, unknown_voice_declaration: 409,
  invalid_voice_complaint: 400, unknown_voice_complaint: 404, voice_complaint_closed: 409, invalid_phone: 400, reason_has_number: 400,
};

/** A refusal raised inside a crm_platform_* function, with its fixed code. */
export class PlatformDbError extends AuthError {
  constructor(readonly platformCode: PlatformDbErrorCode) {
    super(platformCode, STATUS[platformCode], platformCode);
    this.name = 'PlatformDbError';
  }
}

/** Maps a database error raised by a crm_platform_* function to its code; anything else is rethrown unchanged. */
export function platformDbError(error: unknown): never {
  const message = error instanceof Error ? error.message : '';
  const code = PLATFORM_DB_ERRORS.find((c) => new RegExp(`\\b${c}\\b`).test(message));
  if (code) throw new PlatformDbError(code);
  throw error;
}

async function call<T>(run: (db: ReturnType<typeof getPlatformPrisma>) => Promise<T>): Promise<T> {
  try {
    return await run(getPlatformPrisma());
  } catch (error) {
    return platformDbError(error);
  }
}

const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : Number(v ?? 0));
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const isoOrNull = (v: unknown): string | null => (v == null ? null : iso(v));
const numbers = (v: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries((v ?? {}) as Record<string, unknown>).map(([k, x]) => [k, num(x)]));

// ---------------------------------------------------------------- tenants
/** Keyset position: created_at at microsecond precision and the row id (null: every row at that instant). */
export interface KeysetCursor { at: string; id: string | null }

/** Newest first; `cursorAt` (microsecond precision) and `accountId` of the last row fetch the next page. */
export async function platformTenants(input: { search?: string | null; cursor?: KeysetCursor | null; limit?: number;
  state?: TenantStateFilter | null; plan?: string | null }): Promise<(PlatformTenantRow & { cursorAt: string })[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_tenants(${input.search?.trim().slice(0, 200) || null}, ${input.cursor?.at ?? null}::timestamptz,
      ${input.cursor?.id ?? null}::uuid, ${input.limit ?? 50}::int, ${input.state ?? null}::text, ${input.plan ?? null}::text)`);
  return rows.map((r) => ({
    cursorAt: String(r.cursor_at),
    accountId: String(r.account_id), name: String(r.name), slug: (r.slug as string | null) ?? null, createdAt: iso(r.created_at),
    ownerName: (r.owner_name as string | null) ?? null, ownerEmail: (r.owner_email as string | null) ?? null, planId: String(r.plan_id),
    planVersion: r.plan_version == null ? null : num(r.plan_version), subscriptionStatus: (r.subscription_status as string | null) ?? null,
    subscriptionState: r.subscription_state as SubscriptionState, trialEndsAt: isoOrNull(r.trial_ends_at),
    currentPeriodEnd: isoOrNull(r.current_period_end), hasProviderSubscription: r.has_provider_subscription === true,
    whatsappNumbers: num(r.whatsapp_numbers), instagramAccounts: num(r.instagram_accounts), lastSignInAt: isoOrNull(r.last_sign_in_at),
    lifecycleStatus: r.lifecycle_status as LifecycleStatus, blockManual: r.block_manual === true, purgeAfter: isoOrNull(r.purge_after),
    memberCount: num(r.member_count), usage: numbers(r.usage),
  }));
}

/** Bodhinox's own subscription revenue and the last 30 days' subscription moves (crm_platform_revenue). */
export async function platformRevenue(): Promise<PlatformRevenue> {
  const rows = await call((db) => db.$queryRaw<{ revenue: Record<string, unknown> }[]>`SELECT crm_platform_revenue() AS revenue`);
  const r = rows[0].revenue;
  return {
    pricesSet: r.prices_set === true, mrrMinor: numbers(r.mrr_minor), paidSubscriptions: num(r.paid_subscriptions), unpriced: num(r.unpriced),
    newPaid30d: num(r.new_paid_30d), upgrades30d: num(r.upgrades_30d), downgrades30d: num(r.downgrades_30d),
    cancellations30d: num(r.cancellations_30d),
  };
}

/** Dashboard counts (crm_platform_overview). */
export async function platformOverview(): Promise<PlatformOverview> {
  const rows = await call((db) => db.$queryRaw<{ overview: Record<string, unknown> }[]>`SELECT crm_platform_overview() AS overview`);
  const o = rows[0].overview;
  return {
    total: num(o.total), states: numbers(o.states) as PlatformOverview['states'], admin_suspended: num(o.admin_suspended), closing: num(o.closing),
    signups_7d: num(o.signups_7d), signups_30d: num(o.signups_30d), trials_ending_7d: num(o.trials_ending_7d), paid_ending_7d: num(o.paid_ending_7d),
    by_plan: numbers(o.by_plan), whatsapp_numbers: num(o.whatsapp_numbers), instagram_accounts: num(o.instagram_accounts),
  };
}

export interface SubscriptionSnapshot {
  plan_id: string;
  status: SubscriptionStatusValue;
  trial_ends_at: string | null;
  current_period_end: string | null;
  plan_version: number | null;
}

/**
 * Sets a workspace's subscription (validated and audited in SQL); before is null when it had none. archiveQueued: the
 * downgrade clean-up job was queued in the same transaction. duplicate: the same offline payment was recorded before
 * (nothing written; the first result is returned).
 */
export async function platformSetSubscription(input: { accountId: string; adminEmail: string; reason: string; plan: string;
  status: SubscriptionStatusValue; trialEndsAt: Date | null; currentPeriodEnd: Date | null;
  payment: { amountMinor: number; currency: string; paidAt: Date; reference: string | null } | null; acknowledgeProviderSubscription?: boolean }):
  Promise<{ changed: boolean; before: SubscriptionSnapshot | null; after: SubscriptionSnapshot | null; archiveQueued: boolean; duplicate: boolean }> {
  const p = input.payment;
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; before?: SubscriptionSnapshot | null; after?: SubscriptionSnapshot;
    archive_queued?: boolean; duplicate?: boolean } }[]>`
    SELECT crm_platform_set_subscription(${input.accountId}::uuid, ${input.adminEmail}, ${input.reason}, ${input.plan}, ${input.status},
      ${input.trialEndsAt}::timestamptz, ${input.currentPeriodEnd}::timestamptz, ${p ? BigInt(p.amountMinor) : null}::bigint,
      ${p?.currency ?? null}::text, ${p?.paidAt ?? null}::timestamptz, ${p?.reference ?? null}::text,
      ${input.acknowledgeProviderSubscription === true}::boolean) AS result`);
  const r = rows[0].result;
  return { changed: r.changed === true, before: r.before ?? null, after: r.after ?? null, archiveQueued: r.archive_queued === true,
    duplicate: r.duplicate === true };
}

/**
 * Adds 7 or 14 days to a provider-less trial through crm_platform_set_subscription (validated and audited there).
 * expectedTrialEndsAt: the trial end the admin saw ('stale_version' when it moved since, so a repeat never extends twice).
 */
export async function platformExtendTrial(input: { accountId: string; adminEmail: string; days: 7 | 14; reason: string;
  expectedTrialEndsAt: Date }): Promise<{ changed: boolean; after: SubscriptionSnapshot | null }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; after?: SubscriptionSnapshot } }[]>`
    SELECT crm_platform_extend_trial(${input.accountId}::uuid, ${input.adminEmail}, ${input.days}::int, ${input.reason},
      ${input.expectedTrialEndsAt}::timestamptz) AS result`);
  const r = rows[0].result;
  return { changed: r.changed === true, after: r.after ?? null };
}

/** v1.4-q break-glass: removes a member's two-step login and ends their sessions. `member` false: not in that workspace. */
export async function platformResetMemberMfa(input: { accountId: string; userId: string; adminEmail: string; reason: string }):
  Promise<{ member: boolean; changed: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; code?: string } }[]>`
    SELECT crm_platform_reset_member_mfa(${input.accountId}::uuid, ${input.userId}::uuid, ${input.adminEmail}, ${input.reason}) AS result`);
  return { member: rows[0].result.code !== 'not_member', changed: rows[0].result.changed === true };
}

/** v3.2-a lock-out support: takes a member's custom role away and ends their sessions; they keep the standing role. */
export async function platformClearCustomRole(input: { accountId: string; userId: string; adminEmail: string; reason: string }):
  Promise<{ member: boolean; changed: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; code?: string } }[]>`
    SELECT crm_platform_clear_custom_role(${input.accountId}::uuid, ${input.userId}::uuid, ${input.adminEmail}, ${input.reason}) AS result`);
  return { member: rows[0].result.code !== 'not_member', changed: rows[0].result.changed === true };
}

/** v1.4-s break-glass: turns off a workspace's list of allowed addresses and keeps its entries. `changed` false: it was off. */
export async function platformDisableIpAllowlist(input: { accountId: string; adminEmail: string; reason: string }): Promise<{ changed: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean } }[]>`
    SELECT crm_platform_disable_ip_allowlist(${input.accountId}::uuid, ${input.adminEmail}, ${input.reason}) AS result`);
  return { changed: rows[0].result.changed === true };
}

export async function platformTenant(accountId: string): Promise<PlatformTenantDetail | null> {
  const rows = await call((db) => db.$queryRaw<{ detail: PlatformTenantDetail | null }[]>`
    SELECT crm_platform_tenant(${accountId}::uuid) AS detail`);
  return rows[0]?.detail ?? null;
}

// ---------------------------------------------------------------- workspace deletion
/** What deleting the workspace removes (counts only); null when it does not exist. */
export async function platformDeletionPreview(accountId: string): Promise<PlatformDeletionPreview | null> {
  const rows = await call((db) => db.$queryRaw<{ preview: Record<string, unknown> | null }[]>`
    SELECT crm_platform_deletion_preview(${accountId}::uuid) AS preview`);
  const p = rows[0]?.preview;
  if (!p) return null;
  return {
    account_id: String(p.account_id), name: String(p.name), is_demo: p.is_demo === true, deletion_locked: p.deletion_locked === true, live_subscription: p.live_subscription === true,
    ordered: p.ordered === true, members: num(p.members), sole_members: num(p.sole_members), contacts: num(p.contacts),
    conversations: num(p.conversations), messages: num(p.messages), whatsapp_numbers: num(p.whatsapp_numbers),
    instagram_accounts: num(p.instagram_accounts),
  };
}

/** The ids among these (at most 100) that have a deletion order. */
export async function platformDeletionOrders(accountIds: string[]): Promise<Set<string>> {
  if (accountIds.length === 0) return new Set();
  const rows = await call((db) => db.$queryRaw<{ account_id: string }[]>`
    SELECT account_id::text AS account_id FROM crm_platform_deletion_orders(${accountIds.slice(0, 100)}::uuid[])`);
  return new Set(rows.map((r) => r.account_id));
}

/**
 * Orders the workspace deleted (validated, audited and the purge job queued in SQL, one call).
 * created=false when it was already ordered. adminAccountId is the admin session's workspace.
 */
export async function platformDeleteWorkspace(input: { accountId: string; adminEmail: string; adminUserId: string; adminAccountId: string;
  confirmName: string; reason: string }): Promise<{ created: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { created: boolean } }[]>`
    SELECT crm_platform_delete_workspace(${input.accountId}::uuid, ${input.adminEmail}, ${input.adminUserId}::uuid,
      ${input.adminAccountId}::uuid, ${input.confirmName}, ${input.reason}) AS result`);
  return { created: rows[0]?.result?.created === true };
}

// ---------------------------------------------------------------- health
export async function platformIntegrationHealth(platformKeyId: string | null): Promise<PlatformIntegrationHealthRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_integration_health(${platformKeyId || null})`);
  return rows.map((r) => ({
    accountId: String(r.account_id), accountName: String(r.account_name),
    disconnectedNumbers: num(r.disconnected_numbers), numberHealthErrors: num(r.number_health_errors),
    instagramAttention: num(r.instagram_attention), metaAdsAttention: num(r.meta_ads_attention),
    meetingsAttention: num(r.meetings_attention), courierAttention: num(r.courier_attention),
    tokensExpiring: num(r.tokens_expiring), sharedRazorpayKey: r.shared_razorpay_key === true,
  }));
}

export async function platformJobBacklog(): Promise<PlatformJobBacklogRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_job_backlog()`);
  return rows.map((r) => ({
    source: r.source as PlatformJobBacklogRow['source'], type: String(r.type), status: String(r.status),
    workspaces: r.workspaces == null ? null : num(r.workspaces), items: num(r.items), oldest: isoOrNull(r.oldest),
  }));
}

/** WhatsApp webhook entries no workspace or number took, most recently seen first (at most 100). */
export async function platformUnroutableWebhooks(): Promise<PlatformUnroutableWebhookRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_unroutable_webhooks()`);
  return rows.map((r) => ({
    field: String(r.field), entryId: String(r.entry_id), phoneNumberId: String(r.phone_number_id), event: String(r.event),
    reason: r.reason as PlatformUnroutableWebhookRow['reason'], hits: num(r.hits), firstSeenAt: iso(r.first_seen_at), lastSeenAt: iso(r.last_seen_at),
  }));
}

/** The slowest statement shapes seen in the last 7 days, most total time first (at most 50). */
export async function platformSlowQueries(): Promise<PlatformSlowQueryRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_slow_queries()`);
  return rows.map((r) => ({
    fingerprint: String(r.fingerprint), dbRole: r.db_role as PlatformSlowQueryRow['dbRole'], shape: String(r.shape), hits: num(r.hits),
    totalMs: num(r.total_ms), maxMs: num(r.max_ms), firstSeenAt: iso(r.first_seen_at), lastSeenAt: iso(r.last_seen_at),
  }));
}

/**
 * Every WhatsApp number across workspaces, problems first (crm_platform_whatsapp_numbers): status 'all' | 'connected' |
 * 'disconnected', problem=true for numbers with a problem only, at most `limit` rows (1..1001).
 */
export async function platformWhatsAppNumbers(status: 'all' | 'connected' | 'disconnected', problem: boolean, limit: number): Promise<PlatformWhatsAppNumberRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_whatsapp_numbers(${status}::text, ${problem}::boolean, ${limit}::int)`);
  const s = (v: unknown): string | null => (v == null || v === '' ? null : String(v));
  return rows.map((r) => ({
    id: String(r.id), accountId: String(r.account_id), accountName: String(r.account_name), displayName: s(r.display_name),
    displayPhoneNumber: s(r.display_phone_number), phoneNumberId: String(r.phone_number_id), wabaId: s(r.waba_id), status: String(r.status),
    connected: r.connected === true, connectedVia: r.connected_via === 'embedded_signup' ? 'embedded_signup' : 'token',
    qualityRating: s(r.quality_rating), messagingLimitTier: s(r.messaging_limit_tier), nameStatus: s(r.name_status),
    healthError: s(r.health_error), healthCheckedAt: isoOrNull(r.health_checked_at), accountIssue: s(r.account_issue),
    accountIssueAt: isoOrNull(r.account_issue_at), connectedAt: isoOrNull(r.connected_at), paymentMethodStatus: s(r.payment_method_status),
    businessVerificationStatus: s(r.business_verification_status), accountReviewStatus: s(r.account_review_status), hasProblem: r.has_problem === true,
  }));
}

/** Shops' own addresses that staff connect by hand: to remove first, then stopped, to connect, active (crm_platform_shop_domains; at most 500). */
export async function platformShopDomains(): Promise<PlatformShopDomainRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_shop_domains()`);
  const s = (v: unknown): string | null => (v == null || v === '' ? null : String(v));
  return rows.map((r) => ({
    id: String(r.id), accountId: String(r.account_id), accountName: String(r.account_name ?? ''), handle: s(r.handle), hostname: String(r.hostname),
    status: r.status as PlatformShopDomainRow['status'], cnameTarget: s(r.cname_target), txtName: s(r.provider_txt_name), txtValue: s(r.provider_txt_value),
    verifiedAt: isoOrNull(r.verified_at), activatedAt: isoOrNull(r.activated_at), updatedAt: isoOrNull(r.updated_at), liveElsewhere: r.live_elsewhere === true,
    checkError: s(r.check_error) as PlatformShopDomainRow['checkError'], lastCheckedAt: isoOrNull(r.last_checked_at),
  }));
}

/** One staff step on a shop address (crm_platform_shop_domain_set: state-checked under a row lock and audited there). */
export async function platformShopDomainSet(input: { id: string; adminEmail: string; action: PlatformShopDomainAction; reason?: string | null;
  cnameTarget?: string | null; txtName?: string | null; txtValue?: string | null }): Promise<{ accountId: string; hostname: string; handle: string | null; status: string }> {
  const rows = await call((db) => db.$queryRaw<{ result: { account_id: string; hostname: string; handle: string | null; status: string } }[]>`
    SELECT crm_platform_shop_domain_set(${input.id}::uuid, ${input.adminEmail}, ${input.action}, ${input.reason ?? null}::text,
      ${input.cnameTarget ?? null}::text, ${input.txtName ?? null}::text, ${input.txtValue ?? null}::text) AS result`);
  const r = rows[0].result;
  return { accountId: r.account_id, hostname: r.hostname, handle: r.handle ?? null, status: r.status };
}

/** Recent Embedded Signup attempts across workspaces, newest first (crm_platform_embedded_signups; at most 200). */
export async function platformEmbeddedSignups(failuresOnly: boolean, limit: number): Promise<PlatformEmbeddedSignupRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_embedded_signups(${failuresOnly}::boolean, ${limit}::int)`);
  const s = (v: unknown): string | null => (v == null ? null : String(v));
  return rows.map((r) => ({
    id: String(r.id), at: iso(r.created_at), accountId: s(r.account_id), accountName: s(r.account_name),
    outcome: r.outcome === 'connected' ? 'connected' : 'failed', attempt: r.attempt === 'connect' || r.attempt === 'retry' ? r.attempt : null,
    code: s(r.code), step: s(r.step), httpStatus: r.http_status == null ? null : num(r.http_status), metaCode: s(r.meta_code),
    metaSubcode: s(r.meta_subcode), fbtraceId: s(r.fbtrace_id), created: r.created === true,
  }));
}

/** Distinct WABAs first onboarded through Embedded Signup in the last rolling 7 days. */
export async function platformEmbeddedSignupWeek(): Promise<number> {
  const rows = await call((db) => db.$queryRaw<{ count: unknown }[]>`SELECT crm_platform_embedded_signup_week() AS count`);
  return num(rows[0]?.count);
}

/** AI phone calls: how well Plivo's records are read, lines, and counts of the last 24 hours and 7 days (crm_platform_voice_summary). */
export async function platformVoiceSummary(): Promise<PlatformVoiceSummary> {
  const rows = await call((db) => db.$queryRaw<{ summary: Record<string, unknown> }[]>`SELECT crm_platform_voice_summary() AS summary`);
  const r = rows[0].summary;
  const time = (v: unknown): string | null => (v == null ? null : new Date(String(v)).toISOString());
  const maybe = (v: unknown): number | null => (v == null ? null : num(v));
  const window = (v: unknown): PlatformVoiceWindow => {
    const w = (v ?? {}) as Record<string, unknown>;
    return {
      completed: num(w.completed), missed: num(w.missed), failed: num(w.failed), unknown: num(w.unknown), confirmed: num(w.confirmed),
      notConfirmed: num(w.not_confirmed), cannotCheck: num(w.cannot_check), unseenExpected: num(w.unseen_expected), unseenOther: num(w.unseen_other),
      ambiguous: num(w.ambiguous), settledLater: num(w.settled_late), disagrees: num(w.disagrees), durationGap: num(w.duration_gap),
      busy: num(w.busy), indiaBlock: num(w.india_block),
    };
  };
  const lines = (r.lines ?? {}) as Record<string, unknown>;
  const reply = (r.reply_7d ?? {}) as Record<string, unknown>;
  return {
    readTo: time(r.read_to), lastOkAt: time(r.last_ok_at), lastError: (r.last_error as string | null) ?? null, lastErrorAt: time(r.last_error_at),
    lastWebhookAt: time(r.last_webhook_at), lines: { pending: num(lines.pending), active: num(lines.active), paused: num(lines.paused) },
    liveNow: num(r.live_calls), day: window(r.last_24h), week: window(r.last_7d),
    reply: { calls: num(reply.calls), p50Ms: maybe(reply.p50_ms), p95Ms: maybe(reply.p95_ms) },
  };
}

/** Calls that need a look in the last 30 days, newest first (crm_platform_voice_problems; at most 100). Fixed columns: ids and codes only. */
export async function platformVoiceProblems(limit: number): Promise<PlatformVoiceProblemRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_voice_problems(${limit}::int)`);
  const s = (v: unknown): string | null => (v == null ? null : String(v));
  const flag = (v: unknown): boolean | null => (v == null ? null : v === true);
  return rows.filter((r) => (VOICE_PROBLEM_KINDS as readonly unknown[]).includes(r.kind)).map((r) => ({
    at: iso(r.at), accountId: s(r.account_id), accountName: s(r.account_name), kind: r.kind as PlatformVoiceProblemKind,
    providerCode: r.provider_code == null ? null : num(r.provider_code), callUuid: s(r.call_uuid), answered: flag(r.answered),
    rowExpected: flag(r.row_expected), callStatus: s(r.call_status), callId: s(r.call_id),
  }));
}

// ---------------------------------------------------------------- calling balance (ca3-a)
const voicePrice = (r: Record<string, unknown>): PlatformVoicePrice => ({ id: String(r.id), paise: num(r.paise), validFrom: iso(r.valid_from),
  createdByEmail: String(r.created_by_email), createdAt: iso(r.created_at), current: r.current === true });

export async function platformVoicePrices(): Promise<PlatformVoicePrice[]> {
  return (await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_voice_prices()`)).map(voicePrice);
}

/** Adds a price (audited in SQL); validFrom null = from now on. */
export async function platformVoicePriceSet(input: { paise: number; validFrom: Date | null; adminEmail: string; reason: string }): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_voice_price_set(${BigInt(input.paise)}::bigint, ${input.validFrom}::timestamptz, ${input.adminEmail}, ${input.reason}) AS id`);
  return String(rows[0].id);
}

/** One row per day of India time, both days included. */
export async function platformVoiceUsage(from: string, to: string): Promise<PlatformVoiceUsageDay[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT to_char(u.day, 'YYYY-MM-DD') AS on_day, u.* FROM crm_platform_voice_usage(${from}::date, ${to}::date) u ORDER BY u.day`);
  return rows.map((r) => ({
    day: String(r.on_day), calls: num(r.calls), otherCalls: num(r.other_calls), ourSeconds: num(r.our_seconds), providerCalls: num(r.provider_calls),
    providerSeconds: num(r.provider_seconds), providerMinutes: num(r.provider_minutes), chargeableCalls: num(r.chargeable_calls),
    chargeableSeconds: num(r.chargeable_seconds), costPaise: num(r.cost_paise), unpricedCalls: num(r.unpriced_calls), notCharged: numbers(r.not_charged),
    chargedCalls: num(r.charged_calls), chargedSeconds: num(r.charged_seconds), chargedPaise: num(r.charged_paise), heardSeconds: num(r.heard_seconds),
    characters: num(r.characters), inputTokens: num(r.input_tokens), outputTokens: num(r.output_tokens), takenOver: num(r.taken_over),
  }));
}

/** Null for an unknown workspace. */
export async function platformVoiceWallet(accountId: string): Promise<Omit<PlatformVoiceWallet, 'walletOn' | 'creditMaxPaise'> | null> {
  const rows = await call((db) => db.$queryRaw<{ wallet: Record<string, unknown> | null }[]>`SELECT crm_platform_voice_wallet(${accountId}::uuid) AS wallet`);
  const w = rows[0].wallet;
  if (!w) return null;
  const maybe = (v: unknown): number | null => (v == null ? null : num(v));
  const text = (v: unknown): string | null => (v == null ? null : String(v));
  const time = (v: unknown): string => new Date(String(v)).toISOString();
  return {
    balancePaise: num(w.balance_paise), heldPaise: num(w.held_paise), openHolds: num(w.open_holds), freeCreditPaise: num(w.free_credit_paise), dailyCapPaise: maybe(w.daily_cap_paise),
    monthlyCapPaise: maybe(w.monthly_cap_paise), matches: w.matches === true,
    entries: (w.entries as Record<string, unknown>[]).map((e) => ({ seq: num(e.seq), kind: e.kind as PlatformVoiceWalletEntry['kind'], paise: num(e.amount_paise),
      seconds: maybe(e.seconds), paisePerMinute: maybe(e.paise_per_minute), topupId: text(e.topup_id), fromCredit: e.from_credit === true, createdAt: time(e.created_at) })),
    topups: (w.topups as Record<string, unknown>[]).map((p) => ({ id: String(p.id), creditPaise: num(p.credit_paise), chargePaise: num(p.charge_paise),
      status: p.status as PlatformVoiceTopup['status'], leftPaise: num(p.left_paise), refundablePaise: num(p.refundable_paise), orderId: text(p.provider_order_id), paymentId: text(p.provider_payment_id),
      paidAt: p.paid_at == null ? null : time(p.paid_at), createdAt: time(p.created_at) })),
  };
}

/** Staff add or take money (audited in SQL). The same requestId again changes nothing and answers changed: false. */
export async function platformVoiceWalletEntry(input: { accountId: string; kind: VoiceWalletKind; paise: number; topupId: string | null; fromCredit: boolean;
  requestId: string; adminEmail: string; reason: string }): Promise<VoiceWalletChange> {
  const rows = await call((db) => db.$queryRaw<{ result: Record<string, unknown> }[]>`
    SELECT crm_platform_voice_wallet_entry(${input.accountId}::uuid, ${input.kind}, ${BigInt(input.paise)}::bigint, ${input.topupId}::uuid,
      ${input.requestId}::uuid, ${input.adminEmail}, ${input.reason}, ${input.fromCredit}::boolean) AS result`);
  const { changed, balance_paise: balance, left_paise: left } = rows[0].result;
  return { changed: changed === true, balancePaise: num(balance), leftPaise: left == null ? null : num(left) };
}

// ---------------------------------------------------------------- phone lines of other workspaces (ca3-b)
/**
 * As call(). PostgreSQL stops one of two staff who change the same rows crosswise (40P01), and a change for a workspace erased at that moment
 * (23503). Nothing was written then, so it is a refusal and not a failure.
 */
async function lineCall<T>(run: Parameters<typeof call<T>>[0]): Promise<T> {
  try {
    return await call(run);
  } catch (error) {
    if (['40P01', '23503'].includes(dataError(error).code ?? '')) throw new AuthError('try_again', 409, 'try_again');
    throw error;
  }
}

/** Requests and lines of every workspace: provider ids, states and the last 4 digits, never a whole phone number. */
export async function platformVoiceLines(): Promise<Omit<PlatformVoiceLines, 'linesOn'>> {
  type Row = Record<string, unknown>;
  const rows = await call((db) => db.$queryRaw<{ found: { requests: Row[]; lines: Row[] } }[]>`SELECT crm_platform_voice_lines() AS found`);
  const text = (v: unknown): string | null => (v == null ? null : String(v));
  const time = (v: unknown): string | null => (v == null ? null : new Date(String(v)).toISOString());
  const provider = (v: unknown): PlatformVoiceProvider | null => {
    const p = v as Row | null;
    return p && { subaccountId: String(p.subaccount_id), complianceId: text(p.compliance_id), kycStatus: p.kyc_status as PlatformVoiceProvider['kycStatus'],
      checkedAt: time(p.checked_at), lastError: text(p.last_error) };
  };
  return {
    requests: rows[0].found.requests.map((r) => ({ id: String(r.id), accountId: String(r.account_id), accountName: String(r.account_name),
      status: r.status as PlatformVoiceLineRequest['status'], label: String(r.label), legalName: String(r.legal_name),
      documentType: r.document_type as PlatformVoiceLineRequest['documentType'], area: r.area as PlatformVoiceLineRequest['area'],
      reasonCode: text(r.reason_code), createdAt: time(r.created_at)!, closedAt: time(r.closed_at), provider: provider(r.provider) })),
    lines: rows[0].found.lines.map((l) => {
      const d = l.declaration as Row | null;
      return { id: String(l.id), accountId: String(l.account_id), accountName: String(l.account_name), label: String(l.label), last4: String(l.last4),
        status: l.status as PlatformVoiceLine['status'], fallback: l.fallback as PlatformVoiceLine['fallback'], forwardAllowed: l.forward_allowed === true,
        releaseRequestedAt: time(l.release_requested_at), rentPaidTo: text(l.rent_paid_to), createdAt: time(l.created_at)!, deletedAt: time(l.deleted_at),
        provider: provider(l.provider),
        declaration: d && { declaredOn: String(d.declared_on), reference: String(d.reference), recordedByEmail: String(d.recorded_by_email) } };
    }),
  };
}

/** Moves a request (audited in SQL, as every change below). False when it was already so. */
export async function platformVoiceLineRequestSet(input: { requestId: string; status: VoiceLineStaffStep; reasonCode: string | null; adminEmail: string;
  reason: string }): Promise<boolean> {
  const rows = await lineCall((db) => db.$queryRaw<{ changed: boolean }[]>`
    SELECT crm_platform_voice_line_request_set(${input.requestId}::uuid, ${input.status}, ${input.reasonCode}, ${input.adminEmail}, ${input.reason}) AS changed`);
  return rows[0].changed;
}

/** Ties a workspace to its sub-account and application; both null undoes it. False when it was already so. */
export async function platformVoiceProviderLink(input: { accountId: string; subaccountId: string | null; complianceId: string | null; adminEmail: string;
  reason: string }): Promise<boolean> {
  const rows = await lineCall((db) => db.$queryRaw<{ changed: boolean }[]>`
    SELECT crm_platform_voice_provider_link(${input.accountId}::uuid, ${input.subaccountId}, ${input.complianceId}, ${input.adminEmail}, ${input.reason}) AS changed`);
  return rows[0].changed;
}

/** Records a line's declaration, or withdraws it (declared null). actorIsOwner: from the server session only (PlatformAdmin.owner). */
export async function platformVoiceDeclarationSet(input: { lineId: string; declared: { on: string; reference: string } | null; adminEmail: string; reason: string;
  actorIsOwner: boolean }): Promise<string> {
  const rows = await lineCall((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_voice_declaration_set(${input.lineId}::uuid, ${input.declared?.on ?? null}::date, ${input.declared?.reference ?? null},
      ${!input.declared}::boolean, ${input.adminEmail}, ${input.reason}, ${input.actorIsOwner}::boolean) AS id`);
  return String(rows[0].id);
}

/** The price of one number for one month, as platformVoicePrices. */
export async function platformVoiceNumberPrices(): Promise<PlatformVoicePrice[]> {
  return (await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_voice_number_prices()`)).map(voicePrice);
}

export async function platformVoiceNumberPriceSet(input: { paise: number; validFrom: Date | null; adminEmail: string; reason: string }): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_voice_number_price_set(${BigInt(input.paise)}::bigint, ${input.validFrom}::timestamptz, ${input.adminEmail}, ${input.reason}) AS id`);
  return String(rows[0].id);
}

// ---------------------------------------------------------------- complaints about AI calls (ca3-d1)
/** The complaints of every workspace (crm_platform_voice_complaints; at most 100 a page): codes, dates and the workspace's name. */
export async function platformVoiceComplaints(openOnly: boolean, limit: number, offset: number): Promise<Pick<PlatformVoiceComplaints, 'total' | 'items'>> {
  const rows = await call((db) => db.$queryRaw<{ found: { total: number; items: Record<string, unknown>[] } }[]>`
    SELECT crm_platform_voice_complaints(${openOnly}::boolean, ${limit}::int, ${offset}::int) AS found`);
  const { total, items } = rows[0].found;
  return { total: num(total), items: items.map((c) => ({ id: String(c.id), accountId: String(c.account_id), accountName: String(c.account_name),
    kind: c.kind as VoiceComplaintKind, source: c.source as VoiceComplaintSource, byStaff: c.by_staff === true, hasCall: c.has_call === true,
    createdAt: new Date(String(c.created_at)).toISOString(), closedAt: c.closed_at == null ? null : new Date(String(c.closed_at)).toISOString(),
    result: c.result as PlatformVoiceComplaint['result'] })) };
}

/** Writes a complaint down (audited in SQL, as the two below); its id. phone, in the list's spelling: goes on the workspace's do-not-call list too. */
export async function platformVoiceComplaintAdd(input: { accountId: string; kind: VoiceComplaintKind; source: VoiceComplaintSource; phone: string | null;
  adminEmail: string; reason: string }): Promise<string> {
  const rows = await lineCall((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_voice_complaint_add(${input.accountId}::uuid, ${input.kind}, ${input.source}, ${input.phone}, ${input.adminEmail}, ${input.reason}) AS id`);
  return String(rows[0].id);
}

/** False when it was closed with this result already. */
export async function platformVoiceComplaintClose(input: { accountId: string; id: string; result: VoiceComplaintResult; adminEmail: string; reason: string }): Promise<boolean> {
  const rows = await lineCall((db) => db.$queryRaw<{ changed: boolean }[]>`
    SELECT crm_platform_voice_complaint_close(${input.accountId}::uuid, ${input.id}::uuid, ${input.result}, ${input.adminEmail}, ${input.reason}) AS changed`);
  return rows[0].changed;
}

/** Takes a number off the do-not-call list, whoever put it there. False when it was not on it. */
export async function platformVoiceDncRemove(input: { accountId: string; phone: string; adminEmail: string; reason: string }): Promise<boolean> {
  const rows = await lineCall((db) => db.$queryRaw<{ changed: boolean }[]>`
    SELECT crm_platform_voice_dnc_remove(${input.accountId}::uuid, ${input.phone}, ${input.adminEmail}, ${input.reason}) AS changed`);
  return rows[0].changed;
}

// ---------------------------------------------------------------- the pilot of AI calls (ca3-f)
/** One language of crm_platform_voice_pilot, as the database names it; the migration 20270421100900 says what each count is. */
export type VoicePilotCounts = { language: string | null; delay_p50_ms: number | null; delay_p95_ms: number | null }
  & Record<'calls' | 'delay_calls' | 'timed_calls' | 'provider_calls' | 'both_calls' | 'our_seconds' | 'provider_seconds' | 'checks' | 'opening_ok' | 'task_done' | 'task_not_done'
    | 'asked' | 'captured' | 'written' | 'written_right' | 'opt_out_honoured' | 'opt_out_missed' | 'opt_outs_voice' | 'opt_outs_key', number>;
export interface VoicePilotRow { accountId: string; accountName: string; complaintsOperator: number; complaintsAuthority: number; optOutsVoiceOther: number;
  optOutsKeyOther: number; languages: VoicePilotCounts[] }

/** The workspaces with a figure in the last 7, 14 or 28 days (crm_platform_voice_pilot). Counts, seconds and milliseconds only. */
export async function platformVoicePilot(days: number): Promise<VoicePilotRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_voice_pilot(${days}::int)`);
  return rows.map((r) => ({ accountId: String(r.account_id), accountName: String(r.account_name), complaintsOperator: num(r.complaints_operator),
    complaintsAuthority: num(r.complaints_authority), optOutsVoiceOther: num(r.opt_outs_voice_other), optOutsKeyOther: num(r.opt_outs_key_other),
    languages: r.languages as VoicePilotCounts[] }));
}

/** Failed jobs of the last 7 days, newest first: ids, types and counts only; dismissed failures only when asked. */
export async function platformFailedJobs(limit = 50, includeDismissed = false): Promise<PlatformFailedJobRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_failed_jobs(${limit}::int, ${includeDismissed}::boolean)`);
  return rows.map((r) => ({
    id: String(r.id), type: String(r.type), accountId: (r.account_id as string | null) ?? null,
    accountName: (r.account_name as string | null) ?? null, attempts: num(r.attempts), maxAttempts: num(r.max_attempts),
    needsReconciliation: r.needs_reconciliation === true, failedAt: iso(r.failed_at),
    dismissal: r.dismissed_at == null ? null
      : { at: iso(r.dismissed_at), byEmail: String(r.dismissed_by_email), reason: String(r.dismiss_reason) },
  }));
}

/** Acknowledges one failure of a failed job (audited in SQL); the job is never changed. */
export async function platformDismissJob(id: string, adminEmail: string, reason: string): Promise<JobDismissOutcome> {
  const rows = await call((db) => db.$queryRaw<{ outcome: string }[]>`
    SELECT crm_platform_dismiss_job(${id}::uuid, ${adminEmail}, ${reason}) AS outcome`);
  return rows[0]?.outcome as JobDismissOutcome;
}

/** Requeues one failed job (audited in SQL); the outcome says why nothing changed otherwise. */
export async function platformRequeueJob(id: string, adminEmail: string, reason: string): Promise<JobRequeueOutcome> {
  const rows = await call((db) => db.$queryRaw<{ outcome: string }[]>`
    SELECT crm_platform_requeue_job(${id}::uuid, ${adminEmail}, ${reason}) AS outcome`);
  return rows[0]?.outcome as JobRequeueOutcome;
}

// ---------------------------------------------------------------- reconciliation
/** Items newest first; `cursorAt` (full precision) and `id` of the last item fetch the next page. */
export async function platformReconciliationList(input: { status?: ReconciliationStatus | null;
  cursor?: { at: string; id: string } | null; limit?: number }): Promise<(PlatformReconciliationItem & { cursorAt: string })[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_reconciliation_list(${input.status ?? null}, ${input.cursor?.at ?? null}::timestamptz,
      ${input.cursor?.id ?? null}::uuid, ${input.limit ?? 50}::int)`);
  return rows.map((r) => ({
    cursorAt: String(r.cursor_at),
    id: String(r.id), accountId: (r.account_id as string | null) ?? null, accountName: (r.account_name as string | null) ?? null,
    kind: r.kind as PlatformReconciliationItem['kind'], sourceRef: String(r.source_ref), detail: (r.detail ?? {}) as Record<string, unknown>,
    status: r.status as ReconciliationStatus, openedAt: iso(r.opened_at), resolvedAt: isoOrNull(r.resolved_at),
    resolvedByEmail: (r.resolved_by_email as string | null) ?? null, resolutionNote: (r.resolution_note as string | null) ?? null,
  }));
}

/** False when the item is unknown or already resolved. An erasure of its workspace at that moment can stop it: try_again (lineCall). */
export async function platformReconciliationResolve(id: string, adminEmail: string, note: string): Promise<boolean> {
  const rows = await lineCall((db) => db.$queryRaw<{ ok: boolean }[]>`
    SELECT crm_platform_reconciliation_resolve(${id}::uuid, ${adminEmail}, ${note}) AS ok`);
  return rows[0]?.ok === true;
}

/** Queues billing.lifecycle_sweep for the workspace; false when it has no provider subscription. reason: 10..500 characters. */
export async function platformBillingRefetch(accountId: string, adminEmail: string, reason: string): Promise<boolean> {
  const rows = await call((db) => db.$queryRaw<{ ok: boolean }[]>`
    SELECT crm_platform_billing_refetch(${accountId}::uuid, ${adminEmail}, ${reason}) AS ok`);
  return rows[0]?.ok === true;
}

// ---------------------------------------------------------------- plans
export async function platformPlans(): Promise<PlatformPlanRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_plans()`);
  return rows.map((r) => ({
    id: String(r.id), name: String(r.name), sort: num(r.sort), currentVersion: num(r.current_version),
    features: (r.features ?? {}) as Record<string, unknown>, limits: (r.limits ?? {}) as Record<string, unknown>,
    subscribers: num(r.subscribers), pinnedOld: num(r.pinned_old),
  }));
}

export async function platformPlanVersions(planId: string): Promise<PlatformPlanVersion[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_plan_versions(${planId})`);
  return rows.map((r) => ({
    id: String(r.id), version: num(r.version), features: (r.features ?? {}) as Record<string, unknown>,
    limits: (r.limits ?? {}) as Record<string, unknown>, note: (r.note as string | null) ?? null,
    createdByEmail: (r.created_by_email as string | null) ?? null, createdAt: iso(r.created_at),
  }));
}

export async function platformPlanPrices(): Promise<PlatformPlanPrice[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_plan_prices()`);
  return rows.map((r) => ({
    plan: String(r.plan), interval: r.interval as PlatformPlanPrice['interval'], currency: String(r.currency),
    amountMinor: num(r.amount_minor), providerPlanId: String(r.provider_plan_id), active: r.active === true,
    createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
  }));
}

export async function platformPlanPreview(planId: string, features: Record<string, unknown>, limits: Record<string, unknown>): Promise<PlanPreview> {
  const rows = await call((db) => db.$queryRaw<{ preview: PlanPreview }[]>`
    SELECT crm_platform_plan_preview(${planId}, ${JSON.stringify(features)}::jsonb, ${JSON.stringify(limits)}::jsonb) AS preview`);
  return rows[0].preview;
}

/** Returns the new version number. */
export async function platformPublishPlanVersion(input: { planId: string; features: Record<string, unknown>; limits: Record<string, unknown>;
  note: string | null; adminEmail: string; previewHash: string }): Promise<number> {
  const rows = await call((db) => db.$queryRaw<{ version: number }[]>`
    SELECT crm_platform_publish_plan_version(${input.planId}, ${JSON.stringify(input.features)}::jsonb,
      ${JSON.stringify(input.limits)}::jsonb, ${input.note}, ${input.adminEmail}, ${input.previewHash}) AS version`);
  return num(rows[0].version);
}

/**
 * Re-pins every subscription of the plan to `version`, which must still be its current version
 * ('stale_version' otherwise, checked under the plan lock). Returns every granting subscriber on
 * that version, `changed` for the ones this call moved.
 */
export async function platformMovePlanSubscribers(planId: string, version: number, adminEmail: string, reason: string):
  Promise<{ accountId: string; changed: boolean }[]> {
  const rows = await call((db) => db.$queryRaw<{ account_id: string; changed: boolean }[]>`
    SELECT account_id, changed FROM crm_platform_move_plan_subscribers(${planId}, ${version}::int, ${adminEmail}, ${reason})`);
  return rows.map((r) => ({ accountId: String(r.account_id), changed: r.changed === true }));
}

// ---------------------------------------------------------------- lifecycle and support
/** blockManual null keeps the current value. */
export async function platformSetLifecycle(input: { accountId: string; status: Exclude<LifecycleStatus, 'closing'>; blockManual: boolean | null;
  reason: string; adminEmail: string }): Promise<void> {
  // Returns void, which $queryRaw cannot deserialize.
  await call((db) => db.$executeRaw`
    SELECT crm_platform_set_lifecycle(${input.accountId}::uuid, ${input.status}, ${input.blockManual}::boolean, ${input.reason}, ${input.adminEmail})`);
}

/** Returns the new grant id. */
export async function platformSupportRequest(input: { accountId: string; adminEmail: string; reason: string; minutes: number }): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_support_request(${input.accountId}::uuid, ${input.adminEmail}, ${input.reason}, ${input.minutes}::int) AS id`);
  return String(rows[0].id);
}

export async function platformSupportGrants(adminEmail: string, accountId: string | null = null): Promise<PlatformSupportGrant[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_support_grants(${adminEmail}, ${accountId}::uuid)`);
  return rows.map((r) => ({
    id: String(r.id), accountId: String(r.account_id), accountName: String(r.account_name), reason: String(r.reason),
    requestedMinutes: num(r.requested_minutes), status: r.status as SupportGrantStatus, requestedAt: iso(r.requested_at),
    decidedAt: isoOrNull(r.decided_at), expiresAt: isoOrNull(r.expires_at),
  }));
}

/** Throws PlatformDbError('grant_not_active') unless the caller's grant is approved and unexpired. */
export async function platformSupportDiagnostics(grantId: string, adminEmail: string): Promise<SupportDiagnostics> {
  const rows = await call((db) => db.$queryRaw<{ dto: SupportDiagnostics }[]>`
    SELECT crm_platform_support_diagnostics(${grantId}::uuid, ${adminEmail}) AS dto`);
  return rows[0].dto;
}

// ---------------------------------------------------------------- team (platform staff)
/** The active staff role for a sign-in email, or null. Errors propagate (the gate fails closed). */
export async function platformStaffRole(email: string): Promise<string | null> {
  const rows = await getPlatformPrisma().$queryRaw<{ role: string | null }[]>`SELECT crm_platform_staff_role(${email}) AS role`;
  return rows[0]?.role ?? null;
}

/** Active staff plus the env owners (read-only rows, id null). */
export async function platformStaffList(ownerEmails: string[]): Promise<PlatformStaffRow[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`SELECT * FROM crm_platform_staff_list(${ownerEmails}::text[])`);
  return rows.map((r) => ({
    id: (r.id as string | null) ?? null, email: String(r.email), role: r.role as PlatformRole, owner: r.owner === true,
    addedByEmail: (r.added_by_email as string | null) ?? null, createdAt: isoOrNull(r.created_at),
    hasAccount: r.has_account === true, hasMfa: r.has_mfa === true,
  }));
}

/** Returns the new staff id. */
export async function platformStaffAdd(input: { adminEmail: string; email: string; role: PlatformRole; reason: string }): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_staff_add(${input.adminEmail}, ${input.email}, ${input.role}, ${input.reason}) AS id`);
  return String(rows[0].id);
}

/**
 * Who is acting, from the server only: actorIsOwner = the admin's email is in PLATFORM_ADMIN_EMAILS, envOwner = that list
 * is not empty. The database re-checks that a non-owner actor is still an active super_admin, under the staff lock.
 */
export interface StaffActor { adminEmail: string; actorIsOwner: boolean; envOwner: boolean }

/** False when the role was already the requested one. */
export async function platformStaffSetRole(input: StaffActor & { id: string; role: PlatformRole; reason: string }): Promise<boolean> {
  const rows = await call((db) => db.$queryRaw<{ changed: boolean }[]>`
    SELECT crm_platform_staff_set_role(${input.adminEmail}, ${input.id}::uuid, ${input.role}, ${input.reason},
      ${input.actorIsOwner}::boolean, ${input.envOwner}::boolean) AS changed`);
  return rows[0]?.changed === true;
}

export async function platformStaffRemove(input: StaffActor & { id: string; reason: string }): Promise<void> {
  // Returns void, which $queryRaw cannot deserialize.
  await call((db) => db.$executeRaw`SELECT crm_platform_staff_remove(${input.adminEmail}, ${input.id}::uuid, ${input.reason},
    ${input.actorIsOwner}::boolean, ${input.envOwner}::boolean)`);
}

// ---------------------------------------------------------------- demo workspace
export async function platformDemo(): Promise<PlatformDemo | null> {
  const rows = await call((db) => db.$queryRaw<{ demo: PlatformDemo | null }[]>`SELECT crm_platform_demo() AS demo`);
  const demo = rows[0]?.demo ?? null;
  return demo && { ...demo, counts: numbers(demo.counts) };
}

/** Creates the demo workspace owned by `ownerUserId` and queues its seed job; returns its id. reason: 10..500 characters. */
export async function platformDemoCreate(adminEmail: string, ownerUserId: string, reason: string): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`
    SELECT crm_platform_demo_create(${adminEmail}, ${ownerUserId}::uuid, ${reason}::text) AS id`);
  return String(rows[0].id);
}

/** Queues a reset of the demo workspace's sample data; returns its id. reason: 10..500 characters. */
export async function platformDemoReset(adminEmail: string, reason: string): Promise<string> {
  const rows = await call((db) => db.$queryRaw<{ id: string }[]>`SELECT crm_platform_demo_reset(${adminEmail}, ${reason}::text) AS id`);
  return String(rows[0].id);
}

// ---------------------------------------------------------------- audit
/** Newest first, with the workspace name; `cursorAt` (microsecond precision) and `id` of the last row fetch the next page. */
export async function platformAuditList(input: { accountId?: string | null; cursor?: KeysetCursor | null; limit?: number }):
  Promise<(PlatformAuditRow & { cursorAt: string })[]> {
  const rows = await call((db) => db.$queryRaw<Record<string, unknown>[]>`
    SELECT * FROM crm_platform_audit_entries(${input.accountId ?? null}::uuid, ${input.cursor?.at ?? null}::timestamptz,
      ${input.cursor?.id ?? null}::uuid, ${input.limit ?? 50}::int)`);
  return rows.map((r) => ({
    cursorAt: String(r.cursor_at),
    id: String(r.id), adminEmail: String(r.admin_email), action: String(r.action), targetAccountId: (r.target_account_id as string | null) ?? null,
    accountName: (r.account_name as string | null) ?? null,
    targetRef: (r.target_ref as string | null) ?? null, reason: (r.reason as string | null) ?? null,
    detail: (r.detail ?? {}) as Record<string, unknown>, createdAt: iso(r.created_at),
  }));
}

// ---------------------------------------------------------------- console data (owners, channels, activity, team)
// Each mapper copies named fields only, so a column added to a function later does not reach the console unreviewed.
type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (v == null ? null : String(v));
// jsonb timestamps arrive as text with an offset; the console gets ISO (UTC, ms).
const at = (v: unknown): string => (v instanceof Date ? v : new Date(String(v))).toISOString();
const atOrNull = (v: unknown): string | null => (v == null ? null : at(v));
const list = (v: unknown): Row[] => (Array.isArray(v) ? (v as Row[]) : []);

const ownerWorkspace = (w: Row): PlatformOwnerWorkspace => ({
  accountId: String(w.account_id), name: String(w.name), slug: str(w.slug), createdAt: at(w.created_at),
  isMain: w.is_main === true, isDemo: w.is_demo === true, planId: String(w.plan_id),
  planVersion: w.plan_version == null ? null : num(w.plan_version),
  subscriptionStatus: (w.subscription_status as SubscriptionStatusValue | null) ?? null,
  subscriptionState: w.subscription_state as SubscriptionState, lifecycleStatus: w.lifecycle_status as LifecycleStatus,
  whatsappNumbers: num(w.whatsapp_numbers), instagramAccounts: num(w.instagram_accounts), memberCount: num(w.member_count),
});

const ownerRow = (r: Row): PlatformOwnerRow => ({
  userId: String(r.user_id), name: str(r.name), email: str(r.email), signedUpAt: at(r.signed_up_at),
  lastSignInAt: atOrNull(r.last_sign_in_at), workspaceCount: num(r.workspace_count), workspaces: list(r.workspaces).map(ownerWorkspace),
});

/** Owners newest first; `cursorAt` (microsecond precision) and `userId` of the last row fetch the next page. */
export async function platformOwners(input: { search?: string | null; cursor?: { at: string; userId: string } | null; limit?: number }):
  Promise<(PlatformOwnerRow & { cursorAt: string })[]> {
  const rows = await call((db) => db.$queryRaw<Row[]>`
    SELECT * FROM crm_platform_owners(${input.search?.trim().slice(0, 200) || null}, ${input.cursor?.at ?? null}::timestamptz,
      ${input.cursor?.userId ?? null}::uuid, ${input.limit ?? 50}::int)`);
  return rows.map((r) => ({ ...ownerRow(r), cursorAt: String(r.cursor_at) }));
}

/** Null when the user owns no workspace. */
export async function platformOwner(userId: string): Promise<PlatformOwnerDetail | null> {
  const rows = await call((db) => db.$queryRaw<{ owner: Row | null }[]>`SELECT crm_platform_owner(${userId}::uuid) AS owner`);
  const o = rows[0]?.owner;
  if (!o) return null;
  const t = o.trial as Row | null;
  return {
    ...ownerRow(o), mfaEnrolled: o.mfa_enrolled === true,
    trial: t ? { startedAt: at(t.started_at), endsAt: at(t.ends_at), accountId: String(t.account_id), accountName: str(t.account_name) } : null,
  };
}

/** Null when the workspace does not exist. */
export async function platformTenantChannels(accountId: string): Promise<PlatformTenantChannels | null> {
  const rows = await call((db) => db.$queryRaw<{ channels: Row | null }[]>`SELECT crm_platform_tenant_channels(${accountId}::uuid) AS channels`);
  const c = rows[0]?.channels;
  if (!c) return null;
  return {
    whatsappNumbers: list(c.whatsapp_numbers).map((n) => ({
      id: String(n.id), displayName: str(n.display_name), phoneNumberId: String(n.phone_number_id), wabaId: str(n.waba_id),
      status: String(n.status), isDefault: n.is_default === true, qualityRating: str(n.quality_rating),
      messagingLimitTier: str(n.messaging_limit_tier), nameStatus: str(n.name_status), connectedAt: atOrNull(n.connected_at),
      healthCheckedAt: atOrNull(n.health_checked_at), healthError: str(n.health_error), metaAccountEvent: str(n.meta_account_event),
      metaAccountEventAt: atOrNull(n.meta_account_event_at),
    })),
    instagramAccounts: list(c.instagram_accounts).map((x) => ({
      id: String(x.id), username: str(x.username), name: str(x.name), status: String(x.status), connectionKind: String(x.connection_kind),
      connectedAt: at(x.connected_at), disconnectedAt: atOrNull(x.disconnected_at), tokenExpiresAt: atOrNull(x.token_expires_at),
      lastWebhookAt: atOrNull(x.last_webhook_at), lastErrorCode: str(x.last_error_code), webhookSubscribedAt: atOrNull(x.webhook_subscribed_at),
    })),
    channels: list(c.channels).map((w) => ({
      channel: w.channel as 'whatsapp' | 'instagram', enabled: w.enabled === true, enabledAt: atOrNull(w.enabled_at),
    })),
  };
}

/** days is clamped to 7..90 in SQL; null when the workspace does not exist. */
export async function platformTenantActivity(accountId: string, days: number): Promise<PlatformTenantActivity | null> {
  const rows = await call((db) => db.$queryRaw<{ activity: Row | null }[]>`
    SELECT crm_platform_tenant_activity(${accountId}::uuid, ${days}::int) AS activity`);
  const a = rows[0]?.activity;
  if (!a) return null;
  const byChannel = (a.messages_by_channel ?? {}) as Record<string, Row>;
  return {
    days: num(a.days), from: String(a.from), to: String(a.to), messagesIn: num(a.messages_in), messagesOut: num(a.messages_out),
    messagesByChannel: Object.fromEntries(Object.entries(byChannel).map(([k, v]) => [k, { in: num(v.in), out: num(v.out) }])),
    conversationsOpened: num(a.conversations_opened), conversationsResolved: num(a.conversations_resolved),
    aiReplies: num(a.ai_replies), aiHandoffs: num(a.ai_handoffs), paidOrders: num(a.paid_orders), bookings: num(a.bookings),
    series: list(a.series).map((d) => ({ day: String(d.day), messagesIn: num(d.messages_in), messagesOut: num(d.messages_out) })),
  };
}

/** Null when the workspace does not exist. */
export async function platformTenantMembers(accountId: string): Promise<PlatformTenantMember[] | null> {
  const rows = await call((db) => db.$queryRaw<{ members: Row[] | null }[]>`SELECT crm_platform_tenant_members(${accountId}::uuid) AS members`);
  const m = rows[0]?.members;
  if (!m) return null;
  return m.map((r) => ({
    userId: String(r.user_id), name: str(r.name), email: str(r.email), role: r.role as PlatformTenantMember['role'],
    joinedAt: at(r.joined_at), lastSignInAt: atOrNull(r.last_sign_in_at), channelLimited: r.channel_limited === true,
  }));
}

// ---------------------------------------------------------------- entitlement overrides
/** A workspace's raw entitlement inputs (crm_platform_entitlements); the effective values are computed in src/lib/platform/entitlements.ts. */
export interface EntitlementsSnapshot {
  plan: { id: string; name: string; version: number | null; features: Record<string, unknown>; limits: Record<string, unknown> };
  addons: Record<string, unknown>;
  usage: Record<string, number | null>;
  override: { features: Record<string, unknown>; limits: Record<string, unknown>; reason: string; set_by_email: string;
    updated_at: string; expires_at: string | null } | null;
}

/** null for an unknown workspace. */
export async function platformEntitlements(accountId: string): Promise<EntitlementsSnapshot | null> {
  const rows = await call((db) => db.$queryRaw<{ snapshot: EntitlementsSnapshot | null }[]>`
    SELECT crm_platform_entitlements(${accountId}::uuid) AS snapshot`);
  return rows[0]?.snapshot ?? null;
}

/**
 * Replaces a workspace's whole override set (validated and audited in SQL); two empty objects remove it. archiveQueued:
 * the live limits changed and the clean-up job was queued in the same transaction (another is queued for the end date).
 */
export async function platformSetEntitlementOverrides(input: { accountId: string; features: Record<string, boolean>;
  limits: Record<string, number | null>; expiresAt: Date | null; adminEmail: string; reason: string }): Promise<{ changed: boolean; archiveQueued: boolean }> {
  const rows = await call((db) => db.$queryRaw<{ result: { changed: boolean; archive_queued?: boolean } }[]>`
    SELECT crm_platform_set_entitlement_overrides(${input.accountId}::uuid, ${JSON.stringify(input.features)}::jsonb,
      ${JSON.stringify(input.limits)}::jsonb, ${input.expiresAt}::timestamptz, ${input.adminEmail}, ${input.reason}) AS result`);
  return { changed: rows[0].result.changed === true, archiveQueued: rows[0].result.archive_queued === true };
}

// ---------------------------------------------------------------- private workspace notes
const note = (r: Row): PlatformWorkspaceNote => ({ id: String(r.id), authorEmail: String(r.author_email), body: String(r.body), createdAt: at(r.created_at) });

/** A workspace's staff notes, newest first (at most 200). */
export async function platformNotes(accountId: string): Promise<PlatformWorkspaceNote[]> {
  const rows = await call((db) => db.$queryRaw<Row[]>`SELECT * FROM crm_platform_notes(${accountId}::uuid)`);
  return rows.map(note);
}

/** Adds a note by the session admin (audited in SQL without its text). */
export async function platformNoteAdd(accountId: string, adminEmail: string, body: string): Promise<PlatformWorkspaceNote> {
  const rows = await call((db) => db.$queryRaw<Row[]>`SELECT * FROM crm_platform_note_add(${accountId}::uuid, ${adminEmail}, ${body})`);
  return note(rows[0]);
}

/** Deletes the admin's own note; false when it does not exist or another admin wrote it. */
export async function platformNoteDelete(noteId: string, adminEmail: string): Promise<boolean> {
  const rows = await call((db) => db.$queryRaw<{ ok: boolean }[]>`SELECT crm_platform_note_delete(${noteId}::uuid, ${adminEmail}) AS ok`);
  return rows[0]?.ok === true;
}
