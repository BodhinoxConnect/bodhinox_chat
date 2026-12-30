/**
 * Who paid after a campaign, and who did not (backlog 347). The one definition, used by the campaign page, by segments and
 * by the check before each send. A contact who got campaign X is in at most one group, the first that fits:
 *
 *   paid             an order counted for X by lib/broadcasts/attribution (last touch, 7 days, a paid order status).
 *   (no group)       any other payment since X was sent: an order that belongs to a later campaign or was placed before X, a
 *                    payment link or a WhatsApp Pay request, also when that money is under review (failure_code
 *                    'payment_review' on the request, an open payment exception on the link); or an open cash-on-delivery order (new, confirmed or
 *                    awaiting_payment) placed since then. They paid or bought, so they are never asked again. Once shipped,
 *                    a cash-on-delivery order of X makes them "paid"; cancelled, it no longer counts.
 *   payment_failed   an unpaid order or link of X on whose link a payment attempt failed (payment_links.last_failed_at; only
 *                    written while PAYMENT_EVENT_TRIGGERS_ENABLED is on, so without it this group is empty).
 *   payment_pending  any other unpaid order or link of X, expired ones included.
 *   did_not_buy      X was sent to them (and did not fail), and none of the above.
 *
 * "Of X": made within 7 days after X was received, with X the latest campaign received before it, as for paid orders.
 * "Since X was sent": from the earliest of its sent, delivered and read times (Meta's clock may differ from ours).
 * Unpaid order: online, no payment credited or refunded, status new, confirmed, awaiting_payment or expired. So never a
 * cash-on-delivery or cancelled order, nor one whose payment is in review (money arrived).
 * Unpaid link: created or expired, and its order (if any) an unpaid order, its appointment (if any) not paid or cancelled.
 * A link that is cancelled, was never made (creating, failed) or whose creation is unclear (unknown) is not pending.
 * Contacts are matched by contact_id only, so a deleted chat changes nothing. Payments made outside Bodhinox are unknown
 * here unless the store's orders are connected.
 * WhatsApp campaigns only: Instagram recipients get no delivered_at or read_at, so no order is ever "of" an Instagram
 * campaign and everyone would be in did_not_buy. The route answers 404 for one, and for an
 * SMS campaign, and assertFilterReferences refuses their segments.
 *
 * Every query is one workspace's: run it inside withTenant.
 */
import { Prisma } from '@prisma/client';
import type { AudienceFilter } from '@/lib/audience/filter';
import { OUTCOME_STATUSES, PAYMENT_GROUPS, UNPAID_GROUPS, type PaymentGroup } from '@/lib/audience/outcomes';
import type { TenantTransaction } from '@/lib/db/tenant';
import { ATTRIBUTED_ORDER_STATUSES, lastTouch } from './attribution';

const anyOf = (values: readonly string[]) => Prisma.sql`ANY(${[...values]}::text[])`;
const unpaidOrder = (o: Prisma.Sql) => Prisma.sql`${o}.payment_method<>'cod' AND ${o}.paid_at IS NULL AND ${o}.finished_at IS NULL AND ${o}.refund_state='none'
  AND ${o}.status IN ('new','confirmed','awaiting_payment','expired')`;
/** The earliest time the contact's message of these campaigns went out. */
const sentSince = (accountId: string, contact: Prisma.Sql, campaigns: readonly string[]) => Prisma.sql`(SELECT min(LEAST(m.sent_at, m.delivered_at, m.read_at))
  FROM broadcast_recipients m WHERE m.account_id=${accountId}::uuid AND m.contact_id=${contact} AND m.broadcast_id = ANY(${[...campaigns]}::uuid[]))`;

/**
 * Whether the contact paid anything (money that arrived but is under review included), or placed a cash-on-delivery order that is still open, since a time. A shipped order
 * counts from when it was placed: it may have no payment date.
 */
const paidOrOrderedSince = (accountId: string, contact: Prisma.Sql, since: Prisma.Sql) => Prisma.sql`(
  EXISTS(SELECT 1 FROM orders p WHERE p.account_id=${accountId}::uuid AND p.contact_id=${contact}
    AND (p.paid_at >= ${since} OR (p.status = ${anyOf([...ATTRIBUTED_ORDER_STATUSES, 'payment_review'])} AND p.created_at >= ${since})
      OR (p.payment_method='cod' AND p.status IN ('new','confirmed','awaiting_payment') AND p.created_at >= ${since})))
  OR EXISTS(SELECT 1 FROM payment_links p WHERE p.account_id=${accountId}::uuid AND p.contact_id=${contact}
    AND (p.paid_at >= ${since} OR (p.status='partially_paid' AND p.updated_at >= ${since})
      OR EXISTS(SELECT 1 FROM payment_exceptions e WHERE e.account_id=p.account_id AND e.payment_link_id=p.id AND e.status='open' AND e.created_at >= ${since})))
  OR EXISTS(SELECT 1 FROM whatsapp_pay_requests p WHERE p.account_id=${accountId}::uuid AND p.contact_id=${contact}
    AND (p.paid_at >= ${since} OR (p.failure_code='payment_review' AND p.last_event_at >= ${since}))))`;

/** The payment group of recipient row `r` in its campaign, or NULL. Depends on the contact, not on which of its rows is read. */
function groupOf(accountId: string, broadcastId: string): Prisma.Sql {
  const contact = Prisma.sql`r.contact_id`;
  const ofCampaign = (row: Prisma.Sql) =>
    Prisma.sql`(SELECT w.broadcast_id FROM (${lastTouch(accountId, Prisma.sql`${row}.contact_id`, Prisma.sql`${row}.created_at`)}) w)=${broadcastId}::uuid`;
  const o = Prisma.sql`o`, l = Prisma.sql`l`;
  const unpaidItem = (failed: boolean) => Prisma.sql`(
    EXISTS(SELECT 1 FROM orders o WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contact} AND ${unpaidOrder(o)}
      ${failed ? Prisma.sql`AND EXISTS(SELECT 1 FROM payment_links f WHERE f.account_id=o.account_id AND f.order_id=o.id
        AND f.status IN ('created','expired') AND f.last_failed_at IS NOT NULL)` : Prisma.empty}
      AND ${ofCampaign(o)})
    OR EXISTS(SELECT 1 FROM payment_links l WHERE l.account_id=${accountId}::uuid AND l.contact_id=${contact}
      AND l.status IN ('created','expired') ${failed ? Prisma.sql`AND l.last_failed_at IS NOT NULL` : Prisma.empty}
      AND (l.order_id IS NULL OR EXISTS(SELECT 1 FROM orders lo WHERE lo.account_id=l.account_id AND lo.id=l.order_id AND ${unpaidOrder(Prisma.sql`lo`)}))
      AND NOT EXISTS(SELECT 1 FROM appointments a WHERE a.account_id=l.account_id AND a.id=l.appointment_id AND (a.payment_status='paid' OR a.status='cancelled'))
      AND ${ofCampaign(l)}))`;
  return Prisma.sql`(SELECT CASE
      WHEN EXISTS(SELECT 1 FROM orders o WHERE o.account_id=${accountId}::uuid AND o.contact_id=${contact}
        AND o.status = ${anyOf(ATTRIBUTED_ORDER_STATUSES)} AND ${ofCampaign(o)}) THEN 'paid'
      WHEN ${paidOrOrderedSince(accountId, contact, Prisma.sql`s.since`)} THEN NULL
      WHEN ${unpaidItem(true)} THEN 'payment_failed'
      WHEN ${unpaidItem(false)} THEN 'payment_pending'
      WHEN r.status = ${anyOf(OUTCOME_STATUSES.received)} THEN 'did_not_buy' END
    FROM (SELECT ${sentSince(accountId, contact, [broadcastId])} AS since) s)`;
}

/** Condition over `contacts c`: the contact is in this payment group of the campaign. Evaluated once per recipient, not per contact. */
export const inPaymentGroup = (accountId: string, broadcastId: string, group: PaymentGroup): Prisma.Sql =>
  Prisma.sql`EXISTS(SELECT 1 FROM broadcast_recipients r WHERE r.account_id=${accountId}::uuid AND r.contact_id=c.id
    AND r.broadcast_id=${broadcastId}::uuid AND ${groupOf(accountId, broadcastId)}=${group})`;

/**
 * JIT off for this transaction: the per-recipient subplans above trigger a compilation that costs more than the query
 * (2.2 of 3.4 seconds for 40,000 recipients; see analytics/calls.ts).
 */
export async function paymentGroupsJitOff(tx: TenantTransaction): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT set_config('jit', 'off', true)`);
}

/** How many contacts of the campaign are in each group. OFFSET 0 keeps the group from being worked out twice per recipient. */
export async function paymentGroupCounts(tx: TenantTransaction, accountId: string, broadcastId: string): Promise<Record<PaymentGroup, number>> {
  const rows = await tx.$queryRaw<{ g: PaymentGroup; n: number }[]>`
    SELECT g, count(DISTINCT contact_id)::int AS n FROM (
      SELECT r.contact_id, ${groupOf(accountId, broadcastId)} AS g FROM broadcast_recipients r
      WHERE r.account_id=${accountId}::uuid AND r.broadcast_id=${broadcastId}::uuid AND r.contact_id IS NOT NULL OFFSET 0) x
    WHERE g IS NOT NULL GROUP BY g`;
  const found = new Map(rows.map((row) => [row.g, row.n]));
  return Object.fromEntries(PAYMENT_GROUPS.map((group) => [group, found.get(group) ?? 0])) as Record<PaymentGroup, number>;
}

/**
 * A campaign to people who had not paid checks each of them again right before the send, because recipients are fixed when
 * the campaign is made. What it needs is frozen in broadcasts.audience_filter.skipIfPaidSince, so a later change to the
 * segment does not matter: the campaigns whose unpaid people it was made for. Null when the filter names no unpaid group.
 * With "any" and other conditions a person may be in the audience for another reason, so only payments and orders made
 * after this campaign was created count: an empty list.
 */
export function unpaidSources(filter: AudienceFilter): string[] | null {
  const sources = [...new Set(filter.conditions.flatMap((c) =>
    (c.field === 'campaign' && (UNPAID_GROUPS as readonly string[]).includes(c.op) ? [c.broadcastId] : [])))];
  if (!sources.length) return null;
  return filter.match === 'any' && filter.conditions.length > 1 ? [] : sources;
}

/** The frozen list of a stored audience_filter, or null when the campaign needs no check. */
export function storedUnpaidSources(audienceFilter: unknown): string[] | null {
  const stored = (audienceFilter as { skipIfPaidSince?: unknown } | null)?.skipIfPaidSince;
  return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : null;
}

/**
 * Whether this recipient paid (or ordered with cash on delivery) since the campaign they had not paid for (or, when that is gone, since this one was
 * created) and must be skipped. Never true once one of their send intents went out or may have: that send is replayed by
 * dispatchOnce, not repeated, and must keep its own result. The contact is read from the recipient row now, not when the
 * pass was planned: a merge in between moved the row and the payments to the kept contact.
 */
export async function alreadyPaid(tx: TenantTransaction, accountId: string,
  input: { recipientId: string; sources: readonly string[]; intentKeys: readonly string[] }): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ paid: boolean }[]>`
    SELECT ${paidOrOrderedSince(accountId, Prisma.sql`s.contact_id`, Prisma.sql`s.since`)} AND NOT EXISTS(SELECT 1 FROM outbound_intents i
      WHERE i.account_id=${accountId}::uuid AND i.idempotency_key = ANY(${input.intentKeys.map((key) => `${accountId}:${key}`)}::text[]) AND i.status<>'failed') AS paid
    FROM (SELECT r.contact_id, LEAST(b.created_at, ${sentSince(accountId, Prisma.sql`r.contact_id`, input.sources)}) AS since
      FROM broadcast_recipients r JOIN broadcasts b ON b.account_id=r.account_id AND b.id=r.broadcast_id
      WHERE r.account_id=${accountId}::uuid AND r.id=${input.recipientId}::uuid) s`;
  return row?.paid === true;
}
