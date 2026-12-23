/**
 * v3.1-f: the rules of the follow-up of an unanswered cash-on-delivery question: the switch, the limits, the order tags, when its
 * two jobs are queued, and when an order may be cancelled automatically. A leaf: the question's own code, the jobs, the store
 * write-back and the settings card all import it (client-safe: the transaction is a type only).
 *
 * COD_FOLLOWUP_ENABLED, exactly `true` on web and worker, read at run time; each workspace also turns it on (cod_followup_settings).
 */
import type { TenantTransaction } from '@/lib/db/tenant';
import { isStoreOrderSource } from './store-order';

export const codFollowupEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.COD_FOLLOWUP_ENABLED === 'true';

/** Minutes. reminder: from the question to the reminder; final: from the reminder to the last step. */
export const COD_FOLLOWUP_LIMITS = { reminderMin: 15, reminderMax: 2880, finalMin: 30, finalMax: 4320, reminderDefault: 120, finalDefault: 720 } as const;

export const COD_FOLLOWUP_JOB = 'commerce.cod_followup';
export const STORE_COD_CANCEL_JOB = 'commerce.store_cod_cancel';
export type CodFollowupStep = 'reminder' | 'final';

export const codConfirmIntentKey = (orderId: string) => `order:${orderId}:cod_confirm`;
export const codReminderIntentKey = (orderId: string) => `order:${orderId}:cod_reminder`;
export const codLateReplyIntentKey = (orderId: string) => `order:${orderId}:cod_late_reply`;

// ---------------------------------------------------------------------------
// Tags

/** An order has at most one of these at a time. */
export const COD_TAGS = ['cod_confirmed', 'cod_cancelled', 'cod_unconfirmed'] as const;
export type CodTag = (typeof COD_TAGS)[number];

/** Staff put cod_confirmed on an order whose question is still open: the customer confirmed another way (by phone), so nothing more happens. */
export const staffConfirmedCod = (order: { cod_confirmation: string | null; tags: string[] }): boolean =>
  order.cod_confirmation === 'pending' && order.tags.includes('cod_confirmed' satisfies CodTag);

/** Sets the order's one cod_* tag and keeps the staff's own tags in order. Nothing when they already fill the 10 places. */
export async function setCodTagTx(tx: TenantTransaction, accountId: string, orderId: string, tag: CodTag): Promise<void> {
  const ours = [...COD_TAGS] as string[];
  await tx.$executeRaw`UPDATE orders o SET tags=array_append(k.others,${tag}::text)
    FROM (SELECT x.id, ARRAY(SELECT u.t FROM unnest(x.tags) WITH ORDINALITY u(t,i) WHERE u.t <> ALL(${ours}::text[]) ORDER BY u.i) AS others
      FROM orders x WHERE x.account_id=${accountId}::uuid AND x.id=${orderId}::uuid) k
    WHERE o.account_id=${accountId}::uuid AND o.id=k.id AND cardinality(k.others) < 10`;
}

// ---------------------------------------------------------------------------
// Settings and jobs

export interface CodFollowupSettings { enabled: boolean; reminderGapMinutes: number; finalGapMinutes: number; autoCancel: boolean }

/** What the workspace saved, or null when nothing was (off). */
export async function codFollowupSettingsTx(tx: TenantTransaction, accountId: string): Promise<CodFollowupSettings | null> {
  const [row] = await tx.$queryRaw<CodFollowupSettings[]>`SELECT enabled, reminder_gap_minutes AS "reminderGapMinutes",
    final_gap_minutes AS "finalGapMinutes", auto_cancel AS "autoCancel" FROM cod_followup_settings WHERE account_id=${accountId}::uuid`;
  return row ?? null;
}

/** The deployment's switch and the workspace's own setting are both on. */
export async function codFollowupActiveTx(tx: TenantTransaction, accountId: string): Promise<boolean> {
  return codFollowupEnabled() && (await codFollowupSettingsTx(tx, accountId))?.enabled === true;
}

export const minutesAfter = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000);

const queueStep = (tx: TenantTransaction, accountId: string, orderId: string, step: CodFollowupStep, key: string, runAt: Date) =>
  tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${COD_FOLLOWUP_JOB},${accountId}::uuid,${JSON.stringify({ orderId, step })}::jsonb,${key},${runAt})
    ON CONFLICT(dedupe_key) DO NOTHING`;

/** Queues the one reminder, in the transaction that records the question as sent. Nothing unless the follow-up is on. */
export async function queueCodReminderTx(tx: TenantTransaction, accountId: string, orderId: string, now: Date): Promise<void> {
  if (!codFollowupEnabled()) return;
  const settings = await codFollowupSettingsTx(tx, accountId);
  if (!settings?.enabled) return;
  await queueStep(tx, accountId, orderId, 'reminder', `cod_followup:${orderId}:reminder`, minutesAfter(now, settings.reminderGapMinutes));
}

const QUESTION_KEY = /^order:([0-9a-f-]{36}):cod_confirm$/i;

/** An admin said an unclear question did go out (needs-review/review.ts): its reminder is queued as if it was recorded as sent now. */
export async function queueConfirmedCodQuestionTx(tx: TenantTransaction, accountId: string, intentKey: string): Promise<void> {
  const orderId = QUESTION_KEY.exec(intentKey)?.[1];
  if (orderId) await queueCodReminderTx(tx, accountId, orderId, new Date());
}

export interface CodQuestion {
  /** The start of the send, not its record, which is written a little later. */
  askedAt: Date;
  /** A WooCommerce order on hold that its shop released (Processing) since the question: the shop confirmed it there. */
  storeConfirmed: boolean;
}

/** The question of an order, or null when it did not go out. Sent: recorded so, or an admin marked its unclear send as sent. */
export async function codQuestionTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<CodQuestion | null> {
  const [row] = await tx.$queryRaw<CodQuestion[]>`
    WITH q AS (SELECT o.source, LEAST(m.created_at, i.created_at) AS asked FROM orders o
      LEFT JOIN order_messages m ON m.account_id=o.account_id AND m.order_id=o.id AND m.kind='cod_confirm'
      LEFT JOIN outbound_intents i ON i.account_id=o.account_id AND i.idempotency_key=${`${accountId}:${codConfirmIntentKey(orderId)}`}
      WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid AND (m.status='sent' OR i.status='accepted'))
    SELECT q.asked AS "askedAt", q.source='woocommerce' AND EXISTS (SELECT 1 FROM order_events e
      WHERE e.account_id=${accountId}::uuid AND e.order_id=${orderId}::uuid AND e.kind='status_changed'
        AND e.from_status='awaiting_payment' AND e.to_status='confirmed' AND e.created_at > q.asked) AS "storeConfirmed" FROM q`;
  return row ?? null;
}

/** Queues the last step. `suffix`: a later run of it, when the reminder went out later than planned. */
export async function queueCodFinalTx(tx: TenantTransaction, accountId: string, orderId: string, runAt: Date, suffix?: string): Promise<void> {
  await queueStep(tx, accountId, orderId, 'final', `cod_followup:${orderId}:final${suffix ? `:${suffix}` : ''}`, runAt);
}

// ---------------------------------------------------------------------------
// The automatic cancel

export type CodCancelRoute = 'own' | 'woocommerce' | 'tag_only';

/** Who can cancel the order: we do, its WooCommerce store does, or nobody automatically (Shopify and any later store). */
export const codCancelRoute = (source: string): CodCancelRoute =>
  (source === 'woocommerce' ? 'woocommerce' : isStoreOrderSource(source) ? 'tag_only' : 'own');

export interface CodAutoCancelFacts {
  autoCancel: boolean;
  route: CodCancelRoute;
  questionSent: boolean;
  reminderSent: boolean;
  /** The customer wrote anything in any of their chats since the question. */
  customerReplied: boolean;
  orderOpen: boolean;
  /** Any money taken or given back. */
  paid: boolean;
  shipmentLive: boolean;
  prepaidOfferOpen: boolean;
  /** A team member wrote to the customer or changed the order since the question: the order is theirs to decide. */
  staffHandled: boolean;
}

export type CodCancelRefusal = 'auto_cancel_off' | 'tag_only_source' | 'question_not_sent' | 'reminder_not_sent' | 'customer_replied'
  | 'order_not_open' | 'paid' | 'shipment_live' | 'prepaid_offer_open' | 'staff_handled';

/** Why an unanswered order is only tagged, or null: every condition holds and it may be cancelled. */
export function codAutoCancelRefusal(facts: CodAutoCancelFacts): CodCancelRefusal | null {
  if (!facts.autoCancel) return 'auto_cancel_off';
  if (facts.route === 'tag_only') return 'tag_only_source';
  if (!facts.questionSent) return 'question_not_sent';
  if (!facts.reminderSent) return 'reminder_not_sent';
  if (facts.customerReplied) return 'customer_replied';
  if (!facts.orderOpen) return 'order_not_open';
  if (facts.paid) return 'paid';
  if (facts.shipmentLive) return 'shipment_live';
  if (facts.prepaidOfferOpen) return 'prepaid_offer_open';
  if (facts.staffHandled) return 'staff_handled';
  return null;
}
