// Add-on purchases: AI credit packs, seats, WhatsApp numbers, Instagram
// accounts, practitioners or media storage on top of the plan, charged through
// the platform billing provider as an add-on on the subscription's next
// invoice. Server only.
//
// Packs are configured in BILLING_ADDON_PRICES, a JSON array of
//   { "kind": "ai_messages" | "extra_seats" | "extra_numbers" | "extra_instagram_accounts" | "extra_staff" | "extra_storage",
//     "quantity": units per pack (ai_messages: AI credits; extra_storage: bytes, e.g. 10737418240 for 10 GB),
//     "amount_minor": price per pack per month in paise excl. GST (ai_messages: the one-time pack price),
//     "amount_minor_quarter"?, "amount_minor_year"?: the whole-period price for a quarterly or yearly
//       subscription, excl. GST; when unset, amount_minor x 3 or x 12,
//     "currency"?: "INR" (the only currency: subscriptions and invoices are INR) }
// ai_messages may list several packs of distinct quantities (1,000, 5,000, 20,000 credits);
// every other kind has one pack. A purchase names the pack by kind and quantity.
//
// GST: the pack price excludes GST (the UI says "+ GST"). The provider is
// charged the pack price plus the buyer's GST for their place of supply (none
// for an export), because invoices.ts treats every charge as GST-inclusive and
// splits the tax out of it. add_ons.amount_minor records that charged amount.
//
// What a purchase covers, at the full period price (no proration):
//   ai_messages    its credits, valid 90 days from purchase; one-time, never renewed. A pack is
//                  spent only after the plan's monthly credits, oldest-expiring first, and its
//                  unused credits carry across months until day 90 (used_quarters,
//                  billing_settle_ai_credits); then they lapse
//   every other kind  the rest of the current billing period, then it renews with the
//                  subscription (one new row per period) until an admin cancels it
//
// Renewal (recurring kinds): when the subscription's period moves forward
// (commitTransition in subscriptions.ts, via lifecycle.periodRenewed), each active,
// renewing add-on that ended with the old period gets ONE new row for the new
// period, written 'pending' (provider_marker false: not yet sent) in that same
// transaction. add_ons.renews_add_on_id is unique, so a replayed event or a second
// worker cannot add a second row. chargeAddonRenewals then claims each unsent row
// (provider_marker false -> true, in its own committed transaction, so only one
// worker ever sends it) and charges it exactly like a purchase; an unknown answer
// is left to reconcilePendingAddons and never re-sent. A renewal that cannot be
// priced or charged notifies owners and admins once; nothing already in use is
// removed (limits only refuse new additions). Cancelling keeps the add-on until
// its period ends and stops the next renewal; a cancelled, suspended or downgraded
// subscription renews nothing.
//
// Durability: the add-on row is written as 'pending' BEFORE the provider is
// called, with provider_marker set: the provider call carries the row's id
// (findAddon matches it). ok -> 'active' (raises the limit); rejected ->
// 'failed'; unknown -> stays 'pending' and is never retried or granted here.
// A second purchase of the same kind is refused while one is pending (for its
// first day, while the sweep settles it), so a retry cannot charge twice for
// one grant; after that an operator item is open and buying is allowed again. The billing lifecycle sweep
// (reconcilePendingAddons, audit finding 53) asks the provider for the add-on
// by its id: found -> 'active'; the provider has none an hour on -> 'failed'
// (nothing was charged); still unclear a day on -> a billing reconciliation
// item for an operator. Nothing is granted without the provider's add-on.

import type { PrismaClient } from '@prisma/client';
import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantTransaction } from '@/lib/db/tenant';
import { creditsToQuarters, quartersToCredits } from '@/lib/ai/credits';
import { ADDON_KINDS, ADDON_LIMIT, isRecurringAddon, type AddonKind } from './entitlements-catalogue';
import { getEntitlements } from './entitlements';
import { openReconciliationItem } from './reconciliation';
import { computeGst, sellerStateCode } from './gst';
import { addonPeriodMinor } from './intervals';
import { invoiceBuyer } from './invoices';
import { recordBillingNotice } from './billing-notify';
import type { SubscriptionRow } from './lifecycle';
import type { BillingInterval, BillingProvider } from './provider';

export interface AddonPack {
  kind: AddonKind;
  /** Units one pack adds (messages, seats or numbers). */
  quantity: number;
  /** Price of one pack per month (ai_messages: one-time) in minor units, excluding GST. */
  amountMinor: number;
  /** Whole-quarter and whole-year prices of one pack, excluding GST, when set. */
  amountMinorQuarter?: number;
  amountMinorYear?: number;
  currency: string;
}

export type AddonStatus = 'pending' | 'active' | 'cancelled' | 'failed';

/** An add-on as admins see it (never the provider's ids). */
export interface AddonView {
  id: string;
  kind: AddonKind;
  quantity: number;
  status: AddonStatus;
  amountMinor: number | null;
  currency: string | null;
  startsAt: string;
  endsAt: string | null;
  /** Renews with the subscription when its period ends (a recurring add-on not cancelled). */
  renews: boolean;
  createdAt: string;
  /** An AI credit pack's unspent credits (one decimal at most); null for other kinds. */
  creditsLeft: number | null;
}

/** A refusal that is safe to show; `code` picks the message. */
export class AddonInputError extends Error {
  constructor(public code: 'unknown_pack' | 'invalid_packs' | 'needs_subscription' | 'not_cancellable' | 'limit_unlimited' | 'purchase_pending', public status = 400) {
    super(code);
  }
}

export const MAX_PACKS = 100;
/** Most units one pack, or one purchase, may add: 1,000,000, or 1 TiB of storage (add_ons.quantity CHECK). */
export const MAX_ADDON_QUANTITY = 1_000_000;
export const MAX_STORAGE_ADDON_BYTES = 1_099_511_627_776;
export const maxAddonQuantity = (kind: AddonKind): number => (kind === 'extra_storage' ? MAX_STORAGE_ADDON_BYTES : MAX_ADDON_QUANTITY);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** How long an AI credit pack lasts from purchase (activateAddon). */
export const AI_PACK_VALID_DAYS = 90;

/**
 * The configured packs. Invalid entries are dropped, as is a second pack of the same kind
 * (ai_messages: a second pack of the same quantity).
 */
export function addonPacks(env: Record<string, string | undefined> = process.env): AddonPack[] {
  const raw = env.BILLING_ADDON_PRICES;
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const packs: AddonPack[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const { kind, quantity, amount_minor: amountMinor, amount_minor_quarter: quarter, amount_minor_year: year, currency = 'INR' } = entry as Record<string, unknown>;
    if (!ADDON_KINDS.includes(kind as AddonKind)
      || packs.some((p) => p.kind === kind && (kind !== 'ai_messages' || p.quantity === quantity))) continue;
    if (!Number.isSafeInteger(quantity) || (quantity as number) <= 0 || (quantity as number) > maxAddonQuantity(kind as AddonKind)) continue;
    const price = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
    if (!price(amountMinor)) continue;
    // A malformed period price drops the pack: charging monthly x months instead would be a silent mispricing.
    if ((quarter !== undefined && !price(quarter)) || (year !== undefined && !price(year))) continue;
    if (currency !== 'INR') continue;
    packs.push({ kind: kind as AddonKind, quantity: quantity as number, amountMinor: amountMinor as number,
      ...(quarter !== undefined ? { amountMinorQuarter: quarter as number } : {}), ...(year !== undefined ? { amountMinorYear: year as number } : {}), currency });
  }
  return packs;
}

/**
 * Validates a purchase body { kind, quantity?, packs? }. `quantity` names the pack of that kind;
 * it may be left out only when the kind has one pack.
 */
export function parsePurchase(body: unknown, packs: AddonPack[]): { pack: AddonPack; packs: number } {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const ofKind = packs.filter((p) => p.kind === input.kind);
  const pack = input.quantity === undefined ? (ofKind.length === 1 ? ofKind[0] : undefined) : ofKind.find((p) => p.quantity === input.quantity);
  if (!pack) throw new AddonInputError('unknown_pack');
  const count = input.packs ?? 1;
  if (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > MAX_PACKS) throw new AddonInputError('invalid_packs');
  if (pack.quantity * (count as number) > maxAddonQuantity(pack.kind)) throw new AddonInputError('invalid_packs');
  return { pack, packs: count as number };
}

export async function listAddons(tx: TenantTransaction, accountId: string): Promise<AddonView[]> {
  const rows = await tx.$queryRaw<{ id: string; kind: AddonKind; quantity: bigint; status: AddonStatus; amount_minor: bigint | null;
    currency: string | null; starts_at: Date; ends_at: Date | null; renews: boolean; created_at: Date; used_quarters: bigint }[]>`
    SELECT id::text, kind, quantity, status, amount_minor, currency, starts_at, ends_at, renews, created_at, used_quarters FROM add_ons
    WHERE account_id=${accountId}::uuid ORDER BY created_at DESC, id LIMIT 100`;
  return rows.map((r) => ({
    id: r.id, kind: r.kind, quantity: Number(r.quantity), status: r.status,
    amountMinor: r.amount_minor === null ? null : Number(r.amount_minor), currency: r.currency,
    startsAt: r.starts_at.toISOString(), endsAt: r.ends_at?.toISOString() ?? null, renews: r.renews, createdAt: r.created_at.toISOString(),
    creditsLeft: r.kind === 'ai_messages' ? quartersToCredits(creditsToQuarters(Number(r.quantity)) - Number(r.used_quarters)) : null,
  }));
}

interface BillableSubscription { providerSubscriptionId: string; periodEnd: Date | null; interval: BillingInterval | null }

/** The provider subscription an add-on can be charged to: active or trialing, with an id. */
export async function billableSubscription(tx: TenantTransaction, accountId: string, provider: string): Promise<BillableSubscription | null> {
  const [row] = await tx.$queryRaw<{ provider_subscription_id: string | null; current_period_end: Date | null; interval: BillingInterval | null }[]>`
    SELECT provider_subscription_id, current_period_end, "interval" FROM account_subscriptions
    WHERE account_id=${accountId}::uuid AND provider=${provider} AND status IN ('active','trialing') AND provider_subscription_id IS NOT NULL`;
  return row?.provider_subscription_id
    ? { providerSubscriptionId: row.provider_subscription_id, periodEnd: row.current_period_end, interval: row.interval ?? null } : null;
}

/** The billing interval add-on prices are shown for: the subscription's, else monthly. */
export async function workspaceInterval(tx: TenantTransaction, accountId: string): Promise<BillingInterval> {
  const [row] = await tx.$queryRaw<{ interval: BillingInterval | null }[]>`
    SELECT "interval" FROM account_subscriptions WHERE account_id=${accountId}::uuid`;
  return row?.interval ?? 'month';
}

const ADDON_NAMES: Record<AddonKind, string> = { ai_messages: 'AI credits', extra_seats: 'Team seats', extra_numbers: 'WhatsApp numbers',
  extra_instagram_accounts: 'Instagram accounts', extra_staff: 'Practitioners', extra_storage: 'Media storage (bytes)' };

/** One notice to owners and admins per add-on that could not be renewed (nothing in use is removed). */
const renewalFailed = (tx: TenantTransaction, accountId: string, addOnId: string) =>
  recordBillingNotice(tx, accountId, 'addon_renewal_failed', `addon_renewal_failed:${addOnId}`);

export interface PurchaseArgs {
  accountId: string;
  userId: string;
  pack: AddonPack;
  packs: number;
}

/** What a price excl. GST is charged: plus the buyer's GST (none for an export). */
export async function packChargeMinor(tx: TenantTransaction, accountId: string, amountMinor: number, seller: string): Promise<number> {
  const buyer = await invoiceBuyer(tx, accountId, seller);
  const gst = computeGst({ amountMinor, sellerStateCode: seller, buyerStateCode: buyer.stateCode, buyerCountry: buyer.country });
  return amountMinor + gst.tax;
}

/**
 * Records the purchase as pending, asks the provider to add the charge, then
 * settles the row from the provider's answer. Returns the add-on's status:
 * 'active', 'failed' or 'pending' (unknown outcome, awaiting reconciliation).
 */
export async function purchaseAddon(provider: BillingProvider, args: PurchaseArgs, db: PrismaClient = getWorkerPrisma()):
  Promise<{ id: string; status: AddonStatus }> {
  const { accountId, userId, pack, packs } = args;
  const scope = { accountId, userId };
  const seller = sellerStateCode();
  // The route refuses earlier; without the seller's state no GST can be added or invoiced.
  if (!seller) throw new Error('BILLING_SELLER_STATE_CODE is not set');
  const intent = await withTenant(scope, async (tx) => {
    const subscription = await billableSubscription(tx, accountId, provider.name);
    if (!subscription) throw new AddonInputError('needs_subscription', 409);
    // A pack raises a finite limit; on an unlimited one the buyer would pay for nothing.
    if ((await getEntitlements(tx, accountId)).limits[ADDON_LIMIT[pack.kind]] === null) throw new AddonInputError('limit_unlimited', 409);
    // Everything but AI credit packs lasts for the billing period it is charged in.
    if (pack.kind !== 'ai_messages' && !(subscription.periodEnd && subscription.periodEnd.getTime() > Date.now()))
      throw new AddonInputError('needs_subscription', 409);
    // One unconfirmed purchase per kind: a retry while the provider's answer is unclear could charge twice.
    // Only while the sweep is still settling it automatically: once an operator item is open (a day on, or a
    // row from before the marker existed) the workspace is not locked out of buying until someone edits the row.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${accountId}:add_on:${pack.kind}`}))`;
    const [pending] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM add_ons
      WHERE account_id=${accountId}::uuid AND kind=${pack.kind} AND status='pending' AND provider_marker
        AND created_at > ${new Date(Date.now() - ADDON_OPERATOR_AFTER_MS)}`;
    if ((pending?.n ?? 0) > 0) throw new AddonInputError('purchase_pending', 409);
    // The full price for the subscription's billing period (no proration), for every kind but AI credit packs.
    const unitMinor = await packChargeMinor(tx, accountId, addonPeriodMinor(pack, subscription.interval), seller);
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO add_ons(account_id, kind, quantity, status, amount_minor, currency, requested_by, provider_marker, renews)
      VALUES (${accountId}::uuid, ${pack.kind}, ${pack.quantity * packs}, 'pending', ${unitMinor * packs}, ${pack.currency}, ${userId}::uuid, true,
        ${isRecurringAddon(pack.kind)})
      RETURNING id::text`;
    return { id: row.id, subscription, unitMinor };
  }, db);

  const result = await provider.createAddon({
    subscriptionId: intent.subscription.providerSubscriptionId,
    name: `${ADDON_NAMES[pack.kind]} (${pack.quantity.toLocaleString('en')})`,
    amountMinor: intent.unitMinor,
    currency: pack.currency,
    quantity: packs,
    reference: intent.id,
  });
  if (result.outcome === 'unknown') return { id: intent.id, status: 'pending' };

  return withTenant(scope, async (tx) => {
    if (result.outcome === 'rejected') {
      await tx.$executeRaw`UPDATE add_ons SET status='failed' WHERE id=${intent.id}::uuid AND status='pending'`;
      return { id: intent.id, status: 'failed' as const };
    }
    // Not activated (its period ended while the provider answered): it stays pending for the sweep and an operator.
    if (!(await activateAddon(tx, intent.id, result.value.id, intent.subscription.periodEnd))) return { id: intent.id, status: 'pending' as const };
    return { id: intent.id, status: 'active' as const };
  }, db);
}

/**
 * Marks a pending add-on active from the provider's add-on id. ai_messages: until
 * AI_PACK_VALID_DAYS after it was bought; a renewal: its own period (set when it was
 * queued); others: until the billing period ends.
 * Returns false (nothing changed) when it is no longer pending or that end has passed.
 */
async function activateAddon(tx: TenantTransaction, id: string, providerAddonId: string, periodEnd: Date | null): Promise<boolean> {
  const updated = await tx.$executeRaw`UPDATE add_ons SET status='active', provider_addon_id=${providerAddonId},
    starts_at = CASE WHEN renews_add_on_id IS NULL THEN now() ELSE starts_at END,
    ends_at = CASE WHEN renews_add_on_id IS NOT NULL THEN ends_at WHEN kind='ai_messages'
      THEN created_at + make_interval(days => ${AI_PACK_VALID_DAYS})
      ELSE ${periodEnd}::timestamptz END
    WHERE id=${id}::uuid AND status='pending'
      AND CASE WHEN renews_add_on_id IS NOT NULL THEN ends_at WHEN kind='ai_messages'
        THEN created_at + make_interval(days => ${AI_PACK_VALID_DAYS})
        ELSE ${periodEnd}::timestamptz END > now()`;
  return updated > 0;
}

/** Pending add-ons are first asked about this long after the purchase began (a provider call times out after 15 s). */
export const ADDON_RECONCILE_AFTER_MS = 2 * 60_000;
/** The provider showing no add-on this long after the purchase began means it was never created. */
export const ADDON_ABSENT_AFTER_MS = 60 * 60_000;
/** Still pending this long after the purchase: an operator looks (billing reconciliation item). */
export const ADDON_OPERATOR_AFTER_MS = 24 * 3_600_000;

/**
 * Settles add-ons whose provider answer was lost (part of billing.lifecycle_sweep).
 * The provider's own add-on, matched by our id, is the only proof that grants one;
 * an add-on the provider does not have an hour on is failed (nothing was charged).
 * Anything still pending a day on gets one billing reconciliation item.
 */
export async function reconcilePendingAddons(accountId: string, provider: BillingProvider, now: Date = new Date(), db: PrismaClient = getWorkerPrisma()): Promise<void> {
  const scope = { accountId, role: 'owner' as const };
  const rows = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string; created_at: Date }[]>`
    SELECT id::text, created_at FROM add_ons
    WHERE account_id=${accountId}::uuid AND status='pending' AND provider_marker
      AND created_at < ${new Date(now.getTime() - ADDON_RECONCILE_AFTER_MS)}
    ORDER BY created_at LIMIT 20`, db);
  for (const row of rows) {
    const found = await provider.findAddon({ reference: row.id, createdAfter: row.created_at });
    if (found.outcome !== 'ok') continue;
    const value = found.value;
    await withTenant(scope, async (tx) => {
      if (value) {
        const subscription = await billableSubscription(tx, accountId, provider.name);
        if (await activateAddon(tx, row.id, value.id, subscription?.periodEnd ?? null)) return;
        // The provider has it, but the period it was bought for is over (or the subscription is gone): an operator decides.
        await openReconciliationItem(tx, { accountId, kind: 'intent_unknown', sourceRef: `addon:${row.id}`,
          detail: { object: 'add_on', add_on_id: row.id, provider_addon_id: value.id, reason: 'period_over', created_at: row.created_at.toISOString() } });
      } else if (now.getTime() - row.created_at.getTime() > ADDON_ABSENT_AFTER_MS) {
        const [failed] = await tx.$queryRaw<{ renewal: boolean }[]>`UPDATE add_ons SET status='failed'
          WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status='pending' RETURNING renews_add_on_id IS NOT NULL AS renewal`;
        // A renewal the provider never made: the add-on lapses, so admins are told once.
        if (failed?.renewal) await renewalFailed(tx, accountId, row.id);
      }
    }, db);
  }
  await withTenant(scope, async (tx) => {
    const stale = await tx.$queryRaw<{ id: string; kind: string; quantity: bigint; amount_minor: bigint | null; currency: string | null; created_at: Date }[]>`
      SELECT id::text, kind, quantity, amount_minor, currency, created_at FROM add_ons
      WHERE account_id=${accountId}::uuid AND status='pending' AND created_at < ${new Date(now.getTime() - ADDON_OPERATOR_AFTER_MS)}`;
    for (const a of stale)
      await openReconciliationItem(tx, { accountId, kind: 'intent_unknown', sourceRef: `addon:${a.id}`, detail: {
        object: 'add_on', add_on_id: a.id, add_on_kind: a.kind, quantity: Number(a.quantity),
        amount_minor: a.amount_minor === null ? null : Number(a.amount_minor), currency: a.currency,
        created_at: a.created_at.toISOString(), reason: 'unconfirmed' } });
  }, db);
}

/**
 * Cancels an add-on. A renewing (recurring) add-on stays active until its period
 * ends and is then not renewed: renews is cleared on it and on a renewal already
 * queued from it. An AI credit pack stops now (its unspent credits lapse). Charges already added
 * to the next invoice are not reversed (no refund); the UI says so before
 * confirming. Serialised with renewals by the workspace's billing lock, so a
 * renewal is never queued from a row while it is being cancelled.
 */
export async function cancelAddon(accountId: string, userId: string, id: string, db: PrismaClient = getWorkerPrisma()): Promise<'period_end' | 'now'> {
  if (!uuid.test(id)) throw new AddonInputError('not_cancellable', 404);
  return withTenant({ accountId, userId }, async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`billing:${accountId}`}))`;
    const [row] = await tx.$queryRaw<{ kind: AddonKind; renews: boolean }[]>`
      SELECT kind, renews FROM add_ons WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='active'`;
    if (!row) throw new AddonInputError('not_cancellable', 409);
    if (isRecurringAddon(row.kind)) {
      // Already ending (cancelled, or bought before add-ons renewed): nothing to cancel.
      if (!row.renews) throw new AddonInputError('not_cancellable', 409);
      await tx.$executeRaw`UPDATE add_ons SET renews=false
        WHERE account_id=${accountId}::uuid AND (id=${id}::uuid OR renews_add_on_id=${id}::uuid) AND renews`;
      return 'period_end' as const;
    }
    await tx.$executeRaw`
      UPDATE add_ons SET status='cancelled', ends_at=GREATEST(now(), starts_at + interval '1 millisecond')
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='active'`;
    return 'now' as const;
  }, db);
}

// ---------------------------------------------------------------------------
// Renewals of recurring add-ons.

/**
 * Called by commitTransition inside the workspace's locked worker transaction when
 * lifecycle.periodRenewed(prev, next): queues one pending renewal row per active,
 * renewing add-on that ended after the old period started and before the new one
 * ends, for [its end, the new period end), priced for the subscription's interval
 * plus GST. The unique renews_add_on_id makes a repeat a no-op. Nothing is charged
 * here: chargeAddonRenewals sends it after commit. A pack no longer configured (or
 * no seller state to add GST) ends the add-on with one notice; a limit the plan now
 * leaves uncapped ends it quietly (there is nothing to buy).
 */
export async function queueAddonRenewals(tx: TenantTransaction, accountId: string, prev: SubscriptionRow, next: SubscriptionRow,
  env: Record<string, string | undefined> = process.env): Promise<number> {
  if (!next.currentPeriodEnd) return 0;
  const due = await tx.$queryRaw<{ id: string; kind: AddonKind; quantity: bigint; ends_at: Date }[]>`
    SELECT a.id::text, a.kind, a.quantity, a.ends_at FROM add_ons a
    WHERE a.account_id=${accountId}::uuid AND a.status='active' AND a.renews AND a.kind <> 'ai_messages'
      AND a.ends_at > ${prev.currentPeriodStart ?? new Date(0)} AND a.ends_at < ${next.currentPeriodEnd}
      AND NOT EXISTS (SELECT 1 FROM add_ons r WHERE r.account_id=a.account_id AND r.renews_add_on_id=a.id)
    ORDER BY a.created_at LIMIT 50`;
  if (!due.length) return 0;
  const packs = addonPacks(env);
  const seller = sellerStateCode(env);
  const limits = (await getEntitlements(tx, accountId)).limits;
  let queued = 0;
  for (const a of due) {
    if (limits[ADDON_LIMIT[a.kind]] === null) continue;
    const pack = packs.find((p) => p.kind === a.kind);
    const quantity = Number(a.quantity);
    if (!pack || !seller || quantity % pack.quantity !== 0) {
      await renewalFailed(tx, accountId, a.id);
      continue;
    }
    const amountMinor = (await packChargeMinor(tx, accountId, addonPeriodMinor(pack, next.interval), seller)) * (quantity / pack.quantity);
    queued += await tx.$executeRaw`
      INSERT INTO add_ons(account_id, kind, quantity, status, amount_minor, currency, provider_marker, renews, renews_add_on_id, starts_at, ends_at)
      VALUES (${accountId}::uuid, ${a.kind}, ${quantity}, 'pending', ${amountMinor}, ${pack.currency}, false, true, ${a.id}::uuid,
        ${a.ends_at}, ${next.currentPeriodEnd})
      ON CONFLICT (renews_add_on_id) DO NOTHING`;
  }
  return queued;
}

/**
 * Charges queued renewals (after the billing.event job that renewed the period, and
 * in every lifecycle sweep). Each row is first claimed (provider_marker false ->
 * true) in its own committed transaction, so of two workers only one ever calls
 * the provider for it; then it is settled like a purchase: ok -> active for its
 * period; rejected -> failed with one notice; unknown -> left pending for
 * reconcilePendingAddons (the provider's add-on carries the row's id), never re-sent.
 * A subscription that can no longer be charged fails the row without a call.
 */
export async function chargeAddonRenewals(accountId: string, provider: BillingProvider, db: PrismaClient = getWorkerPrisma()): Promise<void> {
  const scope = { accountId, role: 'owner' as const };
  const rows = await withTenant(scope, (tx) => tx.$queryRaw<{ id: string }[]>`
    SELECT id::text FROM add_ons WHERE account_id=${accountId}::uuid AND status='pending' AND NOT provider_marker
      AND renews_add_on_id IS NOT NULL ORDER BY created_at LIMIT 20`, db);
  for (const { id } of rows) {
    const claim = await withTenant(scope, async (tx) => {
      const [row] = await tx.$queryRaw<{ kind: AddonKind; quantity: bigint; amount_minor: bigint; currency: string }[]>`
        UPDATE add_ons SET provider_marker=true
        WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='pending' AND NOT provider_marker
        RETURNING kind, quantity, amount_minor, currency`;
      if (!row) return null;
      const subscription = await billableSubscription(tx, accountId, provider.name);
      if (!subscription) {
        await tx.$executeRaw`UPDATE add_ons SET status='failed' WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='pending'`;
        await renewalFailed(tx, accountId, id);
        return null;
      }
      return { ...row, subscription };
    }, db);
    if (!claim) continue;
    // The whole renewal as one item (quantity 1): the pack size and price in force when it was queued are what is charged.
    const result = await provider.createAddon({
      subscriptionId: claim.subscription.providerSubscriptionId,
      name: `${ADDON_NAMES[claim.kind]} (${Number(claim.quantity).toLocaleString('en')}) renewal`,
      amountMinor: Number(claim.amount_minor),
      currency: claim.currency,
      quantity: 1,
      reference: id,
    });
    if (result.outcome === 'unknown') continue;
    await withTenant(scope, async (tx) => {
      // ok but its period already over: it stays pending for the sweep and an operator, as a purchase does.
      if (result.outcome === 'ok') return void (await activateAddon(tx, id, result.value.id, null));
      const failed = await tx.$executeRaw`UPDATE add_ons SET status='failed' WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='pending'`;
      if (failed) await renewalFailed(tx, accountId, id);
    }, db);
  }
}
