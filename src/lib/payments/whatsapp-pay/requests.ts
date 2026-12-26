/**
 * WhatsApp Pay requests: an order_details ("Review and pay") message sent in
 * a WhatsApp conversation, paid through the tenant's Razorpay gateway.
 *
 * Durability rules (same as payment links):
 *  - The request row (unique reference) is claimed BEFORE Meta is called, so
 *    the same client request id can never send two bubbles.
 *  - The send runs through dispatchOnce (outbound intent): a send whose outcome
 *    is unknown leaves the row 'unknown' and is never re-sent automatically.
 *  - Only the worker role changes a row after the claim (sent, rejected,
 *    unknown here; paid and the rest from v2.1-b's verified settlement). The
 *    app role cannot UPDATE whatsapp_pay_requests at all.
 *  - A request made by a flow, booking or shop order (v2.1-c, system.ts) is
 *    claimed by the worker under its own reference, bound to its subject, and
 *    an order or appointment never holds two live payment instruments (links.ts
 *    assertNoLiveLink is the other half of that rule, under the same row lock).
 *  - Logs carry the request id and a code only: no customer text, phone or token.
 */

import { cartGoesToStoreSql } from '@/lib/commerce/cart-to-store';
import { isManagedInStore } from '@/lib/commerce/store-order';
import { getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { conversationVisibleSql } from '@/lib/inbox/inbox-scope';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import type { SendResult } from '@/lib/payments/http';
import { LIVE_LINK_STATUSES } from '@/lib/payments/links';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { agentSenderId } from '@/lib/whatsapp/agent-attribution';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError, sendOrderDetailsMessage, type MetaSendResult } from '@/lib/whatsapp/meta-api';
import { isRecipientNotAllowedError, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { decidePayInChat, loadPayInChatFacts, type PayConfigRow, type PaySendTarget } from './eligibility';
import { whatsappPayEnabled } from './enabled';
import { WhatsAppPayError } from './errors';
import {
  bubblePayload, buildOrderDetailsInteractive, fromStoredItems, normalizeBody, normalizeOrder, requestReference,
  toStoredItems, validateExpiry, WA_PAY_REFERENCE, type PayBubbleStatus, type WaPayBeneficiary, type WaPayItem,
} from './payload';

/** A claimed row older than this is treated as interrupted (the Meta call times out at 15 s). */
export const STALE_CLAIMED_MS = 2 * 60_000;

export const WA_PAY_REQUEST_STATUSES = ['claimed', 'sent', 'paid', 'failed', 'cancelled', 'expired', 'rejected', 'unknown'] as const;
export type WaPayRequestStatus = (typeof WA_PAY_REQUEST_STATUSES)[number];

/** Statuses of a request that may still take the customer's money (until expires_at); links.ts assertNoLiveLink uses the same list. */
export const LIVE_PAY_REQUEST_STATUSES = ['claimed', 'sent', 'unknown'] as const;

export interface WaPayRequestRow {
  id: string;
  account_id: string;
  reference_id: string;
  whatsapp_config_id: string | null;
  configuration_name: string;
  goods_type: 'digital-goods' | 'physical-goods';
  currency: string;
  amount_minor: bigint | number;
  subtotal_minor: bigint | number;
  tax_minor: bigint | number;
  shipping_minor: bigint | number;
  discount_minor: bigint | number;
  items: unknown;
  body_text: string;
  beneficiary: WaPayBeneficiary | null;
  contact_id: string | null;
  conversation_id: string | null;
  order_id: string | null;
  appointment_id: string | null;
  flow_run_id: string | null;
  node_key: string | null;
  status: string;
  failure_code: string | null;
  wa_message_id: string | null;
  sent_at: Date | null;
  paid_at: Date | null;
  expires_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

/** One request as members (agent and above) may see it. No provider ids or secrets. */
export interface WaPayRequestView {
  id: string;
  reference_id: string;
  status: WaPayRequestStatus;
  failure_code: string | null;
  currency: 'INR';
  amount_minor: number;
  subtotal_minor: number;
  tax_minor: number;
  shipping_minor: number;
  discount_minor: number;
  items: Array<{ name: string; amount_minor: number; quantity: number }>;
  goods_type: 'digital-goods' | 'physical-goods';
  conversation_id: string | null;
  contact_id: string | null;
  order_id: string | null;
  appointment_id: string | null;
  /** Who asked: an agent from the inbox, or a flow step, shop order or booking. */
  origin: 'agent' | 'flow' | 'order' | 'booking';
  sent_at: string | null;
  paid_at: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

export function toView(row: WaPayRequestRow): WaPayRequestView {
  return {
    id: row.id,
    reference_id: row.reference_id,
    status: row.status as WaPayRequestStatus,
    failure_code: row.failure_code,
    currency: 'INR',
    amount_minor: Number(row.amount_minor),
    subtotal_minor: Number(row.subtotal_minor),
    tax_minor: Number(row.tax_minor),
    shipping_minor: Number(row.shipping_minor),
    discount_minor: Number(row.discount_minor),
    items: fromStoredItems(row.items).map((item) => ({ name: item.name, amount_minor: item.amountMinor, quantity: item.quantity })),
    goods_type: row.goods_type,
    conversation_id: row.conversation_id,
    contact_id: row.contact_id,
    order_id: row.order_id,
    appointment_id: row.appointment_id,
    origin: row.flow_run_id ? 'flow' : row.appointment_id ? 'booking' : row.order_id ? 'order' : 'agent',
    sent_at: iso(row.sent_at),
    paid_at: iso(row.paid_at),
    expires_at: iso(row.expires_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  };
}

const ROW_COLUMNS = `id,account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,
  tax_minor,shipping_minor,discount_minor,items,body_text,beneficiary,contact_id,conversation_id,order_id,appointment_id,flow_run_id,node_key,
  status,failure_code,wa_message_id,sent_at,paid_at,expires_at,created_by,created_at,updated_at`;

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

export async function selectPayRequestByReference(tx: TenantTransaction, accountId: string, referenceId: string): Promise<WaPayRequestRow | null> {
  const rows = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
    `SELECT ${ROW_COLUMNS} FROM whatsapp_pay_requests WHERE account_id=$1::uuid AND reference_id=$2`, accountId, referenceId);
  return rows[0] ?? null;
}

export async function selectPayRequestById(tx: TenantTransaction, accountId: string, id: string): Promise<WaPayRequestRow | null> {
  const rows = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
    `SELECT ${ROW_COLUMNS} FROM whatsapp_pay_requests WHERE account_id=$1::uuid AND id=$2::uuid`, accountId, id);
  return rows[0] ?? null;
}

/** The settlement columns, read only by the worker (never part of WaPayRequestView). */
export interface WaPayMoneyRow extends WaPayRequestRow {
  provider_key_id: string | null;
  provider_payment_id: string | null;
  provider_order_id: string | null;
  order_status: string | null;
  last_event_at: Date | null;
  reconcile_checked_at: Date | null;
}

const MONEY_COLUMNS = `${ROW_COLUMNS},provider_key_id,provider_payment_id,provider_order_id,order_status,last_event_at,reconcile_checked_at`;

/** A request with its settlement columns (worker transaction); `lock` takes it FOR UPDATE. */
export async function selectPayMoneyRow(tx: TenantTransaction, accountId: string, where: { id?: string; referenceId?: string }, lock = false): Promise<WaPayMoneyRow | null> {
  if (!where.id && !where.referenceId) return null;
  const rows = await tx.$queryRawUnsafe<WaPayMoneyRow[]>(
    `SELECT ${MONEY_COLUMNS} FROM whatsapp_pay_requests WHERE account_id=$1::uuid AND ${where.id ? 'id=$2::uuid' : 'reference_id=$2'}${lock ? ' FOR UPDATE' : ''}`,
    accountId, where.id ?? where.referenceId);
  return rows[0] ?? null;
}

/**
 * One request as the caller's own role may see it, or null: RLS tenant_read for
 * the workspace, plus the conversation's agent visibility and per-channel team
 * access (the same predicate as creating one), so a member limited away from
 * the conversation can neither read nor act on its request.
 */
export async function getPayRequestView(tx: TenantTransaction, accountId: string, id: string): Promise<WaPayRequestView | null> {
  const rows = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
    `SELECT ${ROW_COLUMNS.split(',').map((c) => `w.${c.trim()}`).join(',')} FROM whatsapp_pay_requests w
     WHERE w.account_id=$1::uuid AND w.id=$2::uuid
       AND (w.conversation_id IS NULL OR EXISTS (SELECT 1 FROM conversations c
         WHERE c.account_id=w.account_id AND c.id=w.conversation_id AND ${conversationVisibleSql('c')}))`, accountId, id);
  return rows[0] ? toView(rows[0]) : null;
}

/** A page cursor: the last row's created_at (UTC, microseconds) and id. */
export const PAY_REQUEST_CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z\|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface ListPayRequestsFilter {
  status?: WaPayRequestStatus;
  /** The previous page's nextBefore (PAY_REQUEST_CURSOR). */
  before?: string;
  limit?: number;
}

/**
 * Newest first, as the caller's own role may see them (the same conversation
 * visibility as getPayRequestView). `nextBefore` is set while older rows remain.
 */
export async function listPayRequests(tx: TenantTransaction, accountId: string, filter: ListPayRequestsFilter = {}): Promise<{ requests: WaPayRequestView[]; nextBefore: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 100);
  const [beforeAt, beforeId] = filter.before?.split('|') ?? [null, null];
  const rows = await tx.$queryRawUnsafe<(WaPayRequestRow & { cursor_at: string })[]>(
    `SELECT ${ROW_COLUMNS.split(',').map((c) => `w.${c.trim()}`).join(',')},
       to_char(w.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at FROM whatsapp_pay_requests w
     WHERE w.account_id=$1::uuid AND ($2::text IS NULL OR w.status=$2::text) AND ($3::text IS NULL OR (w.created_at,w.id)<($3::text::timestamptz,$4::uuid))
       AND (w.conversation_id IS NULL OR EXISTS (SELECT 1 FROM conversations c
         WHERE c.account_id=w.account_id AND c.id=w.conversation_id AND ${conversationVisibleSql('c')}))
     ORDER BY w.created_at DESC, w.id DESC LIMIT $5`, accountId, filter.status ?? null, beforeAt, beforeId, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { requests: page.map(toView), nextBefore: rows.length > limit ? `${last.cursor_at}|${last.id}` : null };
}

/** The job that cancels one sent request whose order or booking has closed (system.ts handlePayCancelJob). */
export const PAY_CANCEL_JOB = 'payments.whatsapp_pay_cancel';

/** Queues a cancel for the subject's sent requests, in the transaction that closes it (the counterpart of payments.cancel_link). */
export async function queueCancelLivePayRequestsTx(tx: TenantTransaction, accountId: string, subject: { orderId: string } | { appointmentId: string }): Promise<void> {
  const orderId = 'orderId' in subject ? subject.orderId : null;
  const appointmentId = 'appointmentId' in subject ? subject.appointmentId : null;
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
    SELECT ${PAY_CANCEL_JOB}, w.account_id, jsonb_build_object('requestId', w.id::text), 'wapay-cancel:' || w.id::text
    FROM whatsapp_pay_requests w WHERE w.account_id=${accountId}::uuid AND w.status='sent'
      AND (w.order_id=${orderId}::uuid OR w.appointment_id=${appointmentId}::uuid)
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

/**
 * Queues the flow step waiting on a request that just became paid, cancelled or
 * expired, in the transaction that stores it: the caller resumes the flow itself
 * right after, and this job (idempotent, a minute later) covers a process that
 * stopped in between. Call it after the status update.
 */
export async function queuePayRequestResumeTx(tx: TenantTransaction, accountId: string, requestId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    SELECT 'payments.whatsapp_pay_event', w.account_id, jsonb_build_object('referenceId', w.reference_id, 'hint', 'other'),
      'wapay-resume:' || w.id::text || ':' || w.status, now() + interval '1 minute'
    FROM whatsapp_pay_requests w WHERE w.account_id=${accountId}::uuid AND w.id=${requestId}::uuid AND w.flow_run_id IS NOT NULL
    ON CONFLICT (dedupe_key) DO NOTHING`;
}

interface PayRequestContent {
  accountId: string;
  conversationId: string;
  amountMinor?: number | null;
  items?: WaPayItem[] | null;
  taxMinor?: number | null;
  shippingMinor?: number | null;
  discountMinor?: number | null;
  description?: string | null;
  message: string;
  expireBy?: Date | null;
  beneficiary?: WaPayBeneficiary | null;
}

/** A member sent it from the inbox (refused while a platform admin blocks manual replies). */
export interface ManualPayRequestInput extends PayRequestContent {
  manual: true;
  userId: string;
  role: NonNullable<TenantContext['role']>;
  clientRequestId: string;
}

/** A flow step, booking or shop order asks for it, as the worker. Only system.ts requestPayInChat builds this. */
export interface SystemPayRequestInput extends PayRequestContent {
  manual: false;
  system: {
    /** 'wp_' + 32 characters, one per step, hold or checkout attempt: a replay finds the same row. */
    referenceId: string;
    orderId?: string | null;
    appointmentId?: string | null;
    flowRunId?: string | null;
    nodeKey?: string | null;
  };
}

export type CreatePayRequestInput = ManualPayRequestInput | SystemPayRequestInput;

export interface CreatePayRequestResult {
  request: WaPayRequestView;
  outcome: 'created' | 'existing';
  send: SendResult;
}

const sendResultOf = (status: string): SendResult => {
  const t = getT('Validation.payments');
  if (status === 'rejected') return { status: 'rejected', error: t('sendRejected') };
  if (status === 'claimed' || status === 'unknown') return { status: 'uncertain', error: t('sendUncertain') };
  // sent, or anything after it (paid, failed, cancelled, expired): the bubble went out.
  return { status: 'sent', message_id: null };
};

interface ClaimedSubject { contact_id: string | null; cod: boolean; source?: string; finished_at?: Date | null; paid_at?: Date | null; to_store?: boolean }

/**
 * The order or appointment a system request pays for: it must be this
 * workspace's and the conversation's own customer's, and hold no other live
 * payment instrument. Its row is locked, so a link and a request created at the
 * same moment cannot both pass.
 */
async function claimSubject(tx: TenantTransaction, accountId: string, system: SystemPayRequestInput['system'], contactId: string): Promise<void> {
  const orderId = system.orderId ?? null;
  const appointmentId = system.appointmentId ?? null;
  if (orderId && appointmentId) throw new WhatsAppPayError('invalid_request');
  if (!orderId && !appointmentId) return;
  const [subject] = orderId
    ? await tx.$queryRaw<ClaimedSubject[]>`SELECT o.contact_id::text AS contact_id,o.source,o.finished_at,o.paid_at,
          (o.payment_method='cod' AND o.paid_at IS NULL) AS cod, ${cartGoesToStoreSql()} AS to_store
        FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${orderId}::uuid FOR UPDATE`
    : await tx.$queryRaw<ClaimedSubject[]>`SELECT contact_id::text AS contact_id,false AS cod
        FROM appointments WHERE account_id=${accountId}::uuid AND id=${appointmentId}::uuid FOR UPDATE`;
  if (!subject || subject.contact_id !== contactId) throw new WhatsAppPayError('conversation_not_found');
  if (isManagedInStore(subject)) throw new WhatsAppPayError('external_readonly');
  if (subject.to_store) throw new WhatsAppPayError('shopify_cart');
  if (subject.cod) throw new WhatsAppPayError('instrument_exists');
  const live = await tx.$queryRaw<{ one: number }[]>`
    SELECT 1 AS one FROM payment_links WHERE account_id=${accountId}::uuid AND (order_id=${orderId}::uuid OR appointment_id=${appointmentId}::uuid)
      AND status = ANY(${[...LIVE_LINK_STATUSES]}::text[])
    UNION ALL
    SELECT 1 AS one FROM whatsapp_pay_requests WHERE account_id=${accountId}::uuid AND (order_id=${orderId}::uuid OR appointment_id=${appointmentId}::uuid)
      AND reference_id<>${system.referenceId} AND status = ANY(${[...LIVE_PAY_REQUEST_STATUSES]}::text[]) AND (expires_at IS NULL OR expires_at>now())
    LIMIT 1`;
  if (live[0]) throw new WhatsAppPayError('instrument_exists');
}

/**
 * Claims a request and sends its order_details bubble into the conversation.
 * Refusals before anything is written throw WhatsAppPayError; the send's own
 * outcome is reported in `send` (sent / rejected / uncertain), never thrown.
 */
export async function createWhatsAppPayRequest(input: CreatePayRequestInput): Promise<CreatePayRequestResult> {
  if (!whatsappPayEnabled()) throw new WhatsAppPayError('disabled');
  const tv = getT('Validation.payments');
  const { items, totals } = normalizeOrder({
    amountMinor: input.amountMinor, items: input.items, taxMinor: input.taxMinor, shippingMinor: input.shippingMinor,
    discountMinor: input.discountMinor, description: input.description, defaultItemName: tv('wp_default_item'),
  });
  const body = normalizeBody(input.message);
  validateExpiry(input.expireBy);
  const system = input.manual ? null : input.system;
  const userId = input.manual ? input.userId : null;
  const referenceId = input.manual ? requestReference(input.accountId, input.userId, input.clientRequestId) : input.system.referenceId;
  if (!WA_PAY_REFERENCE.test(referenceId)) throw new WhatsAppPayError('invalid_request');
  const context: TenantContext = input.manual ? { accountId: input.accountId, userId: input.userId, role: input.role } : { accountId: input.accountId, role: 'owner' };

  const claimed = await withTenant(context, async (tx) => {
    const block = input.manual ? await manualReplyBlockIn(tx, input.accountId) : null;
    if (block) throw new WhatsAppPayError(block === 'demo' ? 'demo_workspace' : 'workspace_manual_blocked');
    const loaded = await loadPayInChatFacts(tx, input.accountId, input.conversationId);
    if (!loaded) throw new WhatsAppPayError('conversation_not_found');
    const existing = await selectPayRequestByReference(tx, input.accountId, referenceId);
    if (existing) {
      // A system reference stands for one amount: the same step or attempt never asks for two.
      if (system && Number(existing.amount_minor) !== totals.amountMinor) throw new WhatsAppPayError('reference_conflict');
      return { row: existing, created: false, redrive: redriveOf(existing, input.conversationId, loaded) };
    }
    const decision = decidePayInChat({ ...loaded.facts, currency: 'INR', amountMinor: totals.amountMinor, hasBeneficiary: Boolean(input.beneficiary) });
    if (decision.mode === 'link') throw new WhatsAppPayError(decision.reason);
    const send = loaded.send!;
    const config = loaded.config!;
    if (system) await claimSubject(tx, input.accountId, system, send.contactId);
    const inserted = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
      `INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,
        subtotal_minor,tax_minor,shipping_minor,discount_minor,items,body_text,beneficiary,contact_id,conversation_id,status,expires_at,created_by,
        order_id,appointment_id,flow_run_id,node_key)
       VALUES($1::uuid,$2,$3::uuid,$4,$5,'INR',$6,$7,$8,$9,$10,$11::jsonb,$12,$17::jsonb,$13::uuid,$14::uuid,'claimed',$15::timestamptz,$16::uuid,
        $18::uuid,$19::uuid,$20::uuid,$21)
       ON CONFLICT (reference_id) DO NOTHING RETURNING ${ROW_COLUMNS}`,
      input.accountId, referenceId, send.configId, config.configuration_name, config.goods_type, totals.amountMinor,
      totals.subtotalMinor, totals.taxMinor, totals.shippingMinor, totals.discountMinor, JSON.stringify(toStoredItems(items)), body,
      send.contactId, input.conversationId, input.expireBy ?? null, userId, input.beneficiary ? JSON.stringify(input.beneficiary) : null,
      system?.orderId ?? null, system?.appointmentId ?? null, system?.flowRunId ?? null, system?.nodeKey ?? null);
    if (inserted[0]) return { row: inserted[0], created: true, redrive: { kind: 'go' as const, send, config } };
    const raced = await selectPayRequestByReference(tx, input.accountId, referenceId);
    if (!raced) throw new WhatsAppPayError('reference_conflict');
    // Another attempt claimed it a moment ago and is sending it now.
    return { row: raced, created: false, redrive: { kind: 'stored' as const } };
  }, input.manual ? getPrisma() : getWorkerPrisma());

  const outcome = claimed.created ? 'created' as const : 'existing' as const;
  let row = claimed.row;
  const redrive: Redrive = claimed.redrive;
  // Not claimed, claimed and fresh (another attempt is sending it right now), or replayed for another conversation: the stored outcome.
  if (redrive.kind === 'stored') return { request: toView(row), outcome, send: sendResultOf(row.status) };
  // Claimed, stale and no longer sendable as claimed: never call Meta. Settle from the earlier attempt's intent.
  if (redrive.kind === 'blocked') return settleWithoutSending(input.accountId, userId, row, outcome);
  // Claimed and stale but still eligible: an attempt was interrupted. dispatchOnce returns its stored accepted
  // result, or refuses (uncertain) when the earlier call's outcome is unknown: Meta is never called twice.
  const { send, config } = redrive;

  const interactive = buildOrderDetailsInteractive({
    referenceId: row.reference_id,
    bodyText: row.body_text,
    goodsType: row.goods_type,
    configurationName: row.configuration_name,
    items: fromStoredItems(row.items),
    totals: {
      subtotalMinor: Number(row.subtotal_minor), taxMinor: Number(row.tax_minor), shippingMinor: Number(row.shipping_minor),
      discountMinor: Number(row.discount_minor), amountMinor: Number(row.amount_minor),
    },
    expiresAt: row.expires_at ? new Date(row.expires_at) : null,
    expiryDescription: tv('wp_expiry_description'),
    importer: { name: config.importer_name, address: config.importer_address, countryOfOrigin: config.country_of_origin },
    beneficiary: row.beneficiary ?? null,
  });

  let sent: MetaSendResult;
  try {
    sent = await dispatchOnce(input.accountId, `whatsapp-pay:${row.id}:send`, () => sendToVariants(send, (to, accessToken) =>
      sendOrderDetailsMessage({ phoneNumberId: send.phoneNumberId, accessToken, to, interactive })));
  } catch (error) {
    if (error instanceof MetaApiError && error.httpStatus >= 400 && error.httpStatus < 500) {
      const code = `meta_${error.code ?? error.httpStatus}`;
      row = (await markFailedSend(input.accountId, row.id, 'rejected', code)) ?? row;
      console.warn('[whatsapp-pay] send rejected', { request: row.id, code });
      return { request: toView(row), outcome, send: sendResultOf('rejected') };
    }
    row = (await markFailedSend(input.accountId, row.id, 'unknown', null)) ?? row;
    console.warn('[whatsapp-pay] send outcome unknown', { request: row.id, code: error instanceof UncertainDispatchError ? 'uncertain' : 'error' });
    return { request: toView(row), outcome, send: sendResultOf('unknown') };
  }

  return finalizeOrUncertain(input.accountId, userId, row, sent.messageId, outcome);
}

type Redrive =
  | { kind: 'stored' }
  | { kind: 'blocked' }
  | { kind: 'go'; send: PaySendTarget; config: PayConfigRow };

/**
 * What a replay of an existing request may do. Only a stale claim is re-driven, and only when it can
 * still be sent exactly as claimed: same conversation, same number and configuration, and pay in
 * chat still allowed (contact not blocked, window open, configuration active, Razorpay connected).
 */
function redriveOf(row: WaPayRequestRow, conversationId: string, loaded: NonNullable<Awaited<ReturnType<typeof loadPayInChatFacts>>>): Redrive {
  const stale = row.status === 'claimed' && Date.now() - new Date(row.updated_at).getTime() > STALE_CLAIMED_MS;
  // A replayed id with another conversation never sends: the bubble belongs to the claimed thread.
  if (!stale || row.conversation_id !== conversationId) return { kind: 'stored' };
  const decision = decidePayInChat({ ...loaded.facts, currency: 'INR', amountMinor: Number(row.amount_minor), hasBeneficiary: row.beneficiary != null });
  const { send, config } = loaded;
  if (decision.mode === 'link' || !send || !config || send.configId !== row.whatsapp_config_id
    || config.configuration_name !== row.configuration_name || config.goods_type !== row.goods_type) return { kind: 'blocked' };
  return { kind: 'go', send, config };
}

/** The earlier attempt's accepted Meta result for this request, if Meta accepted it. */
async function acceptedSend(accountId: string, id: string): Promise<MetaSendResult | null> {
  const key = `${accountId}:whatsapp-pay:${id}:send`;
  const rows = await worker(accountId, (tx) => tx.$queryRaw<{ status: string; result: MetaSendResult | null }[]>`
    SELECT status,result FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${key}`);
  return rows[0]?.status === 'accepted' && rows[0].result?.messageId ? rows[0].result : null;
}

/** A stale claim that may not be sent now: finalize it if Meta already accepted it, otherwise leave it for review. */
async function settleWithoutSending(accountId: string, userId: string | null, row: WaPayRequestRow, outcome: CreatePayRequestResult['outcome']): Promise<CreatePayRequestResult> {
  const accepted = await acceptedSend(accountId, row.id);
  if (accepted) return finalizeOrUncertain(accountId, userId, row, accepted.messageId, outcome);
  const updated = (await markFailedSend(accountId, row.id, 'unknown', null)) ?? row;
  console.warn('[whatsapp-pay] stale claim not re-sent', { request: row.id, code: 'not_eligible' });
  return { request: toView(updated), outcome, send: sendResultOf(updated.status) };
}

/**
 * Meta accepted the bubble: store it. If that fails the row stays claimed and the answer is
 * uncertain (never "failed"), so nobody sends a second bubble; a later replay of the same id
 * finalizes it from the accepted intent without calling Meta.
 */
async function finalizeOrUncertain(accountId: string, userId: string | null, row: WaPayRequestRow, wamid: string, outcome: CreatePayRequestResult['outcome']): Promise<CreatePayRequestResult> {
  try {
    const finalized = await finalizeSent(accountId, userId, row, wamid);
    return { request: toView(finalized.row), outcome, send: { status: 'sent', message_id: finalized.messageId } };
  } catch {
    console.warn('[whatsapp-pay] finalize failed', { request: row.id, code: 'finalize_failed' });
    return { request: toView(row), outcome, send: sendResultOf('claimed') };
  }
}

/** One send to the conversation's address, trying each phone variant Meta may hold the contact under. */
export async function sendToVariants(send: Pick<PaySendTarget, 'target' | 'accessTokenEnc'>,
  sendTo: (to: string, accessToken: string) => Promise<MetaSendResult>): Promise<MetaSendResult> {
  const accessToken = decrypt(send.accessTokenEnc);
  const variants = send.target.isPhone ? phoneVariants(send.target.target) : [send.target.target];
  let lastError: unknown = null;
  for (const to of variants) {
    try {
      return await sendTo(to, accessToken);
    } catch (error) {
      if (!isRecipientNotAllowedError(error instanceof Error ? error.message : String(error))) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

async function markFailedSend(accountId: string, id: string, status: 'rejected' | 'unknown', code: string | null): Promise<WaPayRequestRow | null> {
  // A definite refusal also corrects a row a racing replay already marked unknown; unknown only replaces claimed.
  const from = status === 'rejected' ? ['claimed', 'unknown'] : ['claimed'];
  return worker(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET status=${status},failure_code=${code}
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status=ANY(${from}::text[])`;
    return selectPayRequestById(tx, accountId, id);
  });
}

/** One worker transaction: the row becomes 'sent', the bubble is stored in the thread and, for an agent's send only, the bot pauses. */
async function finalizeSent(accountId: string, userId: string | null, row: WaPayRequestRow, wamid: string): Promise<{ row: WaPayRequestRow; messageId: string | null }> {
  return worker(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET status='sent',wa_message_id=${wamid},sent_at=NOW(),failure_code=NULL
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status IN ('claimed','unknown')`;
    let messageId: string | null = null;
    const sender = userId ? 'agent' as const : 'bot' as const;
    if (row.conversation_id) {
      const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,
          content_text,interactive_payload,message_id,status)
        VALUES(${accountId}::uuid,${row.conversation_id}::uuid,${sender},${agentSenderId(sender, userId)}::uuid,'interactive',
          ${row.body_text},${JSON.stringify(bubblePayload(row))}::jsonb,${wamid},'sent')
        ON CONFLICT(conversation_id,message_id) DO NOTHING RETURNING id::text AS id`;
      messageId = inserted[0]?.id ?? null;
      // An agent stepping in pauses the bot, as every inbox send does; a flow, booking or order does not.
      await tx.$executeRaw`UPDATE conversations SET last_message_text=${row.body_text},last_message_at=NOW(),updated_at=NOW(),bot_paused=(bot_paused OR ${userId !== null})
        WHERE account_id=${accountId}::uuid AND id=${row.conversation_id}::uuid`;
    }
    return { row: (await selectPayRequestById(tx, accountId, row.id)) ?? row, messageId };
  });
}

/**
 * Sets the status chip on a request's bubble (worker transaction; used by
 * v2.1-b when a verified payment event arrives). The inbox picks the change
 * up over realtime. Returns the number of messages changed (0 or 1).
 */
export async function setPayBubbleStatusTx(tx: TenantTransaction, accountId: string, requestId: string, chip: PayBubbleStatus): Promise<number> {
  return tx.$executeRaw`UPDATE messages m SET interactive_payload=jsonb_set(m.interactive_payload,'{status}',to_jsonb(${chip}::text))
    FROM whatsapp_pay_requests r
    WHERE r.account_id=${accountId}::uuid AND r.id=${requestId}::uuid AND r.wa_message_id IS NOT NULL
      AND m.account_id=r.account_id AND m.conversation_id=r.conversation_id AND m.message_id=r.wa_message_id
      AND m.interactive_payload->>'kind'='whatsapp_pay'`;
}

/** A request by id (worker role), for v2.1-b and tests. */
export async function findPayRequest(accountId: string, id: string): Promise<WaPayRequestView | null> {
  const row = await worker(accountId, (tx) => selectPayRequestById(tx, accountId, id));
  return row ? toView(row) : null;
}
