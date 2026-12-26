// Current usage against each plan limit, for the Plan & usage panel and limit checks.
// Monthly metrics use the calendar month in India time (Asia/Kolkata), the same
// period usage_counters and billing_increment_usage use.

import { Prisma } from '@prisma/client';
import { creditsToQuarters, quartersToCredits } from '@/lib/ai/credits';
import type { TenantTransaction } from '@/lib/db/tenant';
import type { LimitKey } from './entitlements';
import type { PER_USE_LIMITS } from './entitlements-catalogue';
import { countIntegrations } from './integration-count';

/** Limits with a running total (a per-campaign, per-file or per-reply limit has none). */
export type UsageKey = Exclude<LimitKey, (typeof PER_USE_LIMITS)[number]>;
/** Metered counters kept in usage_counters. */
// ai_credit_quarters: AI credits in quarter credits (src/lib/ai/credits.ts); ai_messages is history from before credits.
// removed_outbound_messages: this month's agent and bot messages that a clear or delete of a chat removed (removeCountedMessages).
export const USAGE_METRICS = ['ai_messages', 'monthly_active_contacts', 'storage_bytes', 'ai_tokens', 'ai_credit_quarters', 'removed_outbound_messages'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

export const BILLING_TIME_ZONE = 'Asia/Kolkata';

/** The usage period ('YYYY-MM') a moment falls in, in India time. */
export function usagePeriod(at: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: BILLING_TIME_ZONE, year: 'numeric', month: '2-digit' }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}`;
}

/**
 * Adds `by` to this workspace's counter for the current period and returns the
 * new total. Atomic under concurrency (one upsert); the workspace is the
 * transaction's tenant. Call it inside withTenant, in the same transaction as
 * the work it meters, so a rollback also un-counts it.
 */
export async function incrementUsage(tx: TenantTransaction, metric: UsageMetric, by = 1): Promise<number> {
  if (!USAGE_METRICS.includes(metric)) throw new Error('Unknown usage metric');
  if (!Number.isSafeInteger(by) || by <= 0) throw new Error('Usage increment must be a positive integer');
  const [row] = await tx.$queryRaw<{ value: bigint }[]>`SELECT billing_increment_usage(${metric}, ${by}::bigint) AS value`;
  return Number(row.value);
}

/**
 * Counted the same way the limits are enforced (archived segments and lists do not count). campaign_recipients is per campaign, so it has no running total.
 * storage_bytes counts member uploads only: inbound customer media the worker mirrors (chat-media, account-<id>/inbound/) is never refused, so it never
 * counts against the plan. whatsapp_numbers counts connected numbers and ones mid-setup; a number an admin removed (token cleared) frees its slot.
 * contacts counts every contact (inbound-created ones too); integrations counts what countIntegrations counts; messages_monthly is the outbound
 * messages (agent and bot) this IST month, cached like monthly active contacts. The per-item keys (sequences ... ai_agents) count as
 * countItems does (limits.ts). ai_messages is AI credits this IST month, one decimal at most (metered in quarter credits).
 * knowledge_base_bytes as knowledgeBaseBytes; knowledge_sources as countKnowledgeSources (limits.ts);
 * web_widgets counts live (not deleted) website chat widgets; voice_lines live AI calling lines; voice_minutes_included the
 * answered seconds of AI calls started this IST month, rounded up to minutes, without browser test calls. Keep in step with crm_platform_usage_value.
 */
export async function currentUsage(tx: TenantTransaction, accountId: string): Promise<Record<UsageKey, number>> {
  const period = usagePeriod();
  type Counted = Omit<Record<UsageKey, number>, 'storage_bytes' | 'ai_messages' | 'monthly_active_contacts' | 'ai_tokens_monthly' | 'messages_monthly'
    | 'knowledge_base_bytes'>;
  const [row] = await tx.$queryRaw<(Counted & { storage_bytes: bigint; ai_messages: bigint; ai_tokens_monthly: bigint })[]>`
    SELECT
      (SELECT count(*)::int FROM account_memberships m WHERE m.account_id=${accountId}::uuid)
        + (SELECT count(*)::int FROM account_invitations i WHERE i.account_id=${accountId}::uuid AND i.accepted_at IS NULL AND i.expires_at > now()) AS seats,
      (SELECT count(*)::int FROM segments s WHERE s.account_id=${accountId}::uuid AND s.archived_at IS NULL) AS segments,
      (SELECT count(*)::int FROM contact_lists l WHERE l.account_id=${accountId}::uuid AND l.archived_at IS NULL) AS lists,
      (SELECT count(*)::int FROM flows f WHERE f.account_id=${accountId}::uuid
        AND (f.status='active' OR (f.status='draft' AND (cardinality(f.test_numbers)>0 OR cardinality(f.test_usernames)>0)))) AS active_flows,
      (SELECT count(*)::int FROM automations a WHERE a.account_id=${accountId}::uuid AND a.is_active) AS active_automations,
      (SELECT COALESCE(max(u.value), 0)::bigint FROM usage_counters u
        WHERE u.account_id=${accountId}::uuid AND u.metric='ai_credit_quarters' AND u.period=${period}) AS ai_messages,
      (SELECT COALESCE(max(u.value), 0)::bigint FROM usage_counters u
        WHERE u.account_id=${accountId}::uuid AND u.metric='ai_tokens' AND u.period=${period}) AS ai_tokens_monthly,
      (SELECT COALESCE(sum(o.byte_size), 0)::bigint FROM media_objects o
        WHERE o.account_id=${accountId}::uuid AND o.deleted_at IS NULL
          AND NOT (o.bucket='chat-media' AND o.object_key LIKE 'account-' || o.account_id::text || '/inbound/%')) AS storage_bytes,
      (SELECT count(*)::int FROM whatsapp_config w WHERE w.account_id=${accountId}::uuid
        AND NOT (w.status='disconnected' AND w.access_token='')) AS whatsapp_numbers,
      (SELECT count(*)::int FROM appointment_staff st WHERE st.account_id=${accountId}::uuid AND st.archived_at IS NULL) AS appointment_staff,
      (SELECT count(*)::int FROM instagram_accounts ia WHERE ia.account_id=${accountId}::uuid AND ia.status<>'disconnected') AS instagram_accounts,
      (SELECT count(*)::int FROM contacts c WHERE c.account_id=${accountId}::uuid) AS contacts,
      (SELECT count(*)::int FROM sequences q WHERE q.account_id=${accountId}::uuid AND q.status<>'archived') AS sequences,
      (SELECT count(*)::int FROM pipelines p WHERE p.account_id=${accountId}::uuid) AS pipelines,
      (SELECT count(*)::int FROM appointment_locations al WHERE al.account_id=${accountId}::uuid AND al.archived_at IS NULL) AS appointment_locations,
      (SELECT count(*)::int FROM custom_fields cf WHERE cf.account_id=${accountId}::uuid) AS custom_fields,
      (SELECT count(*)::int FROM whatsapp_forms wf WHERE wf.account_id=${accountId}::uuid) AS whatsapp_forms,
      (SELECT count(*)::int FROM shop_products sp WHERE sp.account_id=${accountId}::uuid AND sp.status<>'archived') AS products,
      (SELECT count(*)::int FROM ai_agents ag WHERE ag.account_id=${accountId}::uuid) AS ai_agents,
      (SELECT count(*)::int FROM ai_knowledge_sources ks WHERE ks.account_id=${accountId}::uuid AND ks.kind<>'learning') AS knowledge_sources,
      (SELECT count(*)::int FROM web_widgets ww WHERE ww.account_id=${accountId}::uuid AND ww.deleted_at IS NULL) AS web_widgets,
      (SELECT count(*)::int FROM voice_lines vl WHERE vl.account_id=${accountId}::uuid AND vl.deleted_at IS NULL) AS voice_lines,
      (SELECT ceil(COALESCE(sum(vc.duration_seconds), 0) / 60.0)::int FROM voice_calls vc
        WHERE vc.account_id=${accountId}::uuid AND vc.answered_at IS NOT NULL AND vc.channel<>'web_test'
          AND vc.started_at >= date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE}) AS voice_minutes_included`;
  return { ...row, ai_messages: quartersToCredits(Number(row.ai_messages)), storage_bytes: Number(row.storage_bytes), ai_tokens_monthly: Number(row.ai_tokens_monthly),
    integrations: await countIntegrations(tx, accountId),
    knowledge_base_bytes: await knowledgeBaseBytes(tx, accountId),
    monthly_active_contacts: await monthlyActiveContacts(tx, accountId),
    messages_monthly: await outboundMessagesThisMonth(tx, accountId) };
}

/**
 * AI credits this IST month in quarter credits (metric 'ai_credit_quarters': 4 per reply, 1 per helper
 * action), and the unspent quarters of the workspace's live AI packs (billing_ai_pack_quarters).
 */
export async function aiCreditState(tx: TenantTransaction, accountId: string, at: Date = new Date()): Promise<{ usedQuarters: number; packQuarters: number }> {
  const [row] = await tx.$queryRaw<{ used: bigint; packs: bigint }[]>`SELECT
      (SELECT COALESCE(max(value), 0) FROM usage_counters
        WHERE account_id=${accountId}::uuid AND metric='ai_credit_quarters' AND period=${usagePeriod(at)})::bigint AS used,
      billing_ai_pack_quarters() AS packs`;
  return { usedQuarters: Number(row?.used ?? 0), packQuarters: Number(row?.packs ?? 0) };
}

/**
 * What the month allows in quarter credits: the plan's credits first, then unspent pack credits.
 * Usage past the plan has already been taken from the packs, so it is max(used, plan) + packs.
 */
export function aiCreditLimitQuarters(planCredits: number, state: { usedQuarters: number; packQuarters: number }): number {
  return Math.max(state.usedQuarters, creditsToQuarters(planCredits)) + state.packQuarters;
}

/**
 * The knowledge base's size in bytes: every source's byte_size (an uploaded file's size, or the UTF-8
 * bytes of its stored text) plus documents added without a source. Keep in step with crm_platform_usage_value.
 */
export async function knowledgeBaseBytes(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ bytes: bigint }[]>`SELECT (
      (SELECT COALESCE(sum(byte_size), 0) FROM ai_knowledge_sources WHERE account_id=${accountId}::uuid)
    + (SELECT COALESCE(sum(octet_length(content)), 0) FROM ai_knowledge_documents WHERE account_id=${accountId}::uuid AND source_id IS NULL)
    )::bigint AS bytes`;
  return Number(row?.bytes ?? 0);
}

const outboundCache = new Map<string, { value: number; at: Date }>();
const OUTBOUND_CACHE_MAX = 10_000;

/** SQL: this IST month's outbound messages that were removed since; both counts below add them. */
export const removedOutboundMessages = (accountId: string): Prisma.Sql => Prisma.sql`(SELECT COALESCE(max(u.value), 0) FROM usage_counters u
  WHERE u.account_id=${accountId}::uuid AND u.metric='removed_outbound_messages' AND u.period=to_char(now() AT TIME ZONE ${BILLING_TIME_ZONE}, 'YYYY-MM'))`;

/**
 * Removes messages of one chat (A01 225) and keeps what the plan counted: this IST month's outbound messages go to the
 * counter, and the contact stays one of the month's active contacts. In the caller's transaction, counted from the rows
 * this statement really removed, so a repeated or a rolled-back job never counts one twice.
 */
export async function removeCountedMessages(tx: TenantTransaction, accountId: string, conversationId: string, messageIds: string[]): Promise<void> {
  const [row] = await tx.$queryRaw<{ outbound: number; any: number }[]>`
    WITH month AS (SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE} AS start),
      gone AS (DELETE FROM messages WHERE account_id=${accountId}::uuid AND conversation_id=${conversationId}::uuid AND id=ANY(${messageIds}::uuid[])
        RETURNING sender_type, created_at)
    SELECT count(*) FILTER (WHERE g.sender_type IN ('agent','bot'))::int AS outbound, count(*)::int AS any FROM gone g, month WHERE g.created_at >= month.start`;
  if (row?.outbound) await incrementUsage(tx, 'removed_outbound_messages', row.outbound);
  if (row?.any) await tx.$executeRaw`UPDATE contacts SET messages_removed_at=now() WHERE account_id=${accountId}::uuid
    AND id=(SELECT contact_id FROM conversations WHERE account_id=${accountId}::uuid AND id=${conversationId}::uuid)
    AND (messages_removed_at IS NULL OR messages_removed_at < date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE})`;
}

/**
 * Outbound messages (sent by an agent or a bot) since the IST month began, for
 * display only (messages_monthly is a soft limit). Counting rows is naturally
 * idempotent, so send paths need no meter. Uses messages_account_created_idx;
 * cached per process for ACTIVE_CONTACTS_CACHE_MS like monthly active contacts.
 */
export async function outboundMessagesThisMonth(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<number> {
  const key = `${accountId}:${usagePeriod(now)}`;
  const hit = outboundCache.get(key);
  if (hit && meterIsFresh(hit.at, now)) return hit.value;
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    WITH month AS (SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE} AS start)
    SELECT ((SELECT count(*) FROM messages m, month
      WHERE m.account_id=${accountId}::uuid AND m.created_at >= month.start AND m.sender_type IN ('agent','bot')) + ${removedOutboundMessages(accountId)})::int AS n`;
  const n = row?.n ?? 0;
  if (outboundCache.size >= OUTBOUND_CACHE_MAX) outboundCache.clear();
  outboundCache.set(key, { value: n, at: now });
  return n;
}

/** Test hook. */
export function resetOutboundCacheForTests(): void {
  outboundCache.clear();
}

/** How long a computed monthly-active-contacts count is reused. */
export const ACTIVE_CONTACTS_CACHE_MS = 10 * 60 * 1000;

/** True when a meter value computed at `updatedAt` may still be used at `now`. */
export function meterIsFresh(updatedAt: Date | null | undefined, now: Date = new Date(), maxAgeMs = ACTIVE_CONTACTS_CACHE_MS): boolean {
  if (!(updatedAt instanceof Date)) return false;
  const age = now.getTime() - updatedAt.getTime();
  return age >= 0 && age < maxAgeMs;
}

/**
 * Distinct contacts with any message (inbound or outbound) since the IST month
 * began, also when that message was removed since (contacts.messages_removed_at). Kept per period in usage_counters and recomputed at most every
 * ACTIVE_CONTACTS_CACHE_MS, so reading the panel stays cheap.
 */
export async function monthlyActiveContacts(tx: TenantTransaction, accountId: string, now: Date = new Date()): Promise<number> {
  const period = usagePeriod(now);
  const [cached] = await tx.$queryRaw<{ value: bigint; updated_at: Date }[]>`SELECT value, updated_at FROM usage_counters
    WHERE account_id=${accountId}::uuid AND metric='monthly_active_contacts' AND period=${period}`;
  if (cached && meterIsFresh(cached.updated_at, now)) return Number(cached.value);
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    WITH month AS (SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE} AS start)
    SELECT count(*)::int AS n FROM (
      SELECT c.contact_id FROM conversations c
      WHERE c.account_id=${accountId}::uuid AND c.contact_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM messages m, month WHERE m.account_id=c.account_id AND m.conversation_id=c.id AND m.created_at >= month.start)
      UNION SELECT k.id FROM contacts k, month WHERE k.account_id=${accountId}::uuid AND k.messages_removed_at >= month.start) active`;
  const n = row?.n ?? 0;
  await tx.$executeRaw`INSERT INTO usage_counters(account_id, metric, period, value)
    VALUES (${accountId}::uuid, 'monthly_active_contacts', ${period}, ${n})
    ON CONFLICT (account_id, metric, period) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`;
  return n;
}
