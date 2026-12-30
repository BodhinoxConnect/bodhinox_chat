// Gates for plan limits at the write paths. Server only.
//
//   Count limits:   gateLimit(tx, accountId, key, count, adding) in the SAME transaction as the
//                   write (requireRoomFor: unlimited returns at once; else lock, count, check).
//                   requireSeatRoom, requireActiveAutomationRoom, requireContactRoom,
//                   requireWhatsAppNumberRoom and requireIntegrationRoom are the named gates;
//                   requireItemRoom for the per-item keys (sequences, pipelines, products, ...);
//                   gateWithinLimit for a count the caller already took (active_flows).
//   Campaign sends: requireCampaignSendRoom(tx, accountId, recipients) where a campaign or a
//                   scheduled automation commits its recipients (messages_monthly and
//                   monthly_active_contacts; manual replies and inbound are never gated).
//   AI generation:  reserveAi / settleAi / releaseAi (src/lib/ai/budget.ts, usage_events ledger).
//   Media upload:   reserveStorage(tx, ...) before the object-store put (checks and records the bytes),
//                   releaseStorage(tx, accountId, reservation) when the put fails
//   Knowledge base: requireKnowledgeRoom(tx, accountId, addedBytes) where a source or document is
//                   added or its text replaced (knowledge_base_bytes); requireKnowledgeSourceRoom where
//                   a source is added (knowledge_sources); knowledgeFileLimit before an upload is read
//                   (knowledge_file_bytes); aiContextTokens for what one AI reply may read
//                   (ai_context_tokens, never refuses)
//
// Refusals are PlanLimitError (HTTP 402) whose message names the limit and
// says to upgrade; a refusal also records the 100% usage notice, and an allowed
// count addition that reaches 80% of a finite limit records the 80% notice. A workspace
// without a subscription is unlimited. Inbound (customers writing in) is never gated.

import { Prisma, type PrismaClient } from '@prisma/client';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { assertFeature, getEntitlements, limitMessage, PlanLimitError, requireRoomFor, requireWithinLimit, type Entitlements } from './entitlements';
import { withinCeiling, type LimitKey } from './entitlements-catalogue';
import { countIntegrations } from './integration-count';
import { aiCreditLimitQuarters, aiCreditState, BILLING_TIME_ZONE, knowledgeBaseBytes, monthlyActiveContacts, removedOutboundMessages, usagePeriod } from './usage';

export { aiCreditLimitQuarters, aiCreditState };
import { notifyLimitRefused, notifyLimitWarning } from './usage-notices';

/**
 * requireRoomFor plus the usage notices: 100% when it refuses, 80% when an allowed addition
 * reaches it (from the count the gate already took). The check and the caller's write must be
 * in one transaction (`tx`).
 */
export async function gateLimit(tx: TenantTransaction, accountId: string, key: LimitKey, count: () => Promise<number>, adding = 1,
  known?: Entitlements): Promise<void> {
  let use;
  try {
    use = await requireRoomFor(tx, accountId, key, count, adding, known);
  } catch (error) {
    if (error instanceof PlanLimitError) await notifyLimitRefused(accountId, key);
    throw error;
  }
  if (use) await notifyLimitWarning(accountId, key, use);
}

/**
 * requireWithinLimit plus the 100% usage notice when it refuses, for count keys
 * checked against a count the caller already took (active_flows, storage_bytes).
 * Not for campaign_recipients, which is a per-campaign size, not a usage level.
 */
export async function gateWithinLimit(tx: TenantTransaction, accountId: string, key: LimitKey, wanted: number): Promise<void> {
  let use;
  try {
    use = await requireWithinLimit(tx, accountId, key, wanted);
  } catch (error) {
    if (error instanceof PlanLimitError) await notifyLimitRefused(accountId, key);
    throw error;
  }
  if (use) await notifyLimitWarning(accountId, key, use);
}

/**
 * Before this workspace adds ANOTHER WhatsApp number (a new whatsapp_config
 * row): connected numbers and ones mid-setup count; a number an admin removed
 * (disconnected, token cleared) frees its slot. Reconnecting or updating a row
 * the workspace already has never calls this, so existing numbers are never
 * blocked. Serialised per workspace for the rest of the transaction.
 */
export async function requireWhatsAppNumberRoom(tx: TenantTransaction, accountId: string): Promise<void> {
  await gateLimit(tx, accountId, 'whatsapp_numbers', async () => {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM whatsapp_config
      WHERE account_id=${accountId}::uuid AND NOT (status='disconnected' AND access_token='')`;
    return row?.n ?? 0;
  });
}

/** Members plus open (unaccepted, unexpired) invitations: what 'seats' counts. */
export async function countSeats(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT (
      (SELECT count(*) FROM account_memberships m WHERE m.account_id=${accountId}::uuid)
    + (SELECT count(*) FROM account_invitations i WHERE i.account_id=${accountId}::uuid AND i.accepted_at IS NULL AND i.expires_at > now())
    )::int AS n`;
  return row?.n ?? 0;
}

/** Before creating an invitation, in the transaction that inserts it. */
export async function requireSeatRoom(tx: TenantTransaction, accountId: string): Promise<void> {
  await gateLimit(tx, accountId, 'seats', () => countSeats(tx, accountId));
}

/**
 * Before turning an automation on, in the transaction that sets is_active.
 * `automationId` is the one being activated (it never counts twice).
 */
export async function requireActiveAutomationRoom(tx: TenantTransaction, accountId: string, automationId: string): Promise<void> {
  await gateLimit(tx, accountId, 'active_automations', async () => {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM automations
      WHERE account_id=${accountId}::uuid AND is_active AND id<>${automationId}::uuid`;
    return row?.n ?? 0;
  });
}

/**
 * What each per-item limit counts: the items a workspace keeps (archived ones never count).
 * products are storefront catalogue products (shop_products). Keep in step with currentUsage
 * (usage.ts) and crm_platform_usage_value.
 */
const ITEM_COUNTS = {
  sequences: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM sequences WHERE account_id=${a}::uuid AND status<>'archived'`,
  pipelines: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM pipelines WHERE account_id=${a}::uuid`,
  appointment_locations: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM appointment_locations WHERE account_id=${a}::uuid AND archived_at IS NULL`,
  custom_fields: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM custom_fields WHERE account_id=${a}::uuid`,
  whatsapp_forms: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM whatsapp_forms WHERE account_id=${a}::uuid`,
  products: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM shop_products WHERE account_id=${a}::uuid AND status<>'archived'`,
  ai_agents: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM ai_agents WHERE account_id=${a}::uuid`,
  // Live website chat widgets (soft-deleted ones free their slot).
  web_widgets: (a: string) => Prisma.sql`SELECT count(*)::int AS n FROM web_widgets WHERE account_id=${a}::uuid AND deleted_at IS NULL`,
} satisfies Partial<Record<LimitKey, (accountId: string) => Prisma.Sql>>;
export type ItemLimit = keyof typeof ITEM_COUNTS;

export async function countItems(tx: TenantTransaction, accountId: string, key: ItemLimit): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>(ITEM_COUNTS[key](accountId));
  return row?.n ?? 0;
}

/**
 * Before a member (or an import a member started) adds `adding` items of a per-item limit, in the
 * transaction that inserts them: restoring an archived item adds one too. Existing items over the
 * limit are kept; only new additions are refused (402 'plan_limit'). Inbound never calls this.
 */
export async function requireItemRoom(tx: TenantTransaction, accountId: string, key: ItemLimit, adding = 1): Promise<void> {
  await gateLimit(tx, accountId, key, () => countItems(tx, accountId, key), adding);
}

/**
 * Before a Facebook Page is connected for Messenger (v2.3-f), in the transaction that writes it. `pageId` is the Page's Facebook id:
 * reconnecting a Page this workspace already holds live never needs room, as with Instagram accounts.
 */
export async function requireMessengerPageRoom(tx: TenantTransaction, accountId: string, pageId: string): Promise<void> {
  const [held] = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM messenger_pages
    WHERE account_id=${accountId}::uuid AND page_id=${pageId} AND status<>'disconnected'`;
  if (held) return;
  await gateLimit(tx, accountId, 'messenger_pages', async () => {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM messenger_pages
      WHERE account_id=${accountId}::uuid AND status<>'disconnected' AND page_id<>${pageId}`;
    return row?.n ?? 0;
  });
}

/**
 * Before a member, an import or the public API creates `adding` contacts, in
 * the transaction that inserts them. Inbound-created contacts (WhatsApp,
 * Instagram, storefront, booking, webhooks) never call this: customers who
 * write in are always added, even over the limit.
 */
export async function requireContactRoom(tx: TenantTransaction, accountId: string, adding = 1): Promise<void> {
  await gateLimit(tx, accountId, 'contacts', async () => {
    const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM contacts WHERE account_id=${accountId}::uuid`;
    return row?.n ?? 0;
  }, adding);
}

/**
 * Outbound messages this IST month for the messages_monthly gate: messages
 * already sent by an agent or a bot (removed ones too), plus campaign recipients still waiting to
 * be sent, held back by an A/B test included (queued campaigns use up the allowance before they go out, so two
 * campaigns created back to back cannot both pass). People waiting since an earlier month count once their campaign got
 * room in this one (broadcasts.plan_month, lib/broadcasts/daily-limit). Uncached, unlike the meter.
 */
export async function outboundMessagesCommitted(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: bigint }[]>`
    WITH month AS (SELECT date_trunc('month', now() AT TIME ZONE ${BILLING_TIME_ZONE}) AT TIME ZONE ${BILLING_TIME_ZONE} AS start)
    SELECT ((SELECT count(*) FROM messages m, month
        WHERE m.account_id=${accountId}::uuid AND m.created_at >= month.start AND m.sender_type IN ('agent','bot'))
      + ${removedOutboundMessages(accountId)}
      + (SELECT count(*) FROM broadcast_recipients r, month
        WHERE r.account_id=${accountId}::uuid AND r.status IN ('pending','held') AND r.created_at >= month.start
          -- An SMS goes through the customer's own provider account and is not a message of the plan (v2.3-b).
          AND NOT EXISTS (SELECT 1 FROM broadcasts b WHERE b.account_id=r.account_id AND b.id=r.broadcast_id AND b.channel='sms'))
      + (SELECT count(*) FROM month, broadcasts b JOIN broadcast_recipients r ON r.account_id=b.account_id AND r.broadcast_id=b.id
        WHERE b.account_id=${accountId}::uuid AND b.plan_month >= (month.start AT TIME ZONE ${BILLING_TIME_ZONE})::date
          AND r.status IN ('pending','held') AND r.created_at < month.start))::bigint AS n`;
  return Number(row?.n ?? 0);
}

/**
 * Before a campaign (a broadcast, an API campaign batch, or a scheduled
 * automation's occurrence) commits `recipients` more outbound messages, in the
 * transaction that creates them. Two monthly limits apply:
 *   messages_monthly         sent + queued this month + `recipients` may not pass the limit;
 *   monthly_active_contacts  refused once the month's active contacts have reached the limit
 *                            (a campaign is how a workspace reaches new contacts).
 * Manual agent replies, bot replies to customers who wrote in, and inbound
 * messages never call this, so a customer conversation is never cut off.
 * Refusals are PlanLimitError (402 'plan_limit') naming the limit, and record
 * the 100% usage notice. Unlimited limits return at once with no lock or count.
 */
export async function requireCampaignSendRoom(tx: TenantTransaction, accountId: string, recipients: number, known?: Entitlements): Promise<void> {
  if (!(recipients > 0)) return;
  const e = known ?? await getEntitlements(tx, accountId);
  await gateLimit(tx, accountId, 'messages_monthly', () => outboundMessagesCommitted(tx, accountId), recipients, e);
  await gateLimit(tx, accountId, 'monthly_active_contacts', () => monthlyActiveContacts(tx, accountId), 1, e);
}

/** AI tokens counted this period (IST month), across every AI feature (metric 'ai_tokens'). */
export async function aiTokensUsed(tx: TenantTransaction, accountId: string, at: Date = new Date()): Promise<number> {
  const [row] = await tx.$queryRaw<{ value: bigint }[]>`SELECT COALESCE(max(value), 0)::bigint AS value FROM usage_counters
    WHERE account_id=${accountId}::uuid AND metric='ai_tokens' AND period=${usagePeriod(at)}`;
  return Number(row?.value ?? 0);
}

/**
 * Before inserting a NEW integration connection row (payment provider, store,
 * meeting, courier, ads), in the same transaction as the insert. Reconnecting
 * or updating an existing row never calls this.
 */
export async function requireIntegrationRoom(tx: TenantTransaction, accountId: string): Promise<void> {
  await gateLimit(tx, accountId, 'integrations', () => countIntegrations(tx, accountId));
}

// AI generations are metered through reserveAi/settleAi (src/lib/ai/budget.ts), once per source
// event. This read-only pre-check is for work that spends before the metered call (requireAiBudget).
/** Throws PlanLimitError when `quarters` more quarter credits would pass the plan's AI credits plus unspent packs. */
export async function requireAiCreditRoom(accountId: string, quarters: number, db?: PrismaClient): Promise<void> {
  await withTenant({ accountId }, async (tx) => {
    const e = await getEntitlements(tx, accountId);
    const plan = e.limits.ai_messages;
    if (plan === null) return;
    const state = await aiCreditState(tx, accountId);
    if (state.usedQuarters + quarters > aiCreditLimitQuarters(plan, state)) throw new PlanLimitError(limitMessage(e.planName, 'ai_messages', plan));
  }, db);
}

/**
 * Before a knowledge source or document is added, or its text replaced, in the transaction that
 * writes it: `addedBytes` is the new size, or the growth for a replacement (zero or less always
 * passes, so shrinking is never refused). Existing sources are always kept.
 */
export async function requireKnowledgeRoom(tx: TenantTransaction, accountId: string, addedBytes: number): Promise<void> {
  if (!(addedBytes > 0)) return;
  await gateLimit(tx, accountId, 'knowledge_base_bytes', () => knowledgeBaseBytes(tx, accountId), Math.ceil(addedBytes));
}

/**
 * Knowledge sources a workspace added: its one learned-answers source never counts. Keep in step with
 * currentUsage (usage.ts) and crm_platform_usage_value.
 */
export async function countKnowledgeSources(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM ai_knowledge_sources
    WHERE account_id=${accountId}::uuid AND kind<>'learning'`;
  return row?.n ?? 0;
}

/**
 * Before a knowledge source is added, in the transaction that inserts it (the plan's knowledge_sources).
 * Serialised per workspace by the gate's lock, so parallel adds cannot both take the last place.
 * Sources already over a lowered limit are kept; only new ones are refused.
 */
export async function requireKnowledgeSourceRoom(tx: TenantTransaction, accountId: string, known?: Entitlements): Promise<void> {
  await gateLimit(tx, accountId, 'knowledge_sources', () => countKnowledgeSources(tx, accountId), 1, known);
}

/**
 * The largest knowledge file this workspace may upload: the plan's knowledge_file_bytes, never more than
 * LIMIT_CEILINGS (which also holds on an unlimited plan). `refusal` is the plan's upgrade message when the
 * plan sets the size, null when only the ceiling does. Checks the AI feature first.
 */
export async function knowledgeFileLimit(tx: TenantTransaction, accountId: string): Promise<{ maxBytes: number; refusal: PlanLimitError | null }> {
  const e = await getEntitlements(tx, accountId);
  assertFeature(e, 'ai_assistant');
  const plan = e.limits.knowledge_file_bytes;
  const maxBytes = withinCeiling('knowledge_file_bytes', plan);
  return { maxBytes, refusal: plan !== null && plan === maxBytes ? new PlanLimitError(limitMessage(e.planName, 'knowledge_file_bytes', plan)) : null };
}

/** Tokens of knowledge plus conversation one AI reply may read: the plan's ai_context_tokens within LIMIT_CEILINGS. */
export async function aiContextTokens(tx: TenantTransaction, accountId: string): Promise<number> {
  return withinCeiling('ai_context_tokens', (await getEntitlements(tx, accountId)).limits.ai_context_tokens);
}

/**
 * Bytes of member-uploaded media the workspace stores (not deleted). Inbound
 * customer media the worker mirrors into chat-media under account-<id>/inbound/
 * is excluded: it is never refused, so it must not use up the room members
 * need for uploads and reply attachments. Keep in step with currentUsage.
 */
export async function storageBytesUsed(tx: TenantTransaction, accountId: string): Promise<number> {
  const [row] = await tx.$queryRaw<{ bytes: bigint }[]>`SELECT COALESCE(sum(byte_size), 0)::bigint AS bytes FROM media_objects
    WHERE account_id=${accountId}::uuid AND deleted_at IS NULL
      AND NOT (bucket='chat-media' AND object_key LIKE 'account-' || account_id::text || '/inbound/%')`;
  return Number(row?.bytes ?? 0);
}

/**
 * Throws PlanLimitError when storing `addedBytes` more would exceed the plan's
 * storage. A replacement passes only the growth; zero or less always passes.
 * Serialised per workspace only until this transaction ends, so the bytes must
 * be recorded in the same transaction (reserveStorage does both).
 */
export async function requireStorageRoom(tx: TenantTransaction, accountId: string, addedBytes: number): Promise<void> {
  if (!(addedBytes > 0)) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${accountId}:storage_bytes`}))`;
  await gateWithinLimit(tx, accountId, 'storage_bytes', (await storageBytesUsed(tx, accountId)) + addedBytes);
}

export interface StorageReservation {
  id: string;
  /** This upload created the media_objects row (released by removing it). */
  created: boolean;
  /** The row's size before the reservation (restored on release). */
  previousBytes: number;
  bytes: number;
}

/** One writer per stored object, until this transaction ends. */
export async function lockMediaKey(tx: TenantTransaction, accountId: string, bucket: string, objectKey: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${accountId}:media:${bucket}:${objectKey}`}))`;
}

/**
 * Checks the plan's storage (when `enforce`) and records the object's bytes in
 * the same locked transaction, BEFORE the object-store put. A concurrent upload
 * waits for the lock and then counts these bytes, so two uploads can never both
 * pass on the same total. A replacement keeps the larger of the old and new size
 * until the put is done. Throws 'Object already exists' for an existing key
 * without `upsert`. On a failed put call releaseStorage.
 */
export async function reserveStorage(tx: TenantTransaction, input: {
  accountId: string; uploadedBy: string | null; bucket: string; objectKey: string; contentType: string; bytes: number; upsert: boolean; enforce: boolean;
}): Promise<StorageReservation> {
  const { accountId, bucket, objectKey, bytes } = input;
  // One writer per key: a concurrent upload of the same key waits and then sees this row.
  await lockMediaKey(tx, accountId, bucket, objectKey);
  const [row] = await tx.$queryRaw<{ id: string; byte_size: bigint; deleted: boolean }[]>`
    SELECT id::text, byte_size, deleted_at IS NOT NULL AS deleted FROM media_objects
    WHERE account_id=${accountId}::uuid AND bucket=${bucket} AND object_key=${objectKey}`;
  if (row && !input.upsert) throw new Error('Object already exists');
  const previousBytes = row ? Number(row.byte_size) : 0;
  if (input.enforce) await requireStorageRoom(tx, accountId, bytes - (row && !row.deleted ? previousBytes : 0));
  if (row) {
    await tx.$executeRaw`UPDATE media_objects SET byte_size=GREATEST(byte_size, ${bytes}) WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid`;
    return { id: row.id, created: false, previousBytes, bytes };
  }
  const [created] = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO media_objects(account_id,uploaded_by,bucket,object_key,content_type,byte_size)
    VALUES(${accountId}::uuid,${input.uploadedBy}::uuid,${bucket},${objectKey},${input.contentType},${bytes}) RETURNING id::text`;
  return { id: created.id, created: true, previousBytes: 0, bytes };
}

/** Undoes a reservation whose object-store put failed, unless a later upload of the same key has changed the row since. */
export async function releaseStorage(tx: TenantTransaction, accountId: string, r: StorageReservation): Promise<void> {
  if (r.created)
    await tx.$executeRaw`DELETE FROM media_objects WHERE account_id=${accountId}::uuid AND id=${r.id}::uuid AND byte_size=${r.bytes}`;
  else
    await tx.$executeRaw`UPDATE media_objects SET byte_size=${r.previousBytes}
      WHERE account_id=${accountId}::uuid AND id=${r.id}::uuid AND byte_size=${Math.max(r.previousBytes, r.bytes)}`;
}
