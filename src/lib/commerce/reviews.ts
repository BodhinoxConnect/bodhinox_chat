/**
 * Store plan Phase 3, package 4: the pure rules and the queueing for product
 * reviews asked on WhatsApp after delivery. No provider calls and no heavy
 * imports, so order-lifecycle.ts can queue the request without a cycle (the job
 * and the inbound replies are in review-jobs.ts, the database reads in
 * review-data.ts).
 *
 * Flow: three days (REVIEW_TOOLS_ENABLED: 1 to 60) after an order is delivered (store setting on) one
 * commerce.review_request job asks about the order's highest-value product: a list
 * of five star rows inside the customer window (row id rvw:<order>:<product>:<1-5>),
 * else an approved MARKETING template that asks the buyer to reply with 1 to 5.
 * The rating is stored 'pending'; the buyer's next plain message within 30 minutes
 * becomes the text; an admin publishes or hides it.
 */
import type { TenantTransaction } from '@/lib/db/tenant';

export const REVIEW_REQUEST_JOB = 'commerce.review_request';
/** Days after delivery until the request goes out: three, or with REVIEW_TOOLS_ENABLED what the workspace chose. */
export const REVIEW_DELAY_DAYS = { min: 1, max: 60, default: 3 } as const;
const DAY_MS = 86_400_000;
/** A store can report an old order at any time: one shipped longer ago than this is never asked about. */
const STORE_ORDER_MAX_AGE_MS = 30 * DAY_MS;

/**
 * Backlog 335: the delay setting, requests to buyers of Shopify and WooCommerce orders (these also need
 * EXTERNAL_ORDERS_ENABLED) and the review file import. On only when it is exactly "true"; read at run time, web and worker.
 */
export const reviewToolsEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.REVIEW_TOOLS_ENABLED === 'true';

/** A typed 1 to 5 counts for seven days after a template request. */
export const REVIEW_TEXT_REPLY_DAYS = 7;
/** The words after a rating are taken for 30 minutes. */
export const REVIEW_BODY_WINDOW_MS = 30 * 60_000;
export const REVIEW_BODY_MAX = 1000;
/** One review file (review-import.ts). */
export const REVIEW_IMPORT_LIMITS = { bytes: 1024 * 1024, rows: 1000 } as const;
/** Published reviews one product page lists. */
export const PUBLIC_REVIEW_LIMIT = 10;

export const REVIEW_STATUSES = ['pending', 'published', 'hidden'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const isReviewStatus = (value: unknown): value is ReviewStatus =>
  typeof value === 'string' && (REVIEW_STATUSES as readonly string[]).includes(value);

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const REVIEW_REPLY = new RegExp(`^rvw:(${UUID}):(${UUID}):([1-5])$`, 'i');

export const reviewReplyId = (orderId: string, productId: string, rating: number) => `rvw:${orderId}:${productId}:${rating}`;

/** The order, product and stars of a star-row id, or null for any other reply id. */
export function parseReviewReplyId(replyId: unknown): { orderId: string; productId: string; rating: number } | null {
  if (typeof replyId !== 'string' || replyId.length > 100) return null;
  const match = REVIEW_REPLY.exec(replyId);
  return match ? { orderId: match[1].toLowerCase(), productId: match[2].toLowerCase(), rating: Number(match[3]) } : null;
}

/** A message that is only a digit 1 to 5 (the answer to a template request), else null. */
export function parseRatingText(text: string | null | undefined): number | null {
  if (typeof text !== 'string' || text.length > 20) return null;
  const match = /^\s*([1-5])\s*$/.exec(text);
  return match ? Number(match[1]) : null;
}

/** A shop command the buyer typed: it is never taken as review text. */
export function isShopCommand(text: string): boolean {
  return /^\s*(order|notify|book|stop|start|unsubscribe|subscribe|help)\b/i.test(text);
}

/** The buyer declining to add words ("skip"): it closes the chance without storing anything. */
export function isSkipText(text: string): boolean {
  return /^\s*(skip|saltar|pular|건너뛰기)\s*[.!]?\s*$/iu.test(text);
}

/** The review text: control characters removed, spaces collapsed, at most 1000 characters; null when nothing is left. */
export function cleanReviewBody(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? Array.from(cleaned).slice(0, REVIEW_BODY_MAX).join('') : null;
}

/** "R." from the first letter of a contact's name; null when the name does not start with a letter. */
export function reviewerInitial(name: string | null | undefined): string | null {
  const first = typeof name === 'string' ? Array.from(name.trim())[0] : undefined;
  if (!first || !/^\p{L}$/u.test(first)) return null;
  // Some letters have no capital of one letter (ß gives SS): they stay as they are, the column holds one letter.
  const capital = first.toUpperCase();
  return `${Array.from(capital).length === 1 ? capital : first}.`;
}

export interface RatingSummary { average: number; count: number }

/** The average of published ratings to one decimal, or null when there are none. */
export function ratingSummary(ratings: readonly number[]): RatingSummary | null {
  if (!ratings.length) return null;
  const sum = ratings.reduce((a, b) => a + b, 0);
  return { average: Math.round((sum / ratings.length) * 10) / 10, count: ratings.length };
}

/**
 * Queue the one review request for an order that was just delivered, when the
 * store has the setting on. Same transaction as the delivery; the dedupe key
 * makes a repeat a no-op. The job checks the setting again when it runs. The time is
 * fixed here, so a changed delay counts for later deliveries only.
 */
export async function queueReviewRequestTx(tx: TenantTransaction, accountId: string, orderId: string, now = new Date()): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ enabled: boolean; days: number }[]>`
    SELECT review_requests_enabled AS enabled, review_request_delay_days AS days FROM commerce_settings WHERE account_id=${accountId}::uuid`;
  if (!row?.enabled) return false;
  await insertRequestJob(tx, accountId, { orderId }, now, reviewToolsEnabled() ? row.days : REVIEW_DELAY_DAYS.default);
  return true;
}

/**
 * The same for a Shopify or WooCommerce order, called whenever the store reports it as shipped or completed (the caller checked
 * EXTERNAL_ORDERS_ENABLED); a request that is queued or was handled already stays the only one. `shippedAt` is the store's own time: an order that shipped before an admin turned the setting
 * on, or whose store does not say when it shipped, is never asked about. The job gets the time and checks it again.
 */
export async function queueStoreReviewRequestTx(tx: TenantTransaction, accountId: string, orderId: string, shippedAt: Date | null): Promise<void> {
  if (!reviewToolsEnabled() || !shippedAt || Date.now() - shippedAt.getTime() > STORE_ORDER_MAX_AGE_MS) return;
  const [row] = await tx.$queryRaw<{ days: number }[]>`
    SELECT review_request_delay_days AS days FROM commerce_settings
    WHERE account_id=${accountId}::uuid AND review_requests_enabled AND review_store_orders_since <= ${shippedAt}
      AND NOT EXISTS (SELECT 1 FROM order_messages m WHERE m.account_id=${accountId}::uuid AND m.order_id=${orderId}::uuid AND m.kind='review_request')`;
  if (row) await insertRequestJob(tx, accountId, { orderId, shippedAt: shippedAt.toISOString() }, shippedAt, row.days);
}

/**
 * The store took the shipment back: nobody is asked about it, unless it ships again. Only a request that is still waiting goes. One a
 * worker holds, or whose send was started, decides itself. Worker role (the app role may not delete jobs).
 */
export async function dropStoreReviewRequestTx(tx: TenantTransaction, accountId: string, orderId: string): Promise<void> {
  await tx.$executeRaw`DELETE FROM jobs WHERE tenant_id=${accountId}::uuid AND type=${REVIEW_REQUEST_JOB} AND dedupe_key=${`review:${orderId}`} AND status='pending'
    AND NOT EXISTS (SELECT 1 FROM outbound_intents WHERE account_id=${accountId}::uuid AND idempotency_key=${`${accountId}:order:${orderId}:review_request`})`;
}

async function insertRequestJob(tx: TenantTransaction, accountId: string, payload: { orderId: string; shippedAt?: string }, from: Date, days: number) {
  await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key,run_at)
    VALUES(${REVIEW_REQUEST_JOB},${accountId}::uuid,${JSON.stringify(payload)}::jsonb,${`review:${payload.orderId}`},${new Date(from.getTime() + days * DAY_MS)})
    ON CONFLICT(dedupe_key) DO NOTHING`;
}
