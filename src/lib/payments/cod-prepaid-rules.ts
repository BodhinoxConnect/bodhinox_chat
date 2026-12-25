/**
 * ie-f: the rules of a "pay now instead of cash on delivery" offer, shared by checkout, the COD answer, the offer job, link
 * creation, settlement and courier booking. A leaf: it imports nothing from settle, links or offline, so all of them can use it.
 * fix-m: also the one definition of "paid and not booked yet" for any payment link of an order (paidUnbookedLinkTx, order edits).
 *
 * The cod_prepaid_offers row is the proof that an order may be paid online for less than it costs. Only the worker role can write
 * one (the app role can insert payment links with any amount, so a link alone proves nothing).
 */
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { TenantTransaction } from '@/lib/db/tenant';
import { minorFromDb } from '@/lib/commerce/money';
import { COD_PREPAID_LIMITS, codToPrepaidEnabled } from './nudge-flags';

export const COD_PREPAID_OFFER_JOB = 'commerce.cod_prepaid_offer';

/** The one payment link reference of an order's offer (prefix co_, the checkout family the payment webhook recognises). */
export const codPrepaidReference = (orderId: string): string =>
  `co_${createHash('sha256').update(`cod-prepaid:${orderId}`).digest('base64url').slice(0, 32)}`;

/** What the buyer saves and pays, or null when there is no offer to make. */
export function computeCodPrepaidOffer(dueMinor: number, percentBps: number): { discountMinor: number; amountMinor: number } | null {
  const { bpsMin, bpsMax, minAmountMinor } = COD_PREPAID_LIMITS;
  if (!Number.isSafeInteger(dueMinor) || dueMinor <= 0 || !Number.isInteger(percentBps) || percentBps < bpsMin || percentBps > bpsMax) return null;
  // BigInt: due * bps can pass the safe integers.
  const percent = Number((BigInt(dueMinor) * BigInt(percentBps)) / BigInt(10_000));
  const discountMinor = Math.min(percent, dueMinor - minAmountMinor);
  return discountMinor > 0 ? { discountMinor, amountMinor: dueMinor - discountMinor } : null;
}

/** Queue the offer job of a placed (and, where the shop asks, confirmed) COD order. Nothing while the switch is off. */
export async function queueCodPrepaidOfferTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<void> {
  if (!codToPrepaidEnabled()) return;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    VALUES(${COD_PREPAID_OFFER_JOB},${accountId}::uuid,${JSON.stringify({ orderId })}::jsonb,${`cod_prepaid:${orderId}`})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

const INTENT_KEY = /^order:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):cod_prepaid_offer$/i;

/**
 * An admin confirmed that an unclear offer did go out (Settings > Needs review): run its job once more, so the worker records it as sent.
 * It sends nothing itself: the intent is accepted in the same transaction. A no-op for any other key.
 */
export async function queueConfirmedCodPrepaidOfferTx(tx: TenantTransaction, accountId: string, intentKey: string, intentId: string): Promise<void> {
  const orderId = INTENT_KEY.exec(intentKey)?.[1];
  if (!orderId) return;
  // 'pending' too: a worker that died while sending never recorded the send as unclear.
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT ${COD_PREPAID_OFFER_JOB},account_id,${JSON.stringify({ orderId })}::jsonb,${`needs-review:${intentId}`} FROM cod_prepaid_offers
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND status IN ('pending','outcome_unknown')
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/**
 * A courier shipment of the order that was not cancelled or refused: the courier may collect the cash, so the order takes no online
 * payment. Wider than liveCodShipment in offline.ts: a shipment still without an AWB counts too, because one can be assigned later.
 */
export async function codShipmentExistsTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM order_shipments
    WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND create_state NOT IN ('failed','cancelled') LIMIT 1`;
  return rows.length > 0;
}

export interface MatchingOffer {
  id: string; status: string; currency: string; settledAt: Date | null;
  orderDueMinor: number; discountMinor: number; amountMinor: number;
}

/** The order's offer when `referenceId` is its link's reference. `lock` (worker role only) keeps it for the transaction. */
export async function matchingOfferTx(tx: TenantTransaction, accountId: string, orderId: string, referenceId: string, lock: boolean): Promise<MatchingOffer | null> {
  type Row = { id: string; status: string; currency: string; settled_at: Date | null; order_due_minor: bigint; discount_minor: bigint; amount_minor: bigint };
  const [row] = lock
    ? await tx.$queryRaw<Row[]>`SELECT id::text AS id, status, currency, settled_at, order_due_minor, discount_minor, amount_minor FROM cod_prepaid_offers
        WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND reference_id=${referenceId} FOR UPDATE`
    : await tx.$queryRaw<Row[]>`SELECT id::text AS id, status, currency, settled_at, order_due_minor, discount_minor, amount_minor FROM cod_prepaid_offers
        WHERE account_id=${accountId}::uuid AND order_id=${orderId}::uuid AND reference_id=${referenceId}`;
  return row ? {
    id: row.id, status: row.status, currency: row.currency, settledAt: row.settled_at,
    orderDueMinor: minorFromDb(row.order_due_minor)!, discountMinor: minorFromDb(row.discount_minor)!, amountMinor: minorFromDb(row.amount_minor)!,
  } : null;
}

/** How long after its end an unpaid link still counts as open: time for the payment sweep to read a last-minute payment. */
const ENDED_LINK_GRACE_HOURS = 6;

/**
 * The link is paid at the provider and its payment is not booked here yet. Alias `l` is payment_links. A payment settled, listed as an
 * exception or counted without a subject (unattached) is booked; one still pending, or no payment row at all, is not.
 */
const LINK_PAID_UNBOOKED = Prisma.sql`(l.status='paid' AND NOT EXISTS (SELECT 1 FROM customer_payments p WHERE p.account_id=l.account_id
  AND p.payment_link_id=l.id AND p.status='captured' AND p.settlement<>'pending'))`;

/** How an offer holds its order: its link can still take money, or was paid and that payment is not recorded here yet. */
export type PrepaidOfferHold = 'open' | 'paid';

/**
 * An offer of the order that can still take money, or took it and is not settled yet: nobody may collect cash as well. An unpaid link
 * stops counting some hours after its end even when nobody could read it again (payment provider disconnected), so the order can ship.
 * A paid one never stops by itself: the buyer's money is there, and staff reconnect the provider so that it can be recorded.
 */
export async function openPrepaidOfferTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<PrepaidOfferHold | null> {
  const rows = await tx.$queryRaw<{ paid: boolean }[]>(Prisma.sql`SELECT l.status='paid' AS paid FROM cod_prepaid_offers o
    JOIN payment_links l ON l.account_id=o.account_id AND l.reference_id=o.reference_id
    WHERE o.account_id=${accountId}::uuid AND o.order_id=${orderId}::uuid
      AND (l.status='partially_paid'
        OR (l.status IN ('creating','created','unknown')
          AND COALESCE(l.expires_at,o.expires_at) > now() - (${ENDED_LINK_GRACE_HOURS}::int * interval '1 hour'))
        OR ${LINK_PAID_UNBOOKED})
    LIMIT 1`);
  return rows[0] ? (rows[0].paid ? 'paid' : 'open') : null;
}

/** How long a paid link whose payment is not booked holds its order against an edit. */
export const PAID_UNBOOKED_HOLD_HOURS = 24;

/**
 * Any payment link of the order (ordinary, balance or offer) that is paid at the provider and not booked here yet. It ends when the
 * payment is booked, when the link has an open payment exception (it is listed for review) and no recorded payment still pending, or
 * PAID_UNBOOKED_HOLD_HOURS after it was paid: a disconnected provider opens no exception, and that must not hold the order for ever.
 * A paid link without paid_at counts from its creation, because updated_at moves with every fetch. An edit holds the order row lock,
 * which every settlement takes, so the answer cannot change under it.
 */
export async function paidUnbookedLinkTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT l.id::text AS id FROM payment_links l
    WHERE l.account_id=${accountId}::uuid AND l.order_id=${orderId}::uuid AND ${LINK_PAID_UNBOOKED}
      AND COALESCE(l.paid_at,l.created_at) > now() - (${PAID_UNBOOKED_HOLD_HOURS}::int * interval '1 hour')
      AND (NOT EXISTS (SELECT 1 FROM payment_exceptions e WHERE e.account_id=l.account_id AND e.payment_link_id=l.id AND e.status='open')
        OR EXISTS (SELECT 1 FROM customer_payments p WHERE p.account_id=l.account_id AND p.payment_link_id=l.id AND p.settlement='pending'))
    LIMIT 1`);
  return rows.length > 0;
}
