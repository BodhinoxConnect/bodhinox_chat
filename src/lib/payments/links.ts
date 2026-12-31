/**
 * Razorpay payment links: create, reconcile, cancel, apply provider events,
 * and send a link into a WhatsApp conversation.
 *
 * Durability rules (see razorpay.ts for the provider side):
 *  - A row with a unique reference_id is stored BEFORE Razorpay is called, so
 *    the same reference can never produce two links (a replay finds the row).
 *  - A create whose outcome is unknown (timeout, network error, 5xx) leaves the
 *    row 'unknown'. It is never retried blindly: reconcile fetches by reference
 *    first and creates again only when Razorpay has no link for it.
 *  - 'paid' comes only from a verified webhook or a verified fetch; a browser
 *    request can never set it (the app role cannot even UPDATE payment_links).
 *    A link's 'paid' is evidence, not settlement: the money is credited to an
 *    order or appointment only by settle.ts after authoritative fetches of the
 *    link and its payments with the tenant's keys (design E7).
 *  - Sending the link is an outbound intent (dispatchOnce), so an ambiguous
 *    send is never repeated automatically.
 *
 * Customer details are never sent to Razorpay (we deliver the link over
 * WhatsApp) and never logged.
 *
 * v1.5-h: the same state machine serves PayU (behind PAYU_ENABLED). Each step
 * picks the adapter (link-provider.ts) by the row's own provider; a new link
 * goes to the workspace's default provider (providers.resolveLinkProvider).
 */

import { conversationVisible } from '@/lib/inbox/visibility-sql';
import { codShipmentExistsTx, matchingOfferTx } from './cod-prepaid-rules';
import { codToPrepaidEnabled } from './nudge-flags';
import { createHash, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { getPrisma, getWorkerPrisma } from '@/lib/db/prisma';
import { withTenant, type TenantContext, type TenantTransaction } from '@/lib/db/tenant';
import { dispatchOnce } from '@/lib/jobs/dispatch';
import { LONG_RETRY_ATTEMPTS } from '@/lib/jobs/retry';
import { getEntitlements } from '@/lib/billing/entitlements';
import { getT } from '@/lib/i18n/translate';
import { isCurrencyCode, MAX_MINOR, minorFromDb, MoneyError } from '@/lib/commerce/money';
import { cartGoesToStoreSql } from '@/lib/commerce/cart-to-store';
import { isManagedInStore } from '@/lib/commerce/store-order';
import { formatMoney } from '@/lib/format/money';
import { checkInstagramButtonTemplate, checkInstagramText, loadInstagramTarget, sendInstagramButtonTemplate, sendInstagramText, storeInstagramSentMessage, type InstagramSendContext, type InstagramTarget } from '@/lib/channels/sender';
import { paymentCard, paymentCardPayload } from './payment-card';
import { MAX_EXPIRE_DAYS, parsePaymentItems, paymentItemsText, paymentItemsTotal, providerDescription, samePaymentItems, type PaymentItem } from './link-items';
import { charLength, INSTAGRAM_LIMITS, validInstagramText } from '@/lib/instagram/graph-limits';
import { InstagramError } from '@/lib/instagram/errors';
import { manualReplyBlockIn } from '@/lib/platform/lifecycle';
import { agentSenderId } from '@/lib/whatsapp/agent-attribution';
import { decrypt } from '@/lib/whatsapp/encryption';
import { sendTextMessage } from '@/lib/whatsapp/meta-api';
import { assertWhatsAppConversation, getNumberConfig, NoNumberError } from '@/lib/whatsapp/numbers';
import { isRecipientNotAllowedError, phoneVariants } from '@/lib/whatsapp/phone-utils';
import { resolveContactSendTarget } from '@/lib/whatsapp/wa-identity';
import { orderWebhookData, paymentLinkWebhookData, type CommerceWebhookEvent } from '@/lib/webhooks/commerce-events';
import { capiValue, queueConversionEventTx } from '@/lib/meta-ads/capi';
import type { CreatePaymentLinkResult, RazorpayLinkStatus } from './razorpay';
import { connectedLinkProviders, loadLinkSecrets, PaymentProviderError, resolveLinkProvider } from './providers';
import { isLinkProviderName, linkProvider, providerFailure, type LinkProviderName, type LinkSecrets, type ProviderLink } from './link-provider';

export const PAYMENT_LINK_STATUSES = ['creating', 'created', 'paid', 'partially_paid', 'expired', 'cancelled', 'failed', 'unknown'] as const;
export type PaymentLinkStatus = (typeof PAYMENT_LINK_STATUSES)[number];

/** Statuses after which nothing more happens to a link (except a late 'paid'). */
export const TERMINAL_STATUSES: ReadonlySet<PaymentLinkStatus> = new Set(['paid', 'expired', 'cancelled', 'failed']);

/** Job that applies one verified Razorpay webhook delivery. */
export const PAYMENT_EVENT_JOB = 'payments.razorpay_event';
/** Job that applies one verified PayU webhook delivery (v1.5-h, payu-events.ts). */
export const PAYU_EVENT_JOB = 'payments.payu_event';
/** Job that looks, some minutes after a failed payment attempt, whether its link is still unpaid (backlog 348, payment-failed.ts). */
export const FAILED_PAYMENT_JOB = 'payments.failed_check';
/** The customer's time to try again before a "payment failed" message. */
const FAILED_PAYMENT_DELAY_MINUTES = 10;

/** Queues that check in the transaction that claims the verified delivery; once per receipt, and once per numbered re-check of it. */
export async function queueFailedPaymentCheckTx(tx: Pick<TenantTransaction, '$executeRaw'>, accountId: string, receiptId: string, recheck = 0): Promise<void> {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${FAILED_PAYMENT_JOB},${accountId}::uuid,${JSON.stringify(recheck ? { receiptId, recheck } : { receiptId })}::jsonb,
      ${recheck ? `payment-failed:${receiptId}:${recheck}` : `payment-failed:${receiptId}`},
      now() + make_interval(mins => ${FAILED_PAYMENT_DELAY_MINUTES}::int))
    ON CONFLICT(dedupe_key) DO NOTHING`;
}

/** A creating row older than this is treated as an unknown outcome (the provider call times out at 15 s). */
export const STALE_CREATING_MS = 2 * 60_000;
/** Razorpay needs at least 15 minutes; we ask for a little more. */
export const MIN_EXPIRE_MINUTES = 16;
export const MAX_EXPIRE_MINUTES = 60 * 24 * MAX_EXPIRE_DAYS;
export const DESCRIPTION_MAX = 2048;
/** What PayU documents for a link's description. */
const PAYU_DESCRIPTION_MAX = 255;
export const MESSAGE_MAX = 900;
/** Meta's limit for a WhatsApp text message. */
const WHATSAPP_TEXT_MAX = 4096;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type PaymentLinkErrorCode =
  | 'not_connected'
  | 'invalid_amount'
  | 'invalid_currency'
  | 'currency_unsupported'
  | 'invalid_description'
  | 'invalid_expiry'
  | 'invalid_items'
  | 'items_total'
  | 'items_off'
  | 'invalid_message'
  | 'target_not_found'
  | 'reference_conflict'
  | 'not_found'
  | 'not_cancellable'
  | 'busy'
  | 'provider_auth'
  | 'provider_rejected'
  | 'provider_unreachable'
  | 'conversation_not_found'
  | 'contact_blocked'
  | 'no_address'
  | 'window_closed'
  | 'number_unavailable'
  | 'link_not_ready'
  | 'link_exists'
  | 'cash_on_delivery'
  | 'external_readonly'
  | 'shopify_cart'
  | 'workspace_manual_blocked'
  | 'demo_workspace';

const ERROR_STATUS: Record<PaymentLinkErrorCode, number> = {
  not_connected: 409,
  invalid_amount: 400,
  invalid_currency: 400,
  currency_unsupported: 400,
  invalid_description: 400,
  invalid_expiry: 400,
  invalid_items: 400,
  items_total: 400,
  items_off: 400,
  invalid_message: 400,
  target_not_found: 404,
  reference_conflict: 409,
  not_found: 404,
  not_cancellable: 409,
  busy: 409,
  provider_auth: 502,
  provider_rejected: 502,
  provider_unreachable: 502,
  conversation_not_found: 404,
  contact_blocked: 409,
  no_address: 400,
  window_closed: 409,
  number_unavailable: 409,
  link_not_ready: 409,
  link_exists: 409,
  cash_on_delivery: 409,
  external_readonly: 409,
  shopify_cart: 409,
  workspace_manual_blocked: 403,
  demo_workspace: 403,
};

export class PaymentLinkError extends Error {
  readonly status: number;
  constructor(readonly code: PaymentLinkErrorCode) {
    super(getT('Validation.payments')(code));
    this.name = 'PaymentLinkError';
    this.status = ERROR_STATUS[code];
  }
}

/** One payment link as members (agent and above) may see it. Never contains secrets. */
export interface PaymentLinkView {
  id: string;
  provider: LinkProviderName;
  provider_link_id: string | null;
  short_url: string | null;
  amount_minor: number;
  currency: string;
  description: string | null;
  /** The lines the amount is the sum of (backlog 332); null for a link without lines. */
  items: PaymentItem[] | null;
  contact_id: string | null;
  conversation_id: string | null;
  order_id: string | null;
  appointment_id: string | null;
  flow_run_id: string | null;
  node_key: string | null;
  status: PaymentLinkStatus;
  paid_at: string | null;
  expires_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface LinkRow {
  id: string;
  account_id: string;
  provider: string;
  provider_link_id: string | null;
  reference_id: string;
  short_url: string | null;
  amount_minor: bigint | number;
  currency: string;
  description: string | null;
  items: unknown;
  contact_id: string | null;
  conversation_id: string | null;
  order_id: string | null;
  appointment_id: string | null;
  /** Razorpay key id stamped by the insert trigger (null for links made before Phase 8). */
  provider_key_id: string | null;
  flow_run_id: string | null;
  node_key: string | null;
  status: string;
  paid_at: Date | null;
  expires_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

export function toView(row: LinkRow): PaymentLinkView {
  return {
    id: row.id,
    provider: isLinkProviderName(row.provider) ? row.provider : 'razorpay',
    provider_link_id: row.provider_link_id,
    short_url: row.short_url,
    amount_minor: minorFromDb(row.amount_minor) ?? 0,
    currency: row.currency,
    description: row.description,
    items: parsePaymentItems(row.items),
    contact_id: row.contact_id,
    conversation_id: row.conversation_id,
    order_id: row.order_id,
    appointment_id: row.appointment_id,
    flow_run_id: row.flow_run_id,
    node_key: row.node_key,
    status: row.status as PaymentLinkStatus,
    paid_at: iso(row.paid_at),
    expires_at: iso(row.expires_at),
    created_by: row.created_by,
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers

/**
 * The status a link moves to when the provider reports `incoming`. 'paid' is
 * final and wins over everything; an ended link (expired, cancelled, failed)
 * only moves to 'paid'; an 'unknown' provider status changes nothing.
 */
export function nextStatus(current: PaymentLinkStatus, incoming: RazorpayLinkStatus | 'unknown'): PaymentLinkStatus {
  if (current === 'paid') return 'paid';
  if (incoming === 'paid') return 'paid';
  if (incoming === 'unknown') return current;
  if (current === 'expired' || current === 'cancelled' || current === 'failed') return current;
  return incoming;
}

/** The status a Razorpay webhook event name stands for, or null for events we ignore. */
export function statusForEvent(event: string): RazorpayLinkStatus | null {
  switch (event) {
    case 'payment_link.paid': return 'paid';
    case 'payment_link.partially_paid': return 'partially_paid';
    case 'payment_link.expired': return 'expired';
    case 'payment_link.cancelled': return 'cancelled';
    default: return null;
  }
}

const digest = (input: string) => createHash('sha256').update(input).digest('base64url').slice(0, 32);

/** The reference for a flow's payment_link step: one per run, node and transition, so a replay finds the same row. */
export function flowPaymentReference(runId: string, nodeKey: string, seq: number): string {
  return `fl_${digest(`flow:${runId}:${nodeKey}:${seq}`)}`;
}

/** The reference for an inbox/API request: one per account, user and client request id. */
export function requestPaymentReference(accountId: string, userId: string, clientRequestId: string): string {
  return `in_${digest(`request:${accountId}:${userId}:${clientRequestId}`)}`;
}

/**
 * The reference for the order an AI reply took (v1.5-g): one per account and customer message, so a replayed reply finds
 * the same row instead of creating a second link. `ai_` plus 32 characters: within Razorpay's 40 and the table's check.
 */
export function aiPaymentReference(accountId: string, inboundMessageId: string): string {
  return `ai_${digest(`ai:${accountId}:${inboundMessageId}`)}`;
}

/** The WhatsApp text that carries a link: the message, then the URL on its own line. */
export function paymentLinkMessageText(message: string | null | undefined, shortUrl: string): string {
  const body = (message ?? '').trim();
  return body ? `${body}\n${shortUrl}` : shortUrl;
}

export interface CreateLinkInput {
  accountId: string;
  /** An agent from the inbox or the payments page; a flow run acts as 'bot'. */
  actor: { kind: 'agent'; userId: string; role: NonNullable<TenantContext['role']> } | { kind: 'bot' };
  amountMinor: number;
  currency: string;
  description?: string | null;
  /** From parsePaymentItems; amountMinor must be their sum. */
  items?: PaymentItem[] | null;
  contactId?: string | null;
  conversationId?: string | null;
  orderId?: string | null;
  /** A paid public hold (T6): settlement confirms the appointment. */
  appointmentId?: string | null;
  flowRunId?: string | null;
  nodeKey?: string | null;
  expireBy?: Date | null;
  /**
   * The member chose expireBy as a date and time, so the same reference with another one is a conflict. Leave it out when expireBy
   * is worked out from the current time (expire_minutes, flows, orders, bookings): a replay then always has another time.
   */
  expireByChosen?: boolean;
  referenceId: string;
  /** Razorpay's after-payment redirect: this app's /shop/<token>/done or /my-booking/<token> (read-only pages). */
  callbackUrl?: string | null;
}

/** The amount the lines come to, or the refusal invalid_amount when it is out of range. */
export function itemsTotal(items: readonly PaymentItem[]): number {
  try {
    return paymentItemsTotal(items);
  } catch (error) {
    if (error instanceof MoneyError) throw new PaymentLinkError('invalid_amount');
    throw error;
  }
}

/** Throws PaymentLinkError for input that must never reach Razorpay. */
export function validateCreateInput(input: Pick<CreateLinkInput, 'amountMinor' | 'currency' | 'description' | 'items' | 'expireBy'>, now = Date.now()): void {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 || input.amountMinor > MAX_MINOR) throw new PaymentLinkError('invalid_amount');
  if (!isCurrencyCode(input.currency)) throw new PaymentLinkError('invalid_currency');
  if (input.items && itemsTotal(input.items) !== input.amountMinor) throw new PaymentLinkError('items_total');
  if (input.description && (typeof input.description !== 'string' || input.description.length > DESCRIPTION_MAX)) throw new PaymentLinkError('invalid_description');
  if (input.expireBy) {
    const ms = input.expireBy.getTime() - now;
    if (!Number.isFinite(ms) || ms < (MIN_EXPIRE_MINUTES - 1) * 60_000 || ms > MAX_EXPIRE_MINUTES * 60_000) throw new PaymentLinkError('invalid_expiry');
  }
}

// ---------------------------------------------------------------------------
// Database access

const LINK_COLUMNS = 'id,account_id,provider,provider_link_id,reference_id,short_url,amount_minor,currency,description,items,contact_id,conversation_id,order_id,appointment_id,provider_key_id,flow_run_id,node_key,status,paid_at,expires_at,created_by,created_at,updated_at';

const worker = <T>(accountId: string, op: (tx: TenantTransaction) => Promise<T>) =>
  withTenant({ accountId, role: 'owner' }, op, getWorkerPrisma());

export async function selectLink(tx: TenantTransaction, accountId: string, where: { id?: string; referenceId?: string; providerLinkId?: string }, lock = false): Promise<LinkRow | null> {
  const lockSql = lock ? ' FOR UPDATE' : '';
  let rows: LinkRow[];
  if (where.id) {
    rows = await tx.$queryRawUnsafe<LinkRow[]>(`SELECT ${LINK_COLUMNS} FROM payment_links WHERE account_id=$1::uuid AND id=$2::uuid${lockSql}`, accountId, where.id);
  } else if (where.providerLinkId) {
    rows = await tx.$queryRawUnsafe<LinkRow[]>(`SELECT ${LINK_COLUMNS} FROM payment_links WHERE account_id=$1::uuid AND provider='razorpay' AND provider_link_id=$2${lockSql}`, accountId, where.providerLinkId);
  } else if (where.referenceId) {
    rows = await tx.$queryRawUnsafe<LinkRow[]>(`SELECT ${LINK_COLUMNS} FROM payment_links WHERE account_id=$1::uuid AND reference_id=$2${lockSql}`, accountId, where.referenceId);
  } else {
    return null;
  }
  return rows[0] ?? null;
}

/** One link for a member (app-role transaction; RLS hides it below agent). */
export async function getPaymentLink(tx: TenantTransaction, accountId: string, id: string): Promise<PaymentLinkView | null> {
  if (!UUID.test(id)) return null;
  const row = await selectLink(tx, accountId, { id });
  return row ? toView(row) : null;
}

export interface ListLinksFilter {
  status?: PaymentLinkStatus;
  conversationId?: string;
  orderId?: string;
  contactId?: string;
  /** created_at of the last row of the previous page. */
  before?: Date;
  limit?: number;
  /** Matches the description or the customer's name (LIKE-escaped). */
  q?: string;
}

/** A LIKE pattern matching `q` anywhere, with the LIKE wildcards and the escape character escaped. */
const likeAnywhere = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/** Newest first. `tx` is an app-role tenant transaction (agent and above see rows). */
export async function listPaymentLinks(tx: TenantTransaction, accountId: string, filter: ListLinksFilter = {}): Promise<PaymentLinkView[]> {
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 100);
  const params: unknown[] = [accountId];
  const clauses = ['account_id=$1::uuid'];
  const add = (sql: string, value: unknown) => { params.push(value); clauses.push(sql.replace('?', `$${params.length}`)); };
  if (filter.status) add('status=?', filter.status);
  if (filter.conversationId) add('conversation_id=?::uuid', filter.conversationId);
  if (filter.orderId) add('order_id=?::uuid', filter.orderId);
  if (filter.contactId) add('contact_id=?::uuid', filter.contactId);
  if (filter.before) add('created_at<?', filter.before);
  const q = filter.q?.trim().slice(0, 100);
  if (q) {
    params.push(likeAnywhere(q));
    const n = params.length;
    clauses.push(`(description ILIKE $${n} OR contact_id IN (SELECT c.id FROM contacts c WHERE c.account_id=$1::uuid AND c.name ILIKE $${n}))`);
  }
  params.push(limit);
  const rows = await tx.$queryRawUnsafe<LinkRow[]>(
    `SELECT ${LINK_COLUMNS} FROM payment_links WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    ...params,
  );
  return rows.map(toView);
}

/** Totals by state for the Payments summary cards: paid, waiting (live) and closed unpaid, per currency. */
export interface PaymentLinkStatsRow {
  currency: string;
  paid: { count: number; amount_minor: number };
  pending: { count: number; amount_minor: number };
  expired: { count: number; amount_minor: number };
}

/** Every link of the workspace, grouped by currency. `tx` is an app-role tenant transaction (agent and above). */
export async function paymentLinkStats(tx: TenantTransaction, accountId: string): Promise<PaymentLinkStatsRow[]> {
  const rows = await tx.$queryRaw<{ currency: string; paid_n: number; paid_sum: bigint; pending_n: number; pending_sum: bigint;
    expired_n: number; expired_sum: bigint }[]>`
    SELECT currency,
      count(*) FILTER (WHERE status='paid')::int AS paid_n,
      COALESCE(sum(amount_minor) FILTER (WHERE status='paid'), 0)::bigint AS paid_sum,
      count(*) FILTER (WHERE status IN ('creating','created','partially_paid','unknown'))::int AS pending_n,
      COALESCE(sum(amount_minor) FILTER (WHERE status IN ('creating','created','partially_paid','unknown')), 0)::bigint AS pending_sum,
      count(*) FILTER (WHERE status IN ('expired','cancelled','failed'))::int AS expired_n,
      COALESCE(sum(amount_minor) FILTER (WHERE status IN ('expired','cancelled','failed')), 0)::bigint AS expired_sum
    FROM payment_links WHERE account_id=${accountId}::uuid GROUP BY currency ORDER BY count(*) DESC, currency`;
  return rows.map((r) => ({
    currency: r.currency,
    paid: { count: r.paid_n, amount_minor: minorFromDb(r.paid_sum) ?? 0 },
    pending: { count: r.pending_n, amount_minor: minorFromDb(r.pending_sum) ?? 0 },
    expired: { count: r.expired_n, amount_minor: minorFromDb(r.expired_sum) ?? 0 },
  }));
}

/** How many links are in each status (all currencies), for the status filter counts. */
export async function paymentLinkStatusCounts(tx: TenantTransaction, accountId: string): Promise<Partial<Record<PaymentLinkStatus, number>>> {
  const rows = await tx.$queryRaw<{ status: PaymentLinkStatus; n: number }[]>`
    SELECT status, count(*)::int AS n FROM payment_links WHERE account_id=${accountId}::uuid GROUP BY status`;
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** The credentials of the link's own provider; not_connected when it has none (or PayU is switched off). */
export async function secretsOrThrow(accountId: string, provider: string): Promise<LinkSecrets> {
  try {
    if (!isLinkProviderName(provider)) throw new PaymentProviderError('not_connected');
    return await loadLinkSecrets(accountId, provider);
  } catch (error) {
    if (error instanceof PaymentProviderError) throw new PaymentLinkError('not_connected');
    throw error;
  }
}

/**
 * Whether the workspace has a payment-link provider connected (v1.5-g: an AI reply offers a payment link only then).
 * Razorpay, or PayU while PAYU_ENABLED is on (v1.5-h; the name is kept). Other errors throw.
 */
export async function razorpayConnected(accountId: string): Promise<boolean> {
  return (await connectedLinkProviders(accountId)).length > 0;
}

export function providerError(error: unknown): PaymentLinkError {
  const failure = providerFailure(error);
  if (failure) {
    if (failure.reason === 'auth') return new PaymentLinkError('provider_auth');
    if (failure.reason === 'unknown' || failure.reason === 'rate_limited') return new PaymentLinkError('provider_unreachable');
    return new PaymentLinkError('provider_rejected');
  }
  return new PaymentLinkError('provider_unreachable');
}

/** The ids a new link is tied to, checked inside the caller's tenant scope. */
async function resolveTargets(tx: TenantTransaction, input: CreateLinkInput): Promise<{ contactId: string | null; conversationId: string | null; orderId: string | null; appointmentId: string | null }> {
  let contactId = input.contactId ?? null;
  let conversationId = input.conversationId ?? null;
  const orderId = input.orderId ?? null;
  const appointmentId = input.appointmentId ?? null;
  for (const id of [contactId, conversationId, orderId, appointmentId, input.flowRunId ?? null]) {
    if (id !== null && !UUID.test(id)) throw new PaymentLinkError('target_not_found');
  }
  // One subject per link: an order or an appointment, never both.
  if (orderId && appointmentId) throw new PaymentLinkError('target_not_found');
  if (appointmentId) {
    const appointments = await tx.$queryRaw<{ contact_id: string | null }[]>`
      SELECT contact_id FROM appointments WHERE account_id=${input.accountId}::uuid AND id=${appointmentId}::uuid`;
    if (!appointments[0]) throw new PaymentLinkError('target_not_found');
    // Never bind one customer's link to another customer's appointment.
    if (contactId && appointments[0].contact_id && appointments[0].contact_id !== contactId) throw new PaymentLinkError('target_not_found');
    contactId ??= appointments[0].contact_id;
  }
  if (orderId) {
    const orders = await tx.$queryRaw<{ contact_id: string | null; conversation_id: string | null; source: string; finished_at: Date | null; paid_at: Date | null; to_store: boolean }[]>`
      SELECT o.contact_id,o.conversation_id,o.source,o.finished_at,o.paid_at,${cartGoesToStoreSql()} AS to_store
      FROM orders o WHERE o.account_id=${input.accountId}::uuid AND o.id=${orderId}::uuid`;
    if (!orders[0]) throw new PaymentLinkError('target_not_found');
    // A connected store's order is paid in that store, and so is a cart finished there.
    if (isManagedInStore(orders[0])) throw new PaymentLinkError('external_readonly');
    if (orders[0].to_store) throw new PaymentLinkError('shopify_cart');
    // Never bind one customer's link to another customer's order.
    if (contactId && orders[0].contact_id && orders[0].contact_id !== contactId) throw new PaymentLinkError('target_not_found');
    conversationId ??= orders[0].conversation_id;
    contactId ??= orders[0].contact_id;
  }
  if (conversationId) {
    const conversations = await tx.$queryRaw<{ contact_id: string }[]>`
      SELECT contact_id FROM conversations WHERE account_id=${input.accountId}::uuid AND id=${conversationId}::uuid`;
    if (!conversations[0]) throw new PaymentLinkError('target_not_found');
    if (contactId && contactId !== conversations[0].contact_id) throw new PaymentLinkError('target_not_found');
    contactId = conversations[0].contact_id;
  } else if (contactId) {
    const contacts = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM contacts WHERE account_id=${input.accountId}::uuid AND id=${contactId}::uuid`;
    if (!contacts[0]) throw new PaymentLinkError('target_not_found');
  }
  return { contactId, conversationId, orderId, appointmentId };
}

/** Statuses of a link that may still take (or already took, unseen) the customer's money. */
export const LIVE_LINK_STATUSES = ['creating', 'created', 'unknown', 'partially_paid'] as const;

/**
 * An order or appointment carries at most one live link: a second one could
 * collect twice. Checked under the subject's row lock, so two concurrent
 * creates cannot both pass.
 */
async function assertNoLiveLink(tx: TenantTransaction, accountId: string, target: { orderId: string | null; appointmentId: string | null },
  referenceId: string, amount: { minor: number; currency: string }): Promise<void> {
  if (target.orderId) {
    const [order] = await tx.$queryRaw<{ cod: boolean; status: string; priced_at: Date | null; due_minor: bigint; source: string; finished_at: Date | null; paid_at: Date | null; to_store: boolean }[]>`
      SELECT (o.payment_method='cod' AND o.paid_at IS NULL) AS cod, o.status, o.priced_at,
        COALESCE(o.total_minor, o.subtotal_minor) - o.amount_paid_minor AS due_minor, o.source, o.finished_at, o.paid_at, ${cartGoesToStoreSql()} AS to_store
      FROM orders o WHERE o.account_id=${accountId}::uuid AND o.id=${target.orderId}::uuid FOR UPDATE`;
    // Again under the lock (resolveTargets read it without): the cart may have been finished in the store, or given its Shopify link, meanwhile.
    if (order && isManagedInStore(order)) throw new PaymentLinkError('external_readonly');
    if (order?.to_store) throw new PaymentLinkError('shopify_cart');
    // A cash-on-delivery order is paid to the courier or recorded as cash: an online link could collect twice.
    // The one exception (ie-f) is the link of the worker's own pay-now offer, for exactly its amount, while no courier was booked.
    if (order?.cod) {
      const offer = codToPrepaidEnabled() ? await matchingOfferTx(tx, accountId, target.orderId, referenceId, false) : null;
      if (!offer || offer.status !== 'pending' || offer.settledAt || offer.amountMinor !== amount.minor || offer.currency !== amount.currency
        || order.status !== 'confirmed' || !order.priced_at || minorFromDb(order.due_minor) !== offer.orderDueMinor
        || await codShipmentExistsTx(tx, accountId, target.orderId)) throw new PaymentLinkError('cash_on_delivery');
    }
  } else if (target.appointmentId) {
    await tx.$queryRaw`SELECT id FROM appointments WHERE account_id=${accountId}::uuid AND id=${target.appointmentId}::uuid FOR UPDATE`;
  } else {
    return;
  }
  const live = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM payment_links WHERE account_id=${accountId}::uuid AND reference_id<>${referenceId}
      AND status = ANY(${[...LIVE_LINK_STATUSES]}::text[])
      AND ((${target.orderId}::uuid IS NOT NULL AND order_id=${target.orderId}::uuid)
        OR (${target.appointmentId}::uuid IS NOT NULL AND appointment_id=${target.appointmentId}::uuid))
    LIMIT 1`;
  if (live[0]) throw new PaymentLinkError('link_exists');
  // A WhatsApp Pay request still open for it counts too (v2.1-c; whatsapp-pay/requests.ts claimSubject checks the other way round).
  const inChat = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM whatsapp_pay_requests WHERE account_id=${accountId}::uuid AND status IN ('claimed','sent','unknown')
      AND (expires_at IS NULL OR expires_at>now())
      AND (order_id=${target.orderId}::uuid OR appointment_id=${target.appointmentId}::uuid)
    LIMIT 1`;
  if (inChat[0]) throw new PaymentLinkError('link_exists');
}

/**
 * Stores the row (status 'creating') or finds the one already stored for this
 * reference. The insert runs with the caller's own role, so RLS decides
 * whether an agent may create links at all.
 */
async function claimReference(input: CreateLinkInput, provider: LinkProviderName): Promise<{ row: LinkRow; inserted: boolean }> {
  const agent = input.actor.kind === 'agent' ? input.actor : null;
  const context: TenantContext = agent ? { accountId: input.accountId, userId: agent.userId, role: agent.role } : { accountId: input.accountId, role: 'owner' };
  const prisma: PrismaClient = agent ? getPrisma() : getWorkerPrisma();
  return withTenant(context, async (tx) => {
    const targets = await resolveTargets(tx, input);
    // A replay finds its own row before the one-live-link rule is checked.
    let existing = await selectLink(tx, input.accountId, { referenceId: input.referenceId });
    if (!existing) {
      await assertNoLiveLink(tx, input.accountId, targets, input.referenceId, { minor: input.amountMinor, currency: input.currency });
      const inserted = await tx.$queryRawUnsafe<LinkRow[]>(
        `INSERT INTO payment_links(account_id,provider,reference_id,amount_minor,currency,description,contact_id,conversation_id,order_id,appointment_id,flow_run_id,node_key,status,expires_at,created_by,items)
         VALUES($1::uuid,$14,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10::uuid,$11,'creating',$12,$13::uuid,$15::jsonb)
         ON CONFLICT(reference_id) DO NOTHING RETURNING ${LINK_COLUMNS}`,
        input.accountId, input.referenceId, BigInt(input.amountMinor), input.currency, input.description || null,
        targets.contactId, targets.conversationId, targets.orderId, targets.appointmentId, input.flowRunId ?? null, input.nodeKey ?? null,
        input.expireBy ?? null, agent?.userId ?? null, provider, input.items ? JSON.stringify(input.items) : null,
      );
      if (inserted[0]) return { row: inserted[0], inserted: true };
      existing = await selectLink(tx, input.accountId, { referenceId: input.referenceId });
    }
    // Not visible: the reference belongs to another workspace (or a role that cannot read it).
    if (!existing) throw new PaymentLinkError('reference_conflict');
    if (minorFromDb(existing.amount_minor) !== input.amountMinor || existing.currency !== input.currency
      || !samePaymentItems(parsePaymentItems(existing.items), input.items ?? null)) throw new PaymentLinkError('reference_conflict');
    // Within a second is the same time: the provider's answer, stored after the create, is in whole seconds.
    if (input.expireByChosen && input.expireBy
      && !(existing.expires_at && Math.abs(new Date(existing.expires_at).getTime() - input.expireBy.getTime()) <= 1000)) throw new PaymentLinkError('reference_conflict');
    return { row: existing, inserted: false };
  }, prisma);
}

export interface ApplyResult {
  row: LinkRow;
  /** True when this call moved the link to 'paid'. */
  becamePaid: boolean;
  changed: boolean;
}

export interface PaidOrderRow {
  id: string;
  source: string;
  external_id: string | null;
  status: string;
  total_minor: bigint | number | null;
  subtotal_minor: bigint | number;
  currency: string;
  contact_id: string | null;
  conversation_id: string | null;
  item_count: number | null;
}

/**
 * Applies what Razorpay reports about a link (a verified webhook or a verified
 * fetch) under a row lock. Runs as the worker; never from browser input.
 * For a plain link (no order or appointment) the first 'paid' also notifies
 * agents and queues payment_link.paid and the Purchase event, as before
 * Phase 8. For an order or appointment link nothing is credited here: settle.ts
 * does that, and its side effects, after verifying the payment (design E7).
 */
export async function applyProviderState(
  accountId: string,
  linkId: string,
  incoming: { status: RazorpayLinkStatus | 'unknown'; providerLinkId?: string | null; shortUrl?: string | null; expireBy?: number | null },
  source: 'webhook' | 'fetch',
): Promise<ApplyResult | null> {
  // The payment_link.paid / order.paid deliveries are queued inside the same
  // transaction as the 'paid' transition, so a crash after COMMIT cannot lose them.
  return applyProviderStateTx(accountId, linkId, incoming, source);
}

/**
 * Queues one 'webhook.delivery' job per active endpoint subscribed to `event`,
 * in the caller's transaction, so the delivery commits (or rolls back) with the
 * state it describes. The dedupe key is deterministic per subject and endpoint:
 * a replayed transition can never queue a second delivery. Ids and amounts
 * only, never customer content.
 */
export async function queueWebhookTx(tx: TenantTransaction, accountId: string, event: CommerceWebhookEvent, subjectId: string, data: Record<string, unknown>): Promise<void> {
  const endpoints = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM webhook_endpoints
    WHERE account_id=${accountId}::uuid AND is_active AND events @> ARRAY[${event}]::text[]`;
  // A plan without API access queues no deliveries (the endpoints are kept).
  if (!endpoints.length || !(await getEntitlements(tx, accountId)).features.api_access) return;
  const payload = JSON.stringify({ id: randomUUID(), event, occurred_at: new Date().toISOString(), account_id: accountId, data });
  for (const endpoint of endpoints) {
    await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,max_attempts)
      VALUES('webhook.delivery',${accountId}::uuid,${JSON.stringify({ endpointId: endpoint.id, event, payload })}::jsonb,
        ${`outbound-webhook:${event}:${subjectId}:${endpoint.id}`},${LONG_RETRY_ATTEMPTS})
      ON CONFLICT(dedupe_key) DO NOTHING`;
  }
}

export async function queuePaidWebhooksTx(tx: TenantTransaction, accountId: string, row: LinkRow, order: PaidOrderRow | null): Promise<void> {
  const amountMinor = minorFromDb(row.amount_minor) ?? 0;
  await queueWebhookTx(tx, accountId, 'payment_link.paid', row.id, paymentLinkWebhookData({
    paymentLinkId: row.id, provider: row.provider, referenceId: row.reference_id, providerLinkId: row.provider_link_id,
    amountMinor, amountPaidMinor: amountMinor, currency: row.currency, orderId: row.order_id,
    contactId: row.contact_id, conversationId: row.conversation_id, paidAt: row.paid_at ? new Date(row.paid_at) : undefined,
  }));
  if (order) {
    await queueWebhookTx(tx, accountId, 'order.paid', order.id, orderWebhookData({
      orderId: order.id, source: order.source, externalId: order.external_id, status: order.status,
      totalMinor: minorFromDb(order.total_minor ?? order.subtotal_minor), currency: order.currency,
      itemCount: order.item_count, contactId: order.contact_id, conversationId: order.conversation_id,
    }));
  }
}

async function applyProviderStateTx(
  accountId: string,
  linkId: string,
  incoming: { status: RazorpayLinkStatus | 'unknown'; providerLinkId?: string | null; shortUrl?: string | null; expireBy?: number | null },
  source: 'webhook' | 'fetch',
): Promise<ApplyResult | null> {
  return worker(accountId, async (tx) => {
    const row = await selectLink(tx, accountId, { id: linkId }, true);
    if (!row) return null;
    // A provider id that disagrees with the stored one is someone else's link.
    if (incoming.providerLinkId && row.provider_link_id && incoming.providerLinkId !== row.provider_link_id) return { row, becamePaid: false, changed: false };
    const status = nextStatus(row.status as PaymentLinkStatus, incoming.status);
    const becamePaid = status === 'paid' && row.status !== 'paid';
    const providerLinkId = row.provider_link_id ?? incoming.providerLinkId ?? null;
    const shortUrl = incoming.shortUrl ?? row.short_url;
    const expiresAt = incoming.expireBy ? new Date(incoming.expireBy * 1000) : row.expires_at;
    const changed = status !== row.status || providerLinkId !== row.provider_link_id || shortUrl !== row.short_url;
    const updated = await tx.$queryRawUnsafe<LinkRow[]>(
      `UPDATE payment_links SET status=$3, provider_link_id=$4, short_url=$5, expires_at=$6,
         paid_at=CASE WHEN $7 THEN now() ELSE paid_at END,
         last_event_at=CASE WHEN $8 THEN now() ELSE last_event_at END
       WHERE account_id=$1::uuid AND id=$2::uuid RETURNING ${LINK_COLUMNS}`,
      accountId, linkId, status, providerLinkId, shortUrl, expiresAt, becamePaid, source === 'webhook',
    );
    // An order or appointment link is credited, and announced, only by settlement.
    if (becamePaid && !row.order_id && !row.appointment_id) {
      await notifyPaid(tx, updated[0] ?? row);
      await queuePurchase(tx, accountId, updated[0] ?? row, null);
      // Not under a savepoint: if the deliveries cannot be queued the paid
      // transition rolls back too, and the provider event job retries both.
      await queuePaidWebhooksTx(tx, accountId, updated[0] ?? row, null);
    }
    return { row: updated[0] ?? row, becamePaid, changed };
  });
}

/**
 * Conversions API Purchase, queued in this transaction so it commits with the
 * payment. Keyed by the order when there is one, so the manual "mark paid"
 * path cannot count it twice. A no-op unless the feature and CAPI are on and
 * the contact came from an ad; it never throws.
 */
export async function queuePurchase(tx: TenantTransaction, accountId: string, row: LinkRow, paidOrder: PaidOrderRow | null): Promise<void> {
  const total = paidOrder ? paidOrder.total_minor ?? paidOrder.subtotal_minor : null;
  const value = paidOrder ? capiValue(minorFromDb(total), paidOrder.currency) : capiValue(minorFromDb(row.amount_minor), row.currency);
  await queueConversionEventTx(tx, {
    accountId, eventName: 'Purchase', source: 'payment_link', sourceId: row.id, orderId: row.order_id,
    contactId: row.contact_id ?? paidOrder?.contact_id ?? null, value, currency: paidOrder ? paidOrder.currency : row.currency,
  });
}

/**
 * In-app alert for a paid link: the agent who created it and the agent the
 * conversation is assigned to, each only while they may see that conversation's
 * channel (per-channel team access); with neither, the owners and admins. One per
 * recipient per link (dedupe key). The amount only, never customer content.
 */
export async function notifyPaid(
  tx: TenantTransaction,
  row: Pick<LinkRow, 'account_id' | 'id' | 'created_by' | 'conversation_id' | 'contact_id' | 'amount_minor' | 'currency'>,
  opts: { dedupeKey?: string; bodyKey?: 'paidBody' | 'paidInChatBody' } = {},
): Promise<void> {
  const t = getT('Payments.notifications');
  const recipients = await tx.$queryRaw<{ user_id: string }[]>`
    SELECT DISTINCT m.user_id FROM account_memberships m
    WHERE m.account_id=${row.account_id}::uuid AND m.role IN ('owner','admin','agent') AND (
      m.user_id=${row.created_by}::uuid
      OR m.user_id=(SELECT assigned_agent_id FROM conversations WHERE account_id=${row.account_id}::uuid AND id=${row.conversation_id}::uuid)
    )
    -- Per-channel team access: never a member limited away from the link's conversation.
    AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.account_id=m.account_id AND c.id=${row.conversation_id}::uuid
      AND NOT member_channel_allows(c.account_id, m.user_id, m.role, c.channel, c.whatsapp_config_id, c.instagram_account_id, c.messenger_page_id))`;
  const targets = recipients.length ? recipients : await tx.$queryRaw<{ user_id: string }[]>`
    SELECT user_id FROM account_memberships WHERE account_id=${row.account_id}::uuid AND role IN ('owner','admin')`;
  const title = t('paidTitle');
  const body = t(opts.bodyKey ?? 'paidBody', { amount: formatMoney(minorFromDb(row.amount_minor) ?? 0, row.currency, { locale: 'en' }) });
  const dedupeKey = opts.dedupeKey ?? `payment:${row.id}:paid`;
  for (const { user_id } of targets) {
    await tx.$executeRaw`INSERT INTO notifications(account_id,user_id,type,conversation_id,contact_id,title,body,dedupe_key)
      VALUES(${row.account_id}::uuid,${user_id}::uuid,'payment_received',${row.conversation_id}::uuid,${row.contact_id}::uuid,${title},${body},${dedupeKey})
      ON CONFLICT DO NOTHING`;
  }
}

async function markFailed(accountId: string, linkId: string, from: string[]): Promise<LinkRow | null> {
  return worker(accountId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<LinkRow[]>(
      `UPDATE payment_links SET status='failed' WHERE account_id=$1::uuid AND id=$2::uuid AND status = ANY($3::text[]) RETURNING ${LINK_COLUMNS}`,
      accountId, linkId, from,
    );
    return rows[0] ?? (await selectLink(tx, accountId, { id: linkId }));
  });
}

async function markUnknown(accountId: string, linkId: string): Promise<LinkRow | null> {
  return worker(accountId, async (tx) => {
    const rows = await tx.$queryRawUnsafe<LinkRow[]>(
      `UPDATE payment_links SET status='unknown' WHERE account_id=$1::uuid AND id=$2::uuid AND status='creating' RETURNING ${LINK_COLUMNS}`,
      accountId, linkId,
    );
    return rows[0] ?? (await selectLink(tx, accountId, { id: linkId }));
  });
}

async function applyCreated(accountId: string, linkId: string, link: ProviderLink): Promise<LinkRow | null> {
  const applied = await applyProviderState(accountId, linkId, {
    status: link.status === 'unknown' ? 'created' : link.status, providerLinkId: link.id, shortUrl: link.shortUrl, expireBy: link.expireBy,
  }, 'fetch');
  return applied?.row ?? null;
}

export type CreateOutcome = 'created' | 'existing' | 'rejected' | 'unknown';

/** Calls Razorpay for a row this process has claimed (status 'creating') and records what happened. */
async function createAtProvider(row: LinkRow, secrets: LinkSecrets, callbackUrl?: string | null): Promise<{ row: LinkRow; outcome: CreateOutcome; reason?: string }> {
  const adapter = linkProvider(secrets.provider);
  const expiresAt = row.expires_at ? new Date(row.expires_at) : undefined;
  if (expiresAt && expiresAt.getTime() < Date.now() + 15 * 60_000) {
    // Too late to create: the link would expire before Razorpay accepts it.
    return { row: (await markFailed(row.account_id, row.id, ['creating'])) ?? row, outcome: 'rejected', reason: 'invalid_request' };
  }
  let result: CreatePaymentLinkResult;
  try {
    result = await adapter.create(secrets, {
      amountMinor: minorFromDb(row.amount_minor) ?? 0, currency: row.currency,
      description: providerDescription(row.description, parsePaymentItems(row.items), row.provider === 'payu' ? PAYU_DESCRIPTION_MAX : DESCRIPTION_MAX),
      referenceId: row.reference_id, expireBy: expiresAt,
      ...(callbackUrl ? { callbackUrl } : {}),
    });
  } catch {
    // Input refused before any request: nothing was created.
    return { row: (await markFailed(row.account_id, row.id, ['creating'])) ?? row, outcome: 'rejected', reason: 'invalid_request' };
  }
  if (result.outcome === 'created') return { row: (await applyCreated(row.account_id, row.id, result.link)) ?? row, outcome: 'created' };
  if (result.outcome === 'rejected' && result.reason === 'duplicate_reference') {
    // The provider already holds a link for this reference: adopt it.
    const found = await adapter.fetchByReference(secrets, row.reference_id).catch(() => null);
    if (found) return { row: (await applyCreated(row.account_id, row.id, found)) ?? row, outcome: 'created' };
    return { row: (await markUnknown(row.account_id, row.id)) ?? row, outcome: 'unknown' };
  }
  if (result.outcome === 'rejected') return { row: (await markFailed(row.account_id, row.id, ['creating'])) ?? row, outcome: 'rejected', reason: result.reason };
  return { row: (await markUnknown(row.account_id, row.id)) ?? row, outcome: 'unknown' };
}

/**
 * Creates a link, or returns the one already stored for `referenceId`
 * (reconciling it first when its earlier create had an unknown outcome).
 * Throws PaymentLinkError for bad input, a missing target or no Razorpay
 * connection; provider refusals come back as outcome 'rejected' with the
 * row marked failed, and an ambiguous create as 'unknown'.
 */
export async function createPaymentLinkRecord(input: CreateLinkInput): Promise<{ link: PaymentLinkView; outcome: CreateOutcome; reason?: string }> {
  validateCreateInput(input);
  if (!/^[A-Za-z0-9_-]{16,40}$/.test(input.referenceId)) throw new PaymentLinkError('reference_conflict');
  // A new link goes to the workspace's provider (the default one, else Razorpay, else PayU); a replay keeps its row's own.
  // PayU takes INR only: another currency goes to Razorpay, or is refused here, before any row is stored.
  let provider: LinkProviderName | null;
  try {
    provider = await resolveLinkProvider(input.accountId, input.currency);
  } catch (error) {
    if (error instanceof PaymentProviderError) throw new PaymentLinkError('not_connected');
    throw error;
  }
  if (!provider) throw new PaymentLinkError('currency_unsupported');
  let secrets = await secretsOrThrow(input.accountId, provider);
  const { row, inserted } = await claimReference(input, provider);
  if (!inserted) {
    if (row.provider !== secrets.provider) secrets = await secretsOrThrow(input.accountId, row.provider);
    const settled = await settleExisting(row, secrets);
    return { link: toView(settled), outcome: 'existing' };
  }
  const created = await createAtProvider(row, secrets, input.callbackUrl);
  return { link: toView(created.row), outcome: created.outcome, reason: created.reason };
}

/** A replayed create: an unknown or abandoned one is reconciled; anything else is returned as stored. */
async function settleExisting(row: LinkRow, secrets: LinkSecrets): Promise<LinkRow> {
  if (row.status === 'unknown' || (row.status === 'creating' && isStaleCreating(row))) {
    try {
      return (await reconcileRow(row, secrets)).row;
    } catch {
      return row;
    }
  }
  return row;
}

export function isStaleCreating(row: { status: string; updated_at: Date | string }, now = Date.now()): boolean {
  return row.status === 'creating' && now - new Date(row.updated_at).getTime() > STALE_CREATING_MS;
}

/**
 * Settles one link against Razorpay. An unknown (or abandoned creating) link
 * is looked up by reference first; only when Razorpay has none is it created
 * again, under a claim so two reconciles cannot both create. A live link is
 * re-read by id, which may show it paid. Throws PaymentLinkError('busy') when
 * a create is in flight and provider errors as PaymentLinkError.
 */
async function reconcileRow(row: LinkRow, secrets: LinkSecrets): Promise<{ row: LinkRow; changed: boolean }> {
  const adapter = linkProvider(secrets.provider);
  if (row.status === 'creating' && !isStaleCreating(row)) throw new PaymentLinkError('busy');
  if (row.status === 'unknown' || row.status === 'creating') {
    let found: ProviderLink | null;
    try {
      found = await adapter.fetchByReference(secrets, row.reference_id);
    } catch (error) {
      throw providerError(error);
    }
    if (found) {
      const applied = await applyCreated(row.account_id, row.id, found);
      return { row: applied ?? row, changed: true };
    }
    // Razorpay has no link for this reference: claim the row and create it now.
    // The claim moves it to 'creating' (and the trigger bumps updated_at), so a
    // concurrent reconcile finds neither 'unknown' nor a stale 'creating'.
    const claimed = await worker(row.account_id, (tx) => tx.$queryRawUnsafe<LinkRow[]>(
      `UPDATE payment_links SET status='creating' WHERE account_id=$1::uuid AND id=$2::uuid
         AND (status='unknown' OR (status='creating' AND updated_at < now() - ($3::int * interval '1 millisecond'))) RETURNING ${LINK_COLUMNS}`,
      row.account_id, row.id, STALE_CREATING_MS,
    ));
    if (!claimed[0]) throw new PaymentLinkError('busy');
    const created = await createAtProvider(claimed[0], secrets);
    return { row: created.row, changed: true };
  }
  if ((row.status === 'created' || row.status === 'partially_paid') && row.provider_link_id) {
    let fetched: ProviderLink;
    try {
      fetched = await adapter.fetch(secrets, row);
    } catch (error) {
      throw providerError(error);
    }
    const applied = await applyProviderState(row.account_id, row.id, {
      status: fetched.status, providerLinkId: fetched.id, shortUrl: fetched.shortUrl, expireBy: fetched.expireBy,
    }, 'fetch');
    const final = applied?.row ?? row;
    await settleQuietly(final);
    return { row: final, changed: applied?.changed ?? false };
  }
  if (row.status === 'paid' && row.provider_link_id) await settleQuietly(row);
  return { row, changed: false };
}

/**
 * Settles a paid link (settle.ts verifies it with Razorpay first). A provider
 * or connection failure is left for the reconcile sweep, which looks for paid
 * links without a settled payment; nothing here is lost by not throwing.
 */
async function settleQuietly(row: Pick<LinkRow, 'account_id' | 'id' | 'status'>): Promise<void> {
  if (row.status !== 'paid') return;
  try {
    const { verifyAndSettle } = await import('./settle');
    await verifyAndSettle(row.account_id, row.id);
  } catch (error) {
    console.error('[payments] settlement deferred to reconciliation', error instanceof Error ? error.name : 'unknown');
  }
}

/** Loads a link through the worker role (after the caller's own role check). */
async function loadForAction(accountId: string, linkId: string): Promise<LinkRow> {
  if (!UUID.test(linkId)) throw new PaymentLinkError('not_found');
  const row = await worker(accountId, (tx) => selectLink(tx, accountId, { id: linkId }));
  if (!row) throw new PaymentLinkError('not_found');
  return row;
}

/** Reconcile action for the API: settles the link, then resumes a waiting flow step if it ended. */
export async function reconcilePaymentLink(accountId: string, linkId: string): Promise<{ link: PaymentLinkView; changed: boolean }> {
  const row = await loadForAction(accountId, linkId);
  if (row.status === 'paid') {
    // Paid at Razorpay: make sure the payment is verified and settled, then resume a waiting flow.
    await settleQuietly(row);
    await resumeFlowForLink(row);
    return { link: toView(row), changed: false };
  }
  if (TERMINAL_STATUSES.has(row.status as PaymentLinkStatus)) return { link: toView(row), changed: false };
  const secrets = await secretsOrThrow(accountId, row.provider);
  const result = await reconcileRow(row, secrets);
  await resumeFlowForLink(result.row);
  return { link: toView(result.row), changed: result.changed };
}

/** Cancels an unpaid link at Razorpay and records the result. */
export async function cancelPaymentLinkRecord(accountId: string, linkId: string): Promise<PaymentLinkView> {
  const row = await loadForAction(accountId, linkId);
  if (!(row.status === 'created' || row.status === 'partially_paid') || !row.provider_link_id) throw new PaymentLinkError('not_cancellable');
  const secrets = await secretsOrThrow(accountId, row.provider);
  let link: ProviderLink;
  try {
    link = await linkProvider(secrets.provider).cancel(secrets, row);
  } catch (error) {
    if (providerFailure(error)?.reason === 'invalid_request') {
      // Usually already paid or expired: read the truth instead.
      const settled = await reconcileRow(row, secrets);
      await resumeFlowForLink(settled.row);
      if (settled.row.status === 'paid') throw new PaymentLinkError('not_cancellable');
      return toView(settled.row);
    }
    throw providerError(error);
  }
  // Razorpay's cancel answers with the cancelled link; a PayU read we cannot parse changes nothing (the sweep reads it again).
  const status = link.status === 'unknown' && secrets.provider === 'razorpay' ? 'cancelled' : link.status;
  const applied = await applyProviderState(accountId, row.id, { status, providerLinkId: link.id }, 'fetch');
  const final = applied?.row ?? row;
  await resumeFlowForLink(final);
  // PayU's deactivate call is not confirmed by its answer: a link still live after the re-read was not cancelled,
  // so the route answers an error and the cancel job retries instead of reporting a cancel that did not happen.
  if (secrets.provider === 'payu' && !TERMINAL_STATUSES.has(final.status as PaymentLinkStatus))
    throw new PaymentLinkError('provider_unreachable');
  return toView(final);
}

/**
 * Job queued by the flow_runs trigger (migration 20261105121500) when a run
 * waiting on this link ends without the payment. Payload: { linkId }.
 */
export const CANCEL_LINK_JOB = 'payments.cancel_link';

/**
 * Cancels the link an ended flow run left open. The link is re-read at
 * Razorpay first, so one paid (or expired) meanwhile is recorded and never
 * cancelled; Razorpay also refuses to cancel a paid link, which
 * cancelPaymentLinkRecord turns into a reconcile. Cancelling is idempotent at
 * the provider, so a retry after an unclear outcome is safe. Only a 'created'
 * link is cancelled: a partially paid one holds the customer's money and is
 * left for an agent. Provider and connection errors throw so the job retries
 * and, when attempts run out, stays visible as failed.
 */
export async function handleCancelLinkJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const linkId = typeof payload.linkId === 'string' && UUID.test(payload.linkId) ? payload.linkId : null;
  if (!linkId) throw new Error('Invalid payment link cancel job contract');
  const row = await worker(accountId, (tx) => selectLink(tx, accountId, { id: linkId }));
  if (!row || row.status !== 'created') return;
  try {
    const { link } = await reconcilePaymentLink(accountId, linkId);
    if (link.status !== 'created') return;
    await cancelPaymentLinkRecord(accountId, linkId);
  } catch (error) {
    if (error instanceof PaymentLinkError && (error.code === 'not_cancellable' || error.code === 'not_found')) return;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Webhook processing (the job queued by the webhook route)

export interface PaymentEventReceipt {
  accountId: string;
  event: string;
  paymentLinkId: string;
  referenceId: string | null;
  status: RazorpayLinkStatus | 'unknown';
  /** The payment the event names (a hint; settlement trusts only the link's own payments[]). */
  paymentId?: string | null;
  /** The payload's merchant account id, stored on the payment for audit only. */
  providerAccountId?: string | null;
}

/** A refund.* delivery (ids, amounts and statuses only). */
export interface RefundEventReceipt {
  accountId: string;
  event: string;
  refundId: string;
  paymentId: string;
  status: string;
}

/**
 * Reference prefixes Bodhinox gives its links (flow, inbox, checkout, appointment), and the exact AI order format
 * (aiPaymentReference: 'ai_' and a 32-character digest), so a merchant's own 'ai_...' reference is not claimed.
 */
export const BODHINOX_REFERENCE = /^(?:(?:fl|in|co|ap)_[A-Za-z0-9_-]{8,40}|ai_[A-Za-z0-9_-]{32})$/;

/**
 * Applies one verified Razorpay delivery: finds the link by provider id (or
 * our reference), moves its status, marks the order paid, notifies agents and
 * resumes a flow run waiting on it. Safe to run twice: the receipt is marked
 * processed and every step is idempotent.
 */
export async function handlePaymentEventJob(accountId: string, payload: Record<string, unknown>): Promise<void> {
  const receiptId = typeof payload.receiptId === 'string' && UUID.test(payload.receiptId) ? payload.receiptId : null;
  if (!receiptId) throw new Error('Invalid payment event job contract');
  const receipts = await getWorkerPrisma().$queryRaw<{ payload: PaymentEventReceipt; status: string }[]>`
    SELECT payload,status FROM webhook_receipts WHERE id=${receiptId}::uuid AND provider='razorpay'`;
  const receipt = receipts[0];
  if (!receipt || receipt.status === 'processed') return;
  if (receipt.payload?.accountId !== accountId) throw new Error('Payment event tenant mismatch');
  if (typeof receipt.payload.event === 'string' && receipt.payload.event.startsWith('refund.')) {
    // A refund delivery: Razorpay's refund list for that payment is read and applied (ours and dashboard refunds).
    const refund = receipt.payload as unknown as RefundEventReceipt;
    const { syncProviderRefunds } = await import('./refunds');
    await syncProviderRefunds(accountId, refund.paymentId);
  } else {
    const status = statusForEvent(receipt.payload.event);
    if (status) {
      const row = await worker(accountId, async (tx) =>
        (await selectLink(tx, accountId, { providerLinkId: receipt.payload.paymentLinkId }))
        ?? (receipt.payload.referenceId ? await selectLink(tx, accountId, { referenceId: receipt.payload.referenceId }) : null));
      if (row) {
        const applied = await applyProviderState(accountId, row.id, { status, providerLinkId: receipt.payload.paymentLinkId }, 'webhook');
        if (applied?.row.status === 'paid') {
          // Throws on a provider failure, so the job retries; settlement is idempotent.
          const { verifyAndSettle } = await import('./settle');
          await verifyAndSettle(accountId, applied.row.id, { providerAccountId: receipt.payload.providerAccountId ?? null });
        }
        if (applied) await resumeFlowForLink(applied.row);
      } else if (status === 'paid' && receipt.payload.referenceId && BODHINOX_REFERENCE.test(receipt.payload.referenceId)) {
        // Paid with one of our references but no row in this workspace: never credited, surfaced for review.
        const { openUnmatchedLinkException } = await import('./settle');
        await openUnmatchedLinkException(accountId, receipt.payload.paymentLinkId);
      }
    }
  }
  await getWorkerPrisma().$executeRaw`UPDATE webhook_receipts SET status='processed' WHERE id=${receiptId}::uuid`;
}

/** The flow outcome a link's status stands for, or null while it is still open. */
export function flowOutcomeFor(status: PaymentLinkStatus): 'paid' | 'expired' | 'failed' | null {
  if (status === 'paid') return 'paid';
  if (status === 'expired' || status === 'cancelled') return 'expired';
  if (status === 'failed') return 'failed';
  return null;
}

/**
 * Resumes the flow run waiting on this link, if any. Idempotent: the engine
 * checks the run still waits on it. A paid order or appointment link resumes
 * 'paid' only once its payment is settled; a payment that opened an exception
 * resumes the failed port; one not yet verified waits (the sweep retries).
 */
export async function resumeFlowForLink(row: Pick<LinkRow, 'account_id' | 'flow_run_id' | 'node_key' | 'reference_id' | 'status'>
  & Partial<Pick<LinkRow, 'id' | 'order_id' | 'appointment_id'>>): Promise<void> {
  let outcome = flowOutcomeFor(row.status as PaymentLinkStatus);
  if (!outcome || !row.flow_run_id || !row.node_key) return;
  let status = row.status;
  if (outcome === 'paid' && row.id && (row.order_id || row.appointment_id)) {
    const states = await worker(row.account_id, (tx) => tx.$queryRaw<{ settlement: string }[]>`
      SELECT settlement FROM customer_payments WHERE account_id=${row.account_id}::uuid AND payment_link_id=${row.id}::uuid AND status='captured'`);
    if (states.some((s) => s.settlement === 'settled')) outcome = 'paid';
    else if (states.some((s) => s.settlement === 'exception')) { outcome = 'failed'; status = 'payment_review'; }
    else return;
  }
  // Imported lazily: the engine imports this module to create links.
  const { resumePaymentLinkRun } = await import('@/lib/flows/engine');
  await resumePaymentLinkRun({ accountId: row.account_id, runId: row.flow_run_id, nodeKey: row.node_key, referenceId: row.reference_id, outcome, status });
}

/** The current state of a link by reference (worker role), for the flow engine. */
export async function findLinkByReference(accountId: string, referenceId: string): Promise<PaymentLinkView | null> {
  const row = await worker(accountId, (tx) => selectLink(tx, accountId, { referenceId }));
  return row ? toView(row) : null;
}

// ---------------------------------------------------------------------------
// Sending a link into a conversation (inbox)

export interface SendLinkArgs {
  accountId: string;
  userId: string;
  role: NonNullable<TenantContext['role']>;
  linkId: string;
  /** Optional text above the URL. */
  message?: string | null;
  /** Unique per send attempt; a replay with the same key never sends twice. */
  intentKey: string;
  /** A member sent it from the inbox or payments screen (refused while a platform admin blocks manual replies). */
  manual?: boolean;
}

/** An Instagram refusal as the payment link's own fixed codes (decided before any intent). */
export function paymentLinkErrorFromInstagram(error: unknown): unknown {
  if (!(error instanceof InstagramError)) return error;
  if (error.code === 'instagram_window_closed') return new PaymentLinkError('window_closed');
  if (error.code === 'contact_blocked') return new PaymentLinkError('contact_blocked');
  if (error.code === 'invalid_request') return new PaymentLinkError('invalid_message');
  if (error.code === 'not_found') return new PaymentLinkError('no_address');
  // Off, disconnected, token or permission problems: the channel cannot send now.
  return new PaymentLinkError('number_unavailable');
}

/**
 * Sends a created link as a text message in the link's conversation: from the
 * conversation's own number on WhatsApp, or through the Instagram sender on an
 * Instagram conversation (Phase 11). Needs an open 24-hour window (a free-form
 * text). Throws PaymentLinkError for a refusal (nothing sent), MetaApiError
 * when Meta rejects it and UncertainDispatchError when the outcome is unknown.
 */
export async function sendPaymentLinkMessage(args: SendLinkArgs): Promise<{ whatsappMessageId: string; messageId: string | null }> {
  const message = (args.message ?? '').trim();
  if (message.length > MESSAGE_MAX) throw new PaymentLinkError('invalid_message');
  const context: TenantContext = { accountId: args.accountId, userId: args.userId, role: args.role };
  const prepared = await withTenant(context, async (tx) => {
    const block = args.manual ? await manualReplyBlockIn(tx, args.accountId) : null;
    if (block) throw new PaymentLinkError(block === 'demo' ? 'demo_workspace' : 'workspace_manual_blocked');
    const link = await selectLink(tx, args.accountId, { id: args.linkId });
    if (!link) throw new PaymentLinkError('not_found');
    if (!(link.status === 'created' || link.status === 'partially_paid') || !link.short_url) throw new PaymentLinkError('link_not_ready');
    if (!link.conversation_id) throw new PaymentLinkError('conversation_not_found');
    const conversations = await tx.$queryRaw<{ last_customer_message_at: Date | null; phone: string | null; wa_user_id: string | null;
      blocked_at: Date | null; whatsapp_config_id: string | null; channel: string }[]>`
      SELECT
        -- conversations has no such column; the 24-hour window comes from the latest customer message.
        (SELECT max(m.created_at) FROM messages m WHERE m.account_id=c.account_id AND m.conversation_id=c.id
          AND m.sender_type='customer') AS last_customer_message_at,
        ct.phone,ct.wa_user_id,ct.blocked_at,c.whatsapp_config_id::text AS whatsapp_config_id,c.channel
      FROM conversations c JOIN contacts ct ON ct.account_id=c.account_id AND ct.id=c.contact_id
      WHERE c.account_id=${args.accountId}::uuid AND c.id=${link.conversation_id}::uuid AND ${conversationVisible('c')}`;
    const conversation = conversations[0];
    if (!conversation) throw new PaymentLinkError('conversation_not_found');
    if (conversation.blocked_at) throw new PaymentLinkError('contact_blocked');
    const content = { items: parsePaymentItems(link.items), amountMinor: minorFromDb(link.amount_minor) ?? 0, currency: link.currency };
    // Instagram: decided below in a worker transaction (only the worker reads the account token).
    if (conversation.channel === 'instagram')
      return { channel: 'instagram' as const, conversationId: link.conversation_id, shortUrl: link.short_url, content };
    // Anything else must be WhatsApp: a conversation on another channel is never sent to from the default number.
    try { assertWhatsAppConversation(conversation); } catch (error) {
      if (error instanceof NoNumberError) throw new PaymentLinkError('number_unavailable');
      throw error;
    }
    const target = resolveContactSendTarget(conversation);
    if (!target) throw new PaymentLinkError('no_address');
    const last = conversation.last_customer_message_at ? new Date(conversation.last_customer_message_at).getTime() : NaN;
    if (!Number.isFinite(last) || Date.now() - last >= SERVICE_WINDOW_MS) throw new PaymentLinkError('window_closed');
    // The conversation's number (the workspace default for a legacy row); a disconnected number refuses.
    const config = await getNumberConfig(tx, args.accountId, conversation.whatsapp_config_id ?? null).catch((error: unknown) => {
      if (error instanceof NoNumberError) throw new PaymentLinkError('number_unavailable');
      throw error;
    });
    if (!config.phone_number_id || !config.access_token) throw new PaymentLinkError('number_unavailable');
    return { channel: 'whatsapp' as const, conversationId: link.conversation_id, shortUrl: link.short_url, content, target,
      phoneNumberId: config.phone_number_id, accessTokenEnc: config.access_token };
  });

  // The message, with the item lines (as many as the channel takes) and the total when the link has them; the message alone when not
  // even the total fits next to it.
  const { items, ...money } = prepared.content;
  const body = (fits: (body: string) => boolean) => {
    const full = items ? paymentItemsText(message, { items, ...money }, fits) : message;
    return fits(full) ? full : message;
  };
  const withUrl = (value: string) => paymentLinkMessageText(value, prepared.shortUrl);
  const text = withUrl(body((value) => (prepared.channel === 'instagram' ? validInstagramText(withUrl(value)) : withUrl(value).length <= WHATSAPP_TEXT_MAX)));
  // A staff payment link is not a composer reply, so it never carries the Human Agent tag.
  const igContext: InstagramSendContext = { sender: 'automated', now: new Date() };
  // Instagram gets a card (the message with a "Pay now" button); the plain text when the link or message cannot be one, or when only
  // the text has room for the total.
  const cardBody = body((value) => charLength(value) <= INSTAGRAM_LIMITS.buttonTemplateTextChars);
  const onlyTextHasTotal = cardBody === message && text !== withUrl(message);
  const card = prepared.channel === 'instagram' && !onlyTextHasTotal ? paymentCard(cardBody, prepared.shortUrl) : null;
  const ig: InstagramTarget | null = prepared.channel !== 'instagram' ? null
    : await worker(args.accountId, async (tx) => {
      const target = await loadInstagramTarget(tx, args.accountId, prepared.conversationId);
      if (card) checkInstagramButtonTemplate(target, card.text, card.buttons, igContext);
      else checkInstagramText(target, text, igContext);
      return target;
    }).catch((error: unknown) => { throw paymentLinkErrorFromInstagram(error); });
  const { messageId: whatsappMessageId } = await dispatchOnce(args.accountId, args.intentKey, async () => {
    if (prepared.channel === 'instagram') {
      return card ? sendInstagramButtonTemplate(ig as InstagramTarget, card.text, card.buttons, igContext)
        : sendInstagramText(ig as InstagramTarget, text, igContext);
    }
    const accessToken = decrypt(prepared.accessTokenEnc);
    const variants = prepared.target.isPhone ? phoneVariants(prepared.target.target) : [prepared.target.target];
    let lastError: unknown = null;
    for (const to of variants) {
      try {
        return await sendTextMessage({ phoneNumberId: prepared.phoneNumberId, accessToken, to, text });
      } catch (error) {
        if (!isRecipientNotAllowedError(error instanceof Error ? error.message : String(error))) throw error;
        lastError = error;
      }
    }
    throw lastError;
  });

  const pauseBot = (tx: TenantTransaction) =>
    // An agent stepping in pauses the bot, as every inbox send does.
    tx.$executeRaw`UPDATE conversations SET last_message_text=${text},last_message_at=NOW(),updated_at=NOW(),bot_paused=true
      WHERE account_id=${args.accountId}::uuid AND id=${prepared.conversationId}::uuid`;
  // Instagram: the row replaces an is_echo row Meta may already have delivered
  // for this mid (worker transaction, as the shared helper requires).
  const messageId = prepared.channel === 'instagram'
    ? await worker(args.accountId, async (tx) => {
      const id = await storeInstagramSentMessage(tx, { accountId: args.accountId, conversationId: prepared.conversationId,
        senderType: 'agent', senderId: agentSenderId('agent', args.userId), contentType: card ? 'interactive' : 'text',
        contentText: card ? card.text : text, interactivePayload: card ? paymentCardPayload(card) : null, messageId: whatsappMessageId });
      await pauseBot(tx);
      return id;
    })
    : await withTenant(context, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`INSERT INTO messages(account_id,conversation_id,sender_type,sender_id,content_type,content_text,message_id,status)
        VALUES(${args.accountId}::uuid,${prepared.conversationId}::uuid,'agent',${agentSenderId('agent', args.userId)}::uuid,'text',${text},${whatsappMessageId},'sent')
        ON CONFLICT(conversation_id,message_id) DO NOTHING RETURNING id`;
      await pauseBot(tx);
      return rows[0]?.id ?? null;
    });
  return { whatsappMessageId, messageId };
}
