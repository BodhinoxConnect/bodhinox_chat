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
 *  - Logs carry the request id and a code only: no customer text, phone or token.
 */

import { getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { dispatchOnce, UncertainDispatchError } from '@/lib/jobs/dispatch';
import type { SendResult } from '@/lib/payments/http';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { agentSenderId } from '@/lib/whatsapp/agent-attribution';
import { decrypt } from '@/lib/whatsapp/encryption';
import { MetaApiError, sendOrderDetailsMessage, type MetaSendResult } from '@/lib/whatsapp/meta-api';
import { isRecipientNotAllowedError, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { decidePayInChat, loadPayInChatFacts, type PaySendTarget } from './eligibility';
import { whatsappPayEnabled } from './enabled';
import { WhatsAppPayError } from './errors';
import {
  bubblePayload, buildOrderDetailsInteractive, fromStoredItems, normalizeBody, normalizeOrder, requestReference,
  toStoredItems, validateExpiry, type PayBubbleStatus, type WaPayBeneficiary, type WaPayItem,
} from './payload';

/** A claimed row older than this is treated as interrupted (the Meta call times out at 15 s). */
export const STALE_CLAIMED_MS = 2 * 60_000;

export const WA_PAY_REQUEST_STATUSES = ['claimed', 'sent', 'paid', 'failed', 'cancelled', 'expired', 'rejected', 'unknown'] as const;
export type WaPayRequestStatus = (typeof WA_PAY_REQUEST_STATUSES)[number];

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
    sent_at: iso(row.sent_at),
    paid_at: iso(row.paid_at),
    expires_at: iso(row.expires_at),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  };
}

const ROW_COLUMNS = `id,account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,subtotal_minor,
  tax_minor,shipping_minor,discount_minor,items,body_text,contact_id,conversation_id,order_id,appointment_id,flow_run_id,node_key,
  status,failure_code,wa_message_id,sent_at,paid_at,expires_at,created_by,created_at,updated_at`;

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

async function selectByReference(tx: TenantTransaction, accountId: string, referenceId: string): Promise<WaPayRequestRow | null> {
  const rows = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
    `SELECT ${ROW_COLUMNS} FROM whatsapp_pay_requests WHERE account_id=$1::uuid AND reference_id=$2`, accountId, referenceId);
  return rows[0] ?? null;
}

async function selectById(tx: TenantTransaction, accountId: string, id: string): Promise<WaPayRequestRow | null> {
  const rows = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
    `SELECT ${ROW_COLUMNS} FROM whatsapp_pay_requests WHERE account_id=$1::uuid AND id=$2::uuid`, accountId, id);
  return rows[0] ?? null;
}

export interface CreatePayRequestInput {
  accountId: string;
  userId: string;
  role: NonNullable<TenantContext['role']>;
  conversationId: string;
  clientRequestId: string;
  amountMinor?: number | null;
  items?: WaPayItem[] | null;
  taxMinor?: number | null;
  shippingMinor?: number | null;
  discountMinor?: number | null;
  description?: string | null;
  message: string;
  expireBy?: Date | null;
  beneficiary?: WaPayBeneficiary | null;
  /** A member sent it from the inbox (refused while a platform admin blocks manual replies). */
  manual: true;
}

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
  const referenceId = requestReference(input.accountId, input.userId, input.clientRequestId);
  const context: TenantContext = { accountId: input.accountId, userId: input.userId, role: input.role };

  const claimed = await withTenant(context, async (tx) => {
    const block = input.manual ? await manualReplyBlockIn(tx, input.accountId) : null;
    if (block) throw new WhatsAppPayError(block === 'demo' ? 'demo_workspace' : 'workspace_manual_blocked');
    const loaded = await loadPayInChatFacts(tx, input.accountId, input.conversationId);
    if (!loaded) throw new WhatsAppPayError('conversation_not_found');
    const existing = await selectByReference(tx, input.accountId, referenceId);
    if (existing) return { row: existing, created: false, send: loaded.send, config: loaded.config };
    const decision = decidePayInChat({ ...loaded.facts, currency: 'INR', amountMinor: totals.amountMinor, hasBeneficiary: Boolean(input.beneficiary) });
    if (decision.mode === 'link') throw new WhatsAppPayError(decision.reason);
    const send = loaded.send!;
    const config = loaded.config!;
    const inserted = await tx.$queryRawUnsafe<WaPayRequestRow[]>(
      `INSERT INTO whatsapp_pay_requests(account_id,reference_id,whatsapp_config_id,configuration_name,goods_type,currency,amount_minor,
        subtotal_minor,tax_minor,shipping_minor,discount_minor,items,body_text,contact_id,conversation_id,status,expires_at,created_by)
       VALUES($1::uuid,$2,$3::uuid,$4,$5,'INR',$6,$7,$8,$9,$10,$11::jsonb,$12,$13::uuid,$14::uuid,'claimed',$15::timestamptz,$16::uuid)
       ON CONFLICT (reference_id) DO NOTHING RETURNING ${ROW_COLUMNS}`,
      input.accountId, referenceId, send.configId, config.configuration_name, config.goods_type, totals.amountMinor,
      totals.subtotalMinor, totals.taxMinor, totals.shippingMinor, totals.discountMinor, JSON.stringify(toStoredItems(items)), body,
      send.contactId, input.conversationId, input.expireBy ?? null, input.userId);
    if (inserted[0]) return { row: inserted[0], created: true, send, config };
    const raced = await selectByReference(tx, input.accountId, referenceId);
    if (!raced) throw new WhatsAppPayError('reference_conflict');
    return { row: raced, created: false, send, config };
  });

  const outcome = claimed.created ? 'created' as const : 'existing' as const;
  let row = claimed.row;
  if (!claimed.created) {
    const fresh = Date.now() - new Date(row.updated_at).getTime() <= STALE_CLAIMED_MS;
    // Not claimed: the stored outcome. Claimed and fresh: another attempt is sending it right now.
    if (row.status !== 'claimed' || fresh || !claimed.send || !claimed.config) {
      return { request: toView(row), outcome, send: sendResultOf(row.status) };
    }
    // Claimed and stale: an attempt was interrupted. dispatchOnce returns its stored accepted
    // result, or refuses (uncertain) when the earlier call's outcome is unknown: Meta is never called twice.
  }
  const send = claimed.send!;
  const config = claimed.config!;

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
    beneficiary: input.beneficiary ?? null,
  });

  let sent: MetaSendResult;
  try {
    sent = await dispatchOnce(input.accountId, `whatsapp-pay:${row.id}:send`, () => sendToVariants(send, interactive));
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

  const finalized = await finalizeSent(input.accountId, input.userId, row, sent.messageId);
  return { request: toView(finalized.row), outcome, send: { status: 'sent', message_id: finalized.messageId } };
}

async function sendToVariants(send: PaySendTarget, interactive: Record<string, unknown>): Promise<MetaSendResult> {
  const accessToken = decrypt(send.accessTokenEnc);
  const variants = send.target.isPhone ? phoneVariants(send.target.target) : [send.target.target];
  let lastError: unknown = null;
  for (const to of variants) {
    try {
      return await sendOrderDetailsMessage({ phoneNumberId: send.phoneNumberId, accessToken, to, interactive });
    } catch (error) {
      if (!isRecipientNotAllowedError(error instanceof Error ? error.message : String(error))) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

async function markFailedSend(accountId: string, id: string, status: 'rejected' | 'unknown', code: string | null): Promise<WaPayRequestRow | null> {
  return worker(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET status=${status},failure_code=${code}
      WHERE account_id=${accountId}::uuid AND id=${id}::uuid AND status='claimed'`;
    return selectById(tx, accountId, id);
  });
}

/** One worker transaction: the row becomes 'sent', the bubble is stored in the thread and the bot pauses. */
async function finalizeSent(accountId: string, userId: string, row: WaPayRequestRow, wamid: string): Promise<{ row: WaPayRequestRow; messageId: string | null }> {
  return worker(accountId, async (tx) => {
    await tx.$executeRaw`UPDATE whatsapp_pay_requests SET status='sent',wa_message_id=${wamid},sent_at=NOW(),failure_code=NULL
      WHERE account_id=${accountId}::uuid AND id=${row.id}::uuid AND status IN ('claimed','unknown')`;
    let messageId: string | null = null;
    if (row.conversation_id) {
      const inserted = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,
          content_text,interactive_payload,message_id,status)
        VALUES(${accountId}::uuid,${row.conversation_id}::uuid,'agent',${agentSenderId('agent', userId)}::uuid,'interactive',
          ${row.body_text},${JSON.stringify(bubblePayload(row))}::jsonb,${wamid},'sent')
        ON CONFLICT(conversation_id,message_id) DO NOTHING RETURNING id::text AS id`;
      messageId = inserted[0]?.id ?? null;
      // An agent stepping in pauses the bot, as every inbox send does.
      await tx.$executeRaw`UPDATE conversations SET last_message_text=${row.body_text},last_message_at=NOW(),updated_at=NOW(),bot_paused=true
        WHERE account_id=${accountId}::uuid AND id=${row.conversation_id}::uuid`;
    }
    return { row: (await selectById(tx, accountId, row.id)) ?? row, messageId };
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
  const row = await worker(accountId, (tx) => selectById(tx, accountId, id));
  return row ? toView(row) : null;
}
